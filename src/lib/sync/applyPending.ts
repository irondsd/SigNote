import type { InfiniteData, QueryKey } from '@tanstack/react-query';

import { belongsInView, sortTierList } from '@/lib/queryCache';
import { readTierQueryKey } from '@/lib/tierQueryKey';
import type { PendingMark } from '@/lib/tiers';
import { hasTags, isOver, searchRank } from './localLists';
import type { NoteQueue, PendingOp, Row } from './types';

/**
 * What is on screen: what the server has said, with the changes it has not heard
 * of laid on top. Nothing here is stored, so there is nothing to roll back.
 */

const blankRow = (id: string, at: string): Row => ({
  _id: id,
  title: '',
  archived: false,
  deletedAt: null,
  position: 0,
  createdAt: at,
  updatedAt: at,
  color: null,
  pattern: null,
  pinned: false,
  expiresAt: null,
  burnAfterReading: false,
  snoozedUntil: null,
  tags: [],
});

function applyOp(row: Row | null, op: PendingOp, noteId: string): Row | null {
  // Unreadable here. What the server has can be read, if it has anything.
  if (op.kind === 'content' && op.problem?.reason === 'outdated') return row;
  if (op.kind === 'create') {
    // Already there: the note was created and only the answer got lost.
    if (row) return row;
    const outdated = op.problem?.reason === 'outdated' ? op.problem.generation : undefined;
    return { ...blankRow(noteId, op.editedAt), ...op.note, textOp: op.id, outdated };
  }
  if (op.kind === 'content') {
    // Like on the server, an edit brings a deleted note back.
    return {
      ...(row ?? blankRow(noteId, op.editedAt)),
      ...op.text,
      ...(op.text.encryptedBody !== undefined && { outdated: undefined }),
      deletedAt: null,
      updatedAt: op.editedAt,
      textOp: op.id,
    };
  }
  if (!row) return null;
  switch (op.kind) {
    case 'delete':
      return { ...row, deletedAt: op.editedAt };
    case 'restore':
      return { ...row, deletedAt: null };
    case 'archived':
      return { ...row, archived: op.archived, snoozedUntil: null };
    case 'snooze':
      return {
        ...row,
        archived: op.until !== null,
        snoozedUntil: op.until,
        position: (op.until === null ? op.position : undefined) ?? row.position,
      };
    case 'color':
      return { ...row, color: op.color };
    case 'pattern':
      return { ...row, pattern: op.pattern };
    case 'tags':
      return { ...row, tags: op.tags };
    case 'position':
      return { ...row, position: op.position };
    case 'meta':
      return { ...row, ...op.meta };
    case 'dropVersion':
      return row;
  }
}

/** The note after all its changes, deleted or not. Null if nothing is known of it. */
export const applyOps = (row: Row | null, ops: PendingOp[], noteId: string): Row | null =>
  ops.reduce<Row | null>((current, op) => applyOp(current, op, noteId), row);

export function markOf(ops: PendingOp[]): PendingMark {
  if (ops.some((op) => op.state === 'blocked')) return 'attention';
  return ops.some((op) => op.failures > 0) ? 'waiting' : 'sending';
}

/** The later of two states the server reported. */
const later = (a: Row | undefined, b: Row | null): Row | null =>
  a && b ? ((b.rev ?? -1) > (a.rev ?? -1) ? b : a) : (a ?? b);

/** The note as it should appear, or null if it should not. */
export function showNote(
  { noteId, confirmed, ops, generation }: NoteQueue,
  listed?: Row,
  now = Date.now(),
): Row | null {
  const row = applyOps(later(listed, confirmed), ops, noteId);
  if (!row || isOver(row, now)) return null;
  const isUnsentBody = row.textOp !== undefined && !!row.encryptedBody && row.outdated === undefined;
  return { ...row, pending: markOf(ops), ...(isUnsentBody && { keys: generation }) };
}

/** Whether the list under `queryKey` shows the note. The server finds more than a search here can. */
function belongsInList(queryKey: QueryKey, note: Row, isListed: boolean): boolean {
  if (!belongsInView(queryKey, note)) return false;
  const { isSearch, search, tagFilter } = readTierQueryKey(queryKey);
  if (tagFilter && !hasTags(note, tagFilter)) return false;
  return !isSearch || isListed || searchRank(note, search) > 0;
}

type List = InfiniteData<Row[]>;

/**
 * The list with these notes in the state given; null for one to be left out.
 *
 * `hasMore`: the list goes on where it has not been loaded. A note that belongs
 * there must not be shown at the end of what is.
 */
export function placeNotes(
  list: List,
  queryKey: QueryKey,
  notes: Map<string, Row | null>,
  { hasMore = false }: { hasMore?: boolean } = {},
): List {
  const listed = new Set<string>();
  const pages = list.pages.map((page) =>
    page.flatMap((row) => {
      if (!notes.has(row._id)) return [row];
      const note = notes.get(row._id);
      if (listed.has(row._id) || !note || !belongsInList(queryKey, note, true)) return [];
      listed.add(row._id);
      return [note];
    }),
  );
  const added = [...notes.values()].filter(
    (note): note is Row => !!note && !listed.has(note._id) && belongsInList(queryKey, note, false),
  );
  if (readTierQueryKey(queryKey).isSearch) {
    // Ordered by relevance, which only the server knows. What was just written goes first.
    return added.length === 0
      ? { ...list, pages }
      : { ...list, pages: [[...added, ...(pages[0] ?? [])], ...pages.slice(1)] };
  }
  if (added.length === 0) return sortTierList({ ...list, pages });

  const isAdded = new Set(added.map(({ _id }) => _id));
  const sorted = sortTierList({ ...list, pages: [[...added, ...(pages[0] ?? [])], ...pages.slice(1)] });
  if (!hasMore) return sorted;
  const last = sorted.pages.flat().findLastIndex((row) => !isAdded.has(row._id));
  let index = 0;
  return { ...sorted, pages: sorted.pages.map((page) => page.filter(() => index++ <= last)) };
}

/** One list of the tier with the unsent changes of its notes laid on top. */
export function layPendingOver(
  list: List,
  queryKey: QueryKey,
  queues: readonly NoteQueue[],
  options: { hasMore?: boolean; now?: number } = {},
): List {
  if (queues.length === 0) return list;
  const listed = new Map(list.pages.flat().map((row) => [row._id, row]));
  const notes = new Map(
    queues.map((queue) => [queue.noteId, showNote(queue, listed.get(queue.noteId), options.now)] as const),
  );
  return placeNotes(list, queryKey, notes, options);
}
