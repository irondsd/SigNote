import { MAX_VERSIONS } from '@/config/constants';
import { isUnsentVersion, withPendingHistory, type VersionRow } from '../pendingHistory';
import type { NoteQueue, PendingOp, Row } from '../types';

const MINUTE = 60_000;
const START = new Date('2026-01-05T10:00:00.000Z').getTime();
const at = (minute: number) => new Date(START + minute * MINUTE).toISOString();

const note = (content: string, minute: number, more: Partial<Row> = {}) =>
  ({ _id: 'n1', title: 'title', content, updatedAt: at(minute), deletedAt: null, ...more }) as Row;
const version = (content: string, minute: number): VersionRow => ({
  _id: content,
  title: 'title',
  content,
  createdAt: at(minute),
});
let ids = 0;
const op = (change: object, minute: number) =>
  ({ id: `op${++ids}`, order: '', editedAt: at(minute), state: 'queued', failures: 0, ...change }) as PendingOp;
const edit = (content: string, minute: number, more: object = {}) =>
  op({ kind: 'content', text: { content }, ...more }, minute);
const queue = (confirmed: Row | null, ...ops: PendingOp[]): NoteQueue => ({
  userId: 'u1',
  tier: 'notes',
  noteId: 'n1',
  confirmed,
  ops,
});
const texts = (versions?: VersionRow[]) => versions?.map(({ content }) => content);

it('without unsent changes is what the server has', () => {
  const versions = [version('a', 0)];
  expect(withPendingHistory(versions, undefined)).toBe(versions);
  expect(withPendingHistory(undefined, undefined)).toBeUndefined();
});

it('has a text that is about to be replaced, if it stood long enough or is the first', () => {
  const waiting = queue(note('b', 10), edit('c', 16), edit('d', 17), edit('e', 30));
  const history = withPendingHistory([version('a', 0)], waiting);
  expect(texts(history)).toEqual(['a', 'b', 'd']);
  expect(history!.map(isUnsentVersion)).toEqual([false, true, true]);
  expect(history![1].createdAt).toBe(at(10));
  expect(texts(withPendingHistory([], queue(note('b', 10), edit('c', 11))))).toEqual(['b']);
});

it('has the text that going back to a version replaced, however new', () => {
  const waiting = queue(note('b', 10), edit('a', 11, { keepReplaced: true }), edit('b', 11, { keepReplaced: true }));
  expect(texts(withPendingHistory([version('a', 0)], waiting))).toEqual(['a', 'b', 'a']);
});

it('leaves out what is to be deleted', () => {
  const waiting = queue(note('c', 10), op({ kind: 'dropVersion', versionId: 'a' }, 11));
  expect(texts(withPendingHistory([version('a', 0), version('b', 5)], waiting))).toEqual(['b']);
});

it('knows the history of a note made here, and not that of one it has not opened', () => {
  const creation = op({ kind: 'create', note: { title: 'title', content: 'first', tags: [] } }, 0);
  expect(texts(withPendingHistory(undefined, queue(null, creation, edit('second', 1))))).toEqual(['first']);
  expect(withPendingHistory(undefined, queue(note('b', 10), edit('c', 20)))).toBeUndefined();
});

it('does not show a version twice while the answer comes in', () => {
  const waiting = queue(note('b', 10), edit('c', 20));
  expect(texts(withPendingHistory([version('a', 0), version('b', 10)], waiting))).toEqual(['a', 'b']);
});

it('saving the same text again leaves no version', () => {
  expect(withPendingHistory([version('a', 0)], queue(note('b', 10), edit('b', 20)))).toHaveLength(1);
});

it('keeps as many as the server does', () => {
  const full = Array.from({ length: MAX_VERSIONS }, (_, index) => version(`v${index}`, index));
  const history = withPendingHistory(full, queue(note('b', 20), edit('c', 30)));
  expect(texts(history)).toEqual([...texts(full)!.slice(1), 'b']);
});
