/** @jest-environment jsdom */
import '@/test/idb';

import { applyOps, showNote } from '../applyPending';
import { createSync, type SyncDeps } from '../engine';
import { openSyncDatabase } from '../database';
import { openOutbox, type Outbox } from '../outbox';
import { addOp, recreate, rewrite, settle, supersede } from '../queue';
import type { Answer, Change, NoteQueue, PendingOp, Row } from '../types';

/** Unsent changes to Secrets and Seals when the account's keys are replaced meanwhile. */

const AT = '2026-01-05T10:00:00.000Z';
const payload = (ciphertext: string) => ({ alg: 'A256GCM' as const, iv: 'iv', ciphertext });

const row = (patch: Partial<Row> = {}): Row =>
  ({
    _id: 'n1',
    title: 'title',
    encryptedBody: payload('server'),
    wrappedNoteKey: payload('key'),
    archived: false,
    deletedAt: null,
    position: 1024,
    createdAt: AT,
    updatedAt: AT,
    color: null,
    pattern: null,
    pinned: false,
    expiresAt: null,
    burnAfterReading: false,
    snoozedUntil: null,
    tags: [],
    rev: 5,
    contentRev: 5,
    ...patch,
  }) as Row;

const empty = (patch: Partial<NoteQueue> = {}): NoteQueue => ({
  userId: 'u1',
  tier: 'seals',
  noteId: 'n1',
  confirmed: row(),
  ops: [],
  generation: 1,
  ...patch,
});
const add = (queue: NoteQueue, id: string, change: Change, from = { contentRev: 5 }) =>
  addOp(queue, { change, id, editedAt: AT, from });
const text = (ciphertext: string): Change => ({
  kind: 'content',
  text: { title: 'mine', encryptedBody: payload(ciphertext), wrappedNoteKey: payload('key') },
});
const brief = ({ ops }: NoteQueue) => ops.map(({ kind, state, problem }) => [kind, state, problem?.reason]);

describe('supersede', () => {
  it('sets texts under the old keys aside and lets the rest go on', () => {
    const queue = add(add(empty(), 'a', text('old')), 'b', { kind: 'color', color: 'red' });
    const next = supersede(queue, 2);
    expect(brief(next)).toEqual([
      ['content', 'blocked', 'outdated'],
      ['color', 'queued', undefined],
    ]);
    expect(next.ops[0].problem?.generation).toBe(1);
    expect(next).toMatchObject({ generation: 2, confirmed: { outdated: 1 } });
    // Once more changes nothing, and a second key change keeps the number of the first.
    expect(supersede(next, 2)).toBe(next);
    expect(supersede(next, 3).ops[0].problem?.generation).toBe(1);
  });

  it('a new title goes on, without the old wrapped key', () => {
    const queue = add(empty(), 'a', { kind: 'content', text: { title: 'new', wrappedNoteKey: payload('key') } });
    const [op] = supersede(queue, 2).ops;
    expect(op).toMatchObject({ state: 'queued', text: { title: 'new' } });
    expect(op.kind === 'content' && op.text.wrappedNoteKey).toBeUndefined();
  });

  it('does not concern Notes, or a queue that has no text yet', () => {
    const notes = empty({ tier: 'notes' });
    expect(supersede(notes, 2)).toBe(notes);
    expect(supersede(empty({ generation: undefined }), 2).generation).toBe(2);
  });
});

describe('deleting a note with a change that waits for the user', () => {
  const queue = supersede(add(empty(), 'a', text('old')), 2);
  const deleted = add(queue, 'b', { kind: 'delete' });

  it('undo brings the change back as well', () => {
    expect(brief(deleted)).toEqual([['delete', 'queued', undefined]]);
    expect(brief(add(deleted, 'c', { kind: 'restore' }))).toEqual([['content', 'blocked', 'outdated']]);
  });

  it('so does an edit elsewhere that keeps the note', () => {
    const answer: Answer = { outcome: 'lost', reason: null, versionId: null, note: row({ rev: 7, contentRev: 7 }) };
    expect(brief(settle(deleted, 'b', answer, () => 'new').queue)).toEqual([['content', 'blocked', 'outdated']]);
  });
});

it('a note made anew from a copy under the old keys is not sent as it is', () => {
  let ids = 0;
  const gone: Answer = { outcome: 'gone', reason: 'deleted', versionId: null, note: null };
  const queue = supersede(add(empty(), 'a', { kind: 'restore' }), 2);
  const { ops } = settle(queue, 'a', gone, () => `new${++ids}`).queue;
  expect(ops).toMatchObject([{ kind: 'create', state: 'blocked', problem: { reason: 'outdated', generation: 1 } }]);
});

it('shows what the server has in place of a text nobody can open', () => {
  const queue = supersede(add(add(empty(), 'a', text('old')), 'b', { kind: 'color', color: 'red' }), 2);
  const shown = showNote(queue, row({ title: 'from the server' }));
  expect(shown).toMatchObject({ title: 'from the server', encryptedBody: payload('server'), color: 'red' });
});

it('a rewritten text is sent as the same change', () => {
  const queue = supersede(add(empty(), 'a', text('old')), 2);
  const [op] = rewrite(queue, 'a', { title: 'mine', encryptedBody: payload('new') }).ops;
  expect(op).toMatchObject({ id: 'a', state: 'queued', base: 5, text: { encryptedBody: payload('new') } });
  expect(op.problem).toBeUndefined();
});

it('an erased note is made anew under its id, once the user wants it', () => {
  let ids = 0;
  const newId = () => `new${++ids}`;
  const queue = add(empty({ confirmed: row({ color: 'blue', pinned: true }) }), 'a', text('mine'));
  const gone = settle(queue, 'a', { outcome: 'gone', reason: 'unknown', note: null } as unknown as Answer, newId).queue;
  expect(brief(gone)).toEqual([['content', 'blocked', 'erased']]);
  const again = recreate(gone, gone.ops[0].id, newId);
  expect(brief(again)).toEqual([
    ['create', 'queued', undefined],
    ['meta', 'queued', undefined],
  ]);
  expect(applyOps(null, again.ops, 'n1')).toMatchObject({
    title: 'mine',
    color: 'blue',
    pinned: true,
    encryptedBody: payload('mine'),
    wrappedNoteKey: payload('key'),
  });
});

describe('the engine', () => {
  let names = 0;
  let outbox: Outbox;
  beforeEach(() => {
    outbox = openOutbox(openSyncDatabase(`keys-${++names}`));
  });
  afterEach(() => outbox.close());

  const start = (deps: Partial<SyncDeps>) => {
    const sent: PendingOp[] = [];
    const blocked: string[] = [];
    const engine = createSync({
      userId: 'u1',
      outbox,
      onEvent: (event) => void (event.type === 'blocked' && blocked.push(event.problem.reason)),
      ...deps,
      send: async (queue, op) => {
        sent.push(op);
        if (deps.send) return deps.send(queue, op);
        return { outcome: 'applied', reason: null, versionId: null, note: row({ rev: 9, contentRev: 9 }) };
      },
    });
    return { engine, sent, blocked };
  };

  it('never sends what was encrypted before the change, and says so', async () => {
    let online = false;
    let generation = 1;
    const { engine, sent, blocked } = start({ isOnline: () => online, generation: () => generation });
    const note = { tier: 'secrets' as const, noteId: 'n1' };
    await engine.add({ ...note, change: text('old'), from: { contentRev: 5 }, generation: 1 });
    await engine.add({ ...note, change: { kind: 'color', color: 'red' } });
    generation = 2;
    online = true;
    await engine.push();
    expect(sent).toEqual([]);
    expect(blocked).toEqual(['outdated']);

    const [{ ops }] = engine.queues();
    await engine.rewrite(note, ops[0].id, { title: 'mine', encryptedBody: payload('new') });
    expect(sent.map(({ kind }) => kind)).toEqual(['content', 'color']);
    expect(sent[0]).toMatchObject({ id: ops[0].id, text: { encryptedBody: payload('new') } });
    expect(engine.queues()).toEqual([]);
    engine.stop();
  });

  it('sets a text aside that an editor encrypted before it heard of the change', async () => {
    const { engine, sent } = start({ generation: () => 2 });
    await engine.add({ tier: 'secrets', noteId: 'n1', change: text('old'), from: { contentRev: 5 }, generation: 1 });
    await engine.push();
    expect(sent).toEqual([]);
    expect(engine.queues()[0].ops[0].problem).toEqual({ reason: 'outdated', generation: 1 });
    engine.stop();
  });

  it('remembers of which keys a note was when its deletion is undone', async () => {
    let online = false;
    let generation = 1;
    const gone: Answer = { outcome: 'gone', reason: 'unknown', versionId: null, note: null };
    const { engine, sent } = start({ isOnline: () => online, generation: () => generation, send: async () => gone });
    const ref = { tier: 'secrets' as const, noteId: 'n1' };
    const look = { color: null, pattern: null, tags: [], position: 1 };
    const note = { title: 'mine', encryptedBody: payload('old'), ...look };
    await engine.add({ ...ref, change: { kind: 'create', note }, generation: 1 });
    const shown = showNote(engine.queues()[0]);
    generation = 2;
    await engine.add({ ...ref, change: { kind: 'delete' }, note: shown, from: { textOp: shown?.textOp } });
    await engine.add({ ...ref, change: { kind: 'restore' }, note: shown });
    online = true;
    await engine.push();
    expect(sent.map(({ kind }) => kind)).toEqual(['restore']);
    expect(engine.queues()[0].ops).toMatchObject([
      { kind: 'create', state: 'blocked', problem: { reason: 'outdated', generation: 1 } },
    ]);
    engine.stop();
  });

  it('forgets only the tiers it is told to', async () => {
    const { engine } = start({ isOnline: () => false });
    for (const tier of ['notes', 'secrets', 'seals'] as const) {
      await engine.add({ tier, noteId: tier, change: { kind: 'color', color: 'red' } });
    }
    await engine.clear(['secrets', 'seals']);
    expect(engine.queues().map(({ tier }) => tier)).toEqual(['notes']);
    engine.stop();
  });
});
