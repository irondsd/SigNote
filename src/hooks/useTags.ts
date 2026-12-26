'use client';

import { useCallback, useMemo } from 'react';
import { useSession } from 'next-auth/react';
import { useQuery } from '@tanstack/react-query';
import { usePendingTags, useTagAliases } from '@/hooks/usePendingChanges';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { localTags } from '@/lib/sync/localPage';
import { layTagsOver } from '@/lib/sync/tagQueue';
import { trpc } from '@/lib/trpc';
import { useAvailability } from '@/hooks/useAvailability';
import type { ClientTag } from '@/lib/tiers';

export type { ClientTag };

const EMPTY_TAGS: ClientTag[] = [];
const EMPTY_COUNTS: Record<string, number> = {};

/**
 * The user's tags plus per-tag usage counts. Components resolve a note's
 * `tags` (id list) → tag objects via `resolve`/`byId`; because resolution
 * drops unknown ids, a deleted/renamed tag updates everywhere as soon as this
 * cache refreshes.
 */
export function useTags({ refetchOnMount = 'always' }: { refetchOnMount?: true | 'always' } = {}) {
  const { data: session } = useSession();
  const userId = session?.user?.id;

  const query = trpc.tags.list.useQuery(undefined, {
    enabled: userId !== undefined,
    staleTime: 60_000,
    refetchOnMount,
  });

  const isOnline = useOnlineStatus();
  const fromDevice = useQuery({
    queryKey: ['localTags', userId],
    queryFn: () => localTags(userId!),
    enabled: userId !== undefined && query.data === undefined && !isOnline,
    networkMode: 'always',
    retry: false,
    // Another look may find more: the copy is filled while there is a connection.
    gcTime: 0,
  });
  const listed = query.data ?? fromDevice.data;

  const availability = useAvailability({ data: listed, isLoading: query.isLoading || fromDevice.isLoading });
  const known = listed?.tags ?? EMPTY_TAGS;
  const counts = listed?.counts ?? EMPTY_COUNTS;

  // The cache keeps what the server said; what it does not know yet is laid on top here.
  const pending = usePendingTags();
  const aliases = useTagAliases();
  const tags = useMemo(() => layTagsOver(known, pending), [known, pending]);

  const byId = useMemo(() => {
    const map = new Map<string, ClientTag>();
    for (const t of tags) map.set(t._id, t);
    // An open editor may still have the id a tag was made with here.
    for (const [id, became] of aliases) {
      const tag = map.get(became);
      if (tag) map.set(id, tag);
    }
    return map;
  }, [tags, aliases]);

  // Accepts anything stringifiable so a caller can pass ids straight through
  // from a note's `tags` list without pre-mapping.
  const resolve = useCallback(
    (ids: ReadonlyArray<string | { toString(): string }> | undefined | null): ClientTag[] =>
      (ids ?? []).map((id) => byId.get(String(id))).filter((t): t is ClientTag => t !== undefined),
    [byId],
  );

  return { tags, counts, byId, resolve, availability };
}
