import type { QueryClient } from '@tanstack/react-query';
import { getQueryKey } from '@trpc/react-query';

import { getNextPageParam } from '@/hooks/internal/tierPagination';
import { snapshotLists } from '@/lib/queryCache';
import type { RouterOutputs } from '@/lib/routerOutputs';
import type { Tier } from '@/lib/tiers';
import { trpc } from '@/lib/trpc';
import { versionsKey } from '@/lib/versionsKey';
import { placeNotes } from './applyPending';
import type { SyncEvent } from './engine';
import type { Row } from './types';

/** The query cache holds what the server said, never what is still pending. */

const rowsOf = (queryClient: QueryClient, tier: Tier, noteId: string) =>
  snapshotLists<Row>(queryClient, tier).flatMap(([, data]) =>
    (data?.pages.flat() ?? []).filter((row) => row._id === noteId),
  );

/** The latest the server said about a note, if any list holds it. */
export function knownNote(queryClient: QueryClient, tier: Tier, noteId: string): Row | undefined {
  return rowsOf(queryClient, tier, noteId).sort((a, b) => (b.rev ?? -1) - (a.rev ?? -1))[0];
}

export const hasMorePages = (pages: unknown[][]) => getNextPageParam(pages.at(-1) ?? [], pages) !== undefined;

/** Puts the note from an answer into the lists. */
export async function showAnswer(
  queryClient: QueryClient,
  userId: string,
  { tier, noteId, op, answer }: Extract<SyncEvent, { type: 'answered' }>,
): Promise<void> {
  // A list requested before the change was applied must not arrive after it.
  await queryClient.cancelQueries({ queryKey: [tier] });
  const { note } = answer;
  const isThere = note && !note.deletedAt && !(note.expiresAt && new Date(note.expiresAt).getTime() <= Date.now());
  for (const [queryKey, data] of snapshotLists<Row>(queryClient, tier)) {
    if (!data) continue;
    const listed = data.pages.flat().find((row) => row._id === noteId);
    if (note && listed && (listed.rev ?? -1) > (note.rev ?? -1)) continue;
    const notes = new Map([[noteId, isThere ? note : null]]);
    queryClient.setQueryData(queryKey, placeNotes(data, queryKey, notes, { hasMore: hasMorePages(data.pages) }));
  }
  // The displaced text may have become a version.
  if (op.kind === 'content' || op.kind === 'dropVersion')
    await queryClient.invalidateQueries({ queryKey: versionsKey(tier, noteId, userId) });
}

type TagList = RouterOutputs['tags']['list'];
export const tagListKey = getQueryKey(trpc.tags.list, undefined, 'query');

/** Puts a tag from an answer into the list of tags. */
export async function showTagAnswer(
  queryClient: QueryClient,
  { id, tag }: Extract<SyncEvent, { type: 'tagAnswered' }>,
): Promise<void> {
  await queryClient.cancelQueries({ queryKey: tagListKey });
  queryClient.setQueryData<TagList>(tagListKey, (list) => {
    if (!list) return list;
    if (!tag) return { ...list, tags: list.tags.filter(({ _id }) => _id !== id) };
    // What a tag lacks here beyond `ClientTag` nothing on the client reads.
    const answered = tag as TagList['tags'][number];
    const isListed = list.tags.some(({ _id }) => _id === tag._id);
    return {
      ...list,
      tags: isListed ? list.tags.map((other) => (other._id === tag._id ? answered : other)) : [answered, ...list.tags],
    };
  });
}
