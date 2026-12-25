'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSession } from 'next-auth/react';
import posthog from '@/lib/analytics';
import { queueTierWrite } from '@/lib/tierWriteQueue';
import type { RouterOutputs } from '@/lib/routerOutputs';
import { trpcClient } from '@/lib/trpcClient';
import { cancelAndSnapshot, rollbackItem, patchInPlace, snapshotLists, type WithId } from '@/lib/queryCache';
import type { Tier } from '@/lib/tiers';
import { settleNote } from '@/lib/sync/client';
import { versionsKey } from '@/lib/versionsKey';

type TierVersions = {
  [T in Tier]: Omit<RouterOutputs[T]['versions']['list'][number], 'generation' | 'fileIds'> & {
    fileIds?: string[] | null;
  };
};

export type PlainVersion = TierVersions['notes'];
export type EncryptedVersion = TierVersions['secrets'];

export { versionsKey };

/**
 * Version history of one note, newest first. The endpoint returns oldest →
 * newest; the cache keeps that raw order and `select` flips it for display.
 * For secrets/seals the bodies are ciphertext — callers decrypt with the MEK.
 */
export function useVersions<T extends Tier>(tier: T, id: string, { enabled = true }: { enabled?: boolean } = {}) {
  const { data: session, status } = useSession();
  const userId = session?.user.id;
  return useQuery({
    queryKey: versionsKey(tier, id, userId),
    // `tier` picks the router and the row type alike, which the compiler can't connect.
    queryFn: ({ signal }) =>
      trpcClient[tier].versions.list.query({ id }, { signal }) as Promise<unknown> as Promise<Array<TierVersions[T]>>,
    select: (versions) => [...versions].reverse(),
    enabled: enabled && status === 'authenticated' && !!userId,
  });
}

/** The part of a cached note a restore changes, whatever its tier. */
type RestoredHead = WithId &
  Partial<Omit<PlainVersion & EncryptedVersion, '_id' | 'createdAt'>> & { updatedAt: string };

/**
 * Restores a past version into the head. The response is the updated head doc
 * (sans versions): it's patched into the tier's list caches, and the versions
 * query is refetched — restore pushed the pre-restore head as a new snapshot,
 * and the toast's Undo needs its id.
 */
export function useRestoreVersion(tier: Tier) {
  const qc = useQueryClient();
  const { data: session } = useSession();
  const userId = session?.user.id;
  return useMutation({
    networkMode: 'always',
    mutationFn: ({ id, versionId }: { id: string; versionId: string }) =>
      queueTierWrite<RestoredHead>(tier, id, async () => {
        await settleNote(tier, id);
        return trpcClient[tier].versions.restore.mutate({ id, versionId });
      }),
    mutationKey: [tier],
    onMutate: async ({ id, versionId }) => {
      const snapshots = await cancelAndSnapshot<RestoredHead>(qc, tier);
      const version = qc
        .getQueryData<(PlainVersion | EncryptedVersion)[]>(versionsKey(tier, id, userId))
        ?.find((v) => v._id === versionId);
      const patch = version
        ? {
            title: version.title,
            ...('content' in version ? { content: version.content } : { encryptedBody: version.encryptedBody }),
            updatedAt: new Date().toISOString(),
          }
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
      patchInPlace(qc, snapshotLists<RestoredHead>(qc, tier), id, updated);
      posthog.capture('version_restored', { tier });
      await qc.invalidateQueries({ queryKey: versionsKey(tier, id, userId) });
    },
  });
}

/** Deletes one version row, optimistically removing it from the timeline. */
export function useDeleteVersion(tier: Tier) {
  const qc = useQueryClient();
  const { data: session } = useSession();
  const userId = session?.user.id;
  return useMutation({
    networkMode: 'always',
    mutationFn: async ({ id, versionId }: { id: string; versionId: string }) => {
      await settleNote(tier, id);
      return trpcClient[tier].versions.delete.mutate({ id, versionId });
    },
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
