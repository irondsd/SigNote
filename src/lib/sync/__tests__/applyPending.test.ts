import { tierQueryKey, type TierFilters } from '@/lib/tierQueryKey';
import { layPendingOver, placeNotes, showNote } from '../applyPending';
import type { Change, NoteQueue, PendingOp, Row } from '../types';

const AT = '2026-01-05T10:00:00.000Z';
const NOW = Date.parse(AT);

const row = (id: string, patch: Partial<Row> = {}): Row => ({
  _id: id,
  title: id,
  content: 'text',
  archived: false,
  deletedAt: null,
  position: 0,
  createdAt: AT,
  updatedAt: AT,
  color: null,
  pattern: null,
  pinned: false,
  expiresAt: null,
  burnAfterReading: false,
  snoozedUntil: null,
  tags: [],
  rev: 1,
  contentRev: 1,
  ...patch,
});

const queue = (noteId: string, confirmed: Row | null, ...changes: (Change & Partial<PendingOp>)[]): NoteQueue => ({
  userId: 'u1',
  tier: 'notes',
  noteId,
  confirmed,
  ops: changes.map(
    (change, index) =>
      ({
        id: `${noteId}-${index}`,
        order: `${noteId}-${index}`,
        editedAt: AT,
        state: 'queued',
        failures: 0,
        ...change,
      }) as PendingOp,
  ),
});

const rows = [row('c', { position: 3 }), row('b', { position: 2 }), row('a', { position: 1 })];
const lay = (filters: TierFilters, queues: NoteQueue[], options: { hasMore?: boolean } = {}, list = rows) =>
  layPendingOver({ pages: [list], pageParams: [0] }, tierQueryKey('notes', 'u1', filters), queues, {
    now: NOW,
    ...options,
  })
    .pages.flat()
    .map(({ _id }) => _id);

const ACTIVE = { archived: false };
const creation = (position: number, patch: object = {}): Change => ({
  kind: 'create',
  note: { title: 'new', content: '', color: null, pattern: null, tags: [], position, ...patch },
});

it('nothing pending: the very same list', () => {
  const list = { pages: [rows], pageParams: [0] };
  expect(layPendingOver(list, tierQueryKey('notes', 'u1', ACTIVE), [])).toBe(list);
});

describe('which list shows a note', () => {
  it('a new one at its place', () => {
    expect(lay(ACTIVE, [queue('n', null, creation(4))])).toEqual(['n', 'c', 'b', 'a']);
    expect(lay({ archived: true }, [queue('n', null, creation(4))])).toEqual(['c', 'b', 'a']);
  });

  it('one whose creation was answered, but not here, only once', () => {
    expect(lay(ACTIVE, [queue('c', null, creation(4))])).toEqual(['c', 'b', 'a']);
  });

  it('a deleted one nowhere, until that is undone', () => {
    expect(lay(ACTIVE, [queue('b', rows[1], { kind: 'delete' })])).toEqual(['c', 'a']);
    expect(lay(ACTIVE, [queue('b', rows[1], { kind: 'restore' })], {}, [rows[0], rows[2]])).toEqual(['c', 'b', 'a']);
  });

  it('an archived one moves over', () => {
    const archived = [queue('b', rows[1], { kind: 'archived', archived: true })];
    expect(lay(ACTIVE, archived)).toEqual(['c', 'a']);
    expect(lay({ archived: true }, archived, {}, [])).toEqual(['b']);
    expect(lay({}, archived)).toEqual(['c', 'b', 'a']);
  });

  it('a pinned or moved one changes its place', () => {
    expect(lay(ACTIVE, [queue('a', rows[2], { kind: 'meta', meta: { pinned: true } })])).toEqual(['a', 'c', 'b']);
    expect(lay(ACTIVE, [queue('a', rows[2], { kind: 'position', position: 2.5 })])).toEqual(['c', 'a', 'b']);
  });

  it('one whose time is up nowhere', () => {
    const burnt = { kind: 'meta', meta: { expiresAt: AT, burnAfterReading: true } } as const;
    expect(lay(ACTIVE, [queue('b', rows[1], burnt)])).toEqual(['c', 'a']);
  });

  it('tag filters are applied here', () => {
    const tagged = [queue('b', rows[1], { kind: 'tags', tags: ['x'] })];
    expect(lay({ tags: ['x', 'y'] }, tagged, {}, [])).toEqual(['b']);
    expect(lay({ tags: ['x', 'y'], tagMode: 'and' }, tagged, {}, [])).toEqual([]);
  });

  it('a search keeps the order of the server, and what was just written goes first', () => {
    const search = (text: string) => lay({ search: text }, [queue('n', null, creation(9))], {}, [rows[2], rows[1]]);
    expect(search('b')).toEqual(['a', 'b']);
    expect(search('ne')).toEqual(['n', 'a', 'b']);
  });

  it('one that belongs into the part not loaded yet does not appear at the end', () => {
    expect(lay(ACTIVE, [queue('n', null, creation(0.5))], { hasMore: true })).toEqual(['c', 'b', 'a']);
    expect(lay(ACTIVE, [queue('n', null, creation(0.5))])).toEqual(['c', 'b', 'a', 'n']);
    expect(lay(ACTIVE, [queue('n', null, creation(1.5))], { hasMore: true })).toEqual(['c', 'b', 'n', 'a']);
  });
});

describe('the note itself', () => {
  it('uses the later of what the list and the queue know', () => {
    const color = { kind: 'color', color: 'red' } as const;
    const fresher = row('b', { title: 'from another device', rev: 9 });
    expect(showNote(queue('b', rows[1], color), fresher)).toMatchObject({ title: 'from another device', color: 'red' });
    expect(showNote(queue('b', fresher, color), rows[1])).toMatchObject({ title: 'from another device' });
  });

  it('says how its changes are doing', () => {
    const edit = { kind: 'content', text: { content: 'new' } } as const;
    expect(showNote(queue('b', rows[1], edit))).toMatchObject({ content: 'new', pending: 'sending', textOp: 'b-0' });
    expect(showNote(queue('b', rows[1], { ...edit, state: 'sent', failures: 1 }))).toMatchObject({
      pending: 'waiting',
    });
    expect(showNote(queue('b', rows[1], { ...edit, state: 'blocked' }))).toMatchObject({ pending: 'attention' });
  });
});

it('an answer keeps the pages of a list as they were', () => {
  const list = { pages: [[rows[0], rows[1]], [rows[2]]], pageParams: [0, 1] };
  const placed = placeNotes(list, tierQueryKey('notes', 'u1', ACTIVE), new Map([['a', row('a', { title: 'new' })]]));
  expect(placed.pages.map((page) => page.map(({ title }) => title))).toEqual([['c', 'b'], ['new']]);
});
