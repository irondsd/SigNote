import { QueryClient, type InfiniteData } from '@tanstack/react-query';

import { tierQueryKey } from '@/lib/tierQueryKey';
import { versionsKey } from '@/lib/versionsKey';
import { knownNote, showAnswer } from '../queryLists';
import type { Answer, PendingOp, Row } from '../types';

const row = (id: string, patch: Partial<Row> = {}) =>
  ({ _id: id, title: id, archived: false, pinned: false, position: 1, rev: 1, tags: [], ...patch }) as Row;

const ACTIVE = tierQueryKey('notes', 'u1', { archived: false });
const ARCHIVED = tierQueryKey('notes', 'u1', { archived: true });

let queryClient: QueryClient;
beforeEach(() => {
  queryClient = new QueryClient();
});
afterEach(() => queryClient.clear());

const put = (key: readonly unknown[], ...rows: Row[]) =>
  queryClient.setQueryData(key, { pages: [rows], pageParams: [0] });
const shown = (key: readonly unknown[]) =>
  queryClient
    .getQueryData<InfiniteData<Row[]>>(key)!
    .pages.flat()
    .map(({ _id, title }) => (title === _id ? _id : `${_id}: ${title}`));

const answer = (note: Row | null, outcome: Answer['outcome'] = 'applied', kind = 'content') =>
  showAnswer(queryClient, 'u1', {
    type: 'answered',
    tier: 'notes',
    noteId: note?._id ?? 'a',
    op: { kind } as PendingOp,
    answer: { outcome, reason: null, versionId: null, note },
  });

it('knows a note by the newest list that has it', () => {
  put(ACTIVE, row('a', { title: 'new', rev: 7 }));
  put(tierQueryKey('notes', 'u1', { search: 'a' }), row('a', { title: 'old', rev: 3 }));
  expect(knownNote(queryClient, 'notes', 'a')?.title).toBe('new');
  expect(knownNote(queryClient, 'notes', 'b')).toBeUndefined();
});

describe('an answer', () => {
  it('replaces the note in place, and moves it to the list it now belongs to', async () => {
    put(ACTIVE, row('b', { position: 2 }), row('a'));
    put(ARCHIVED);
    await answer(row('a', { title: 'edited', rev: 2 }));
    expect(shown(ACTIVE)).toEqual(['b', 'a: edited']);
    await answer(row('a', { title: 'edited', archived: true, rev: 3 }), 'applied', 'archived');
    expect(shown(ACTIVE)).toEqual(['b']);
    expect(shown(ARCHIVED)).toEqual(['a: edited']);
  });

  it('does not undo what a list learned later', async () => {
    put(ACTIVE, row('a', { title: 'from another device', rev: 9 }));
    await answer(row('a', { title: 'mine', rev: 5 }));
    expect(shown(ACTIVE)).toEqual(['a: from another device']);
  });

  it.each<[string, Row | null]>([
    ['gone', null],
    ['deleted', row('a', { deletedAt: '2026-01-01T00:00:00.000Z', rev: 2 })],
    ['expired', row('a', { expiresAt: '2020-01-01T00:00:00.000Z', rev: 2 })],
  ])('takes a note away that is %s', async (_, note) => {
    put(ACTIVE, row('b', { position: 2 }), row('a'));
    await answer(note, note ? 'applied' : 'gone', 'delete');
    expect(shown(ACTIVE)).toEqual(['b']);
  });

  it('overtakes a list that was requested before the change', async () => {
    let deliver!: (rows: Row[]) => void;
    put(ACTIVE, row('a'));
    void queryClient
      .fetchInfiniteQuery({
        queryKey: ACTIVE,
        initialPageParam: 0,
        queryFn: () => new Promise<Row[]>((resolve) => (deliver = resolve)),
      })
      .catch(() => undefined);
    await answer(row('a', { title: 'edited', rev: 2 }));
    deliver([row('a')]);
    await Promise.resolve();
    expect(shown(ACTIVE)).toEqual(['a: edited']);
  });

  it('makes the history load again after a text, and only then', async () => {
    const key = versionsKey('notes', 'a', 'u1');
    queryClient.setQueryData(key, []);
    await answer(row('a', { rev: 2 }), 'applied', 'color');
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
    await answer(row('a', { rev: 3 }));
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
  });
});
