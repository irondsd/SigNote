'use client';

import { useMemo } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useSession } from 'next-auth/react';

import { useTierQueues } from '@/hooks/usePendingChanges';
import posthog from '@/lib/analytics';
import { addChange } from '@/lib/sync/client';
import { withPendingHistory } from '@/lib/sync/pendingHistory';
import type { Row } from '@/lib/sync/types';
import type { Tier, TierNotes } from '@/lib/tiers';
import { versionsQuery, type TierVersions } from '@/lib/versionsQuery';

export type { EncryptedVersion, PlainVersion } from '@/lib/versionsQuery';

const newestFirst = <V>(versions: V[] | undefined) => versions && [...versions].reverse();

/**
 * Version history of one note, newest first. For secrets/seals the bodies are
 * ciphertext, which callers decrypt with the MEK.
 */
export function useVersions<T extends Tier>(tier: T, id: string, { enabled = true }: { enabled?: boolean } = {}) {
  const { data: session, status } = useSession();
  const userId = session?.user.id;
  const { data, isPaused, isError } = useQuery({
    ...versionsQuery(tier, id, userId),
    enabled: enabled && status === 'authenticated' && !!userId,
  });
  const queue = useTierQueues(tier).find(({ noteId }) => noteId === id);

  const saved = useMemo(() => newestFirst(data), [data]);
  const versions = useMemo(() => newestFirst(withPendingHistory<TierVersions[T]>(data, queue)), [data, queue]);
  return {
    /** What the server has. */
    saved,
    /** The same with this device's unsent changes. */
    versions,
    /** This device does not have the history, and cannot get it now. */
    isUnavailable: versions === undefined && (isPaused || isError),
  };
}

/** Deletes one version of a note, on this device first like every change. */
export function useDeleteVersion<T extends Tier>(tier: T) {
  return useMutation({
    mutationFn: ({ note, versionId }: { note: TierNotes[T]; versionId: string }) =>
      addChange({ tier, noteId: note._id, change: { kind: 'dropVersion', versionId }, note: note as Row }),
    onSuccess: () => posthog.capture('version_deleted', { tier }),
  });
}
