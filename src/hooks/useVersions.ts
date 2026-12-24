'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSession } from 'next-auth/react';
import posthog from '@/lib/analytics';
import { queueTierWrite } from '@/lib/tierWriteQueue';
import { trpcClient } from '@/lib/trpcClient';
import { cancelAndSnapshot, rollbackItem, patchInPlace, type Snapshot, type WithId } from '@/lib/queryCache';
import type { InfiniteData } from '@tanstack/react-query';
import type { EncryptedPayload } from '@/types/crypto';

// Wire shapes of GET /api/{tier}/[id]/versions entries. The tier string doubles
// as the endpoint segment and the root cache key of the tier's list queries.
export type VersionTier = 'notes' | 'secrets' | 'seals';

export type PlainVersion = {
  _id: string;
  title: string;
  content: string;
  createdAt: string;
};

export type EncryptedVersion = {
  _id: string;
  title: string;
  encryptedBody: EncryptedPayload | null;
  createdAt: string;
};

export const versionsKey = (tier: VersionTier, id: string, userId?: string | null) =>
  ['versions', userId ?? 'unscoped', tier, id] as const;

/**
 * Version history of one note, newest first. The endpoint returns oldest →
 * newest; the cache keeps that raw order and `select` flips it for display.
 * For secrets/seals the bodies are ciphertext — callers decrypt with the MEK.
 */
export function useVersions<V extends PlainVersion | EncryptedVersion>(
  tier: VersionTier,
  id: string,
  { enabled = true }: { enabled?: boolean } = {},
) {
  const { data: session, status } = useSession();
  const userId = session?.user.id;
  return useQuery({
    queryKey: versionsKey(tier, id, userId),
    queryFn: async ({ signal }) =>
      (await trpcClient[tier].versions.list.query({ id }, { signal })) as unknown as V[],
    select: (versions) => [...versions].reverse(),
    enabled: enabled && status === 'authenticated' && !!userId,
  });
}

/**
 * Restores a past version into the head. The response is the updated head doc
 * (sans versions): it's patched into the tier's list caches, and the versions
 * query is refetched — restore pushed the pre-restore head as a new snapshot,
 * and the toast's Undo needs its id.
 */
export function useRestoreVersion<H extends WithId>(tier: VersionTier) {
  const qc = useQueryClient();
  const { data: session } = useSession();
  const userId = session?.user.id;
  return useMutation({
    networkMode: 'always',
    mutationFn: async ({ id, versionId }: { id: string; versionId: string }) =>
      (await queueTierWrite<unknown>(tier, id, () =>
        trpcClient[tier].versions.restore.mutate({ id, versionId }),
      )) as unknown as H,
    mutationKey: [tier],
    onMutate: async ({ id, versionId }) => {
      const snapshots = await cancelAndSnapshot<H>(qc, tier);
      const version = qc
        .getQueryData<(PlainVersion | EncryptedVersion)[]>(versionsKey(tier, id, userId))
        ?.find((v) => v._id === versionId);
      const patch = version
        ? ({
            title: version.title,
            ...('content' in version ? { content: version.content } : { encryptedBody: version.encryptedBody }),
            updatedAt: new Date().toISOString(),
          } as unknown as Partial<H>)
        : undefined;
      if (patch) patchInPlace(qc, snapshots, id, patch);
      return { snapshots, patch };
    },
    onError: (_error, { id }, context) => {
      if (context) rollbackItem(qc, context.snapshots, id, context.patch);
    },
    onSettled: () => {
      if (qc.isMutating({ mutationKey: [tier] }) <= 1) return qc.invalidateQueries({ queryKey: [tier] });
    },
    onSuccess: async (updated, { id }) => {
      const snapshots = qc.getQueriesData<InfiniteData<H[]>>({ queryKey: [tier] }) as Snapshot<H>[];
      patchInPlace(qc, snapshots, id, updated);
      posthog.capture('version_restored', { tier });
      await qc.invalidateQueries({ queryKey: versionsKey(tier, id, userId) });
    },
  });
}

/** Deletes one version row, optimistically removing it from the timeline. */
export function useDeleteVersion(tier: VersionTier) {
  const qc = useQueryClient();
  const { data: session } = useSession();
  const userId = session?.user.id;
  return useMutation({
    networkMode: 'always',
    mutationFn: ({ id, versionId }: { id: string; versionId: string }) =>
      trpcClient[tier].versions.delete.mutate({ id, versionId }),
    onMutate: async ({ id, versionId }) => {
      const key = versionsKey(tier, id, userId);
      await qc.cancelQueries({ queryKey: key });
      const previous = qc.getQueryData<{ _id: string }[]>(key);
      if (previous) {
        qc.setQueryData(
          key,
          previous.filter((v) => v._id !== versionId),
        );
      }
      return { previous };
    },
    onError: (_err, { id }, context) => {
      if (context?.previous) qc.setQueryData(versionsKey(tier, id, userId), context.previous);
    },
    onSettled: (_data, _err, { id }) => {
      posthog.capture('version_deleted', { tier });
      return qc.invalidateQueries({ queryKey: versionsKey(tier, id, userId) });
    },
  });
}
