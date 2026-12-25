'use client';

import { useCallback, useMemo } from 'react';
import { useSession } from 'next-auth/react';
import { trpc } from '@/lib/trpc';
import { useAvailability } from '@/hooks/useAvailability';
import type { TagColor } from '@/config/noteStyles';

/** What the client uses of a tag. */
export type ClientTag = { _id: string; name: string; color: TagColor; createdAt: string };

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

  const availability = useAvailability(query);
  const tags = query.data?.tags ?? EMPTY_TAGS;
  const counts = query.data?.counts ?? EMPTY_COUNTS;

  const byId = useMemo(() => {
    const map = new Map<string, ClientTag>();
    for (const t of tags) map.set(t._id, t);
    return map;
  }, [tags]);

  // Accepts anything stringifiable so a caller can pass ids straight through
  // from a note's `tags` list without pre-mapping.
  const resolve = useCallback(
    (ids: ReadonlyArray<string | { toString(): string }> | undefined | null): ClientTag[] =>
      (ids ?? []).map((id) => byId.get(String(id))).filter((t): t is ClientTag => t !== undefined),
    [byId],
  );

  return { tags, counts, byId, resolve, availability };
}
