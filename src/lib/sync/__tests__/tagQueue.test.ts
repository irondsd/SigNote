/** @jest-environment jsdom */
import '@/test/idb';

import type { ClientTag } from '@/lib/tiers';
import { openSyncDatabase } from '../database';
import { createSync, type SyncDeps, type SyncEvent } from '../engine';
import { openOutbox, type Outbox } from '../outbox';
import { addTagOp, applyTagOps, layTagsOver, nextToSend, replaceTagIds, settleTag } from '../tagQueue';
import type { Answer, NoteQueue, Row, TagChange, TagOp, TagQueue } from '../types';

const tag = (id: string, name = id): ClientTag => ({ _id: id, name, color: 'red', createdAt: '2026-01-01' });
const blank = (noteId = 't', confirmed: ClientTag | null = null): TagQueue => ({
  userId: 'u1',
  tier: 'tags',
  noteId,
  confirmed,
  ops: [],
});
const creation = (name: string): TagChange => ({ kind: 'create', name, color: 'red' });
const rename = (name: string): TagChange => ({ kind: 'update', patch: { name } });
const recolor: TagChange = { kind: 'update', patch: { color: 'blue' } };

let ids = 0;
const after = (queue: TagQueue, ...changes: TagChange[]) =>
  changes.reduce((now, change) => addTagOp(now, { change, id: `op${++ids}`, editedAt: '2026-01-02' }), queue);
const sent = (queue: TagQueue): TagQueue => ({ ...queue, ops: queue.ops.map((op) => ({ ...op, state: 'sent' })) });

describe('taking in a change of a tag', () => {
  it('changes a new tag in place', () => {
    const { ops } = after(blank(), creation('a'), rename('b'), recolor);
    expect(ops).toMatchObject([{ kind: 'create', name: 'b', color: 'blue' }]);
  });
  it('makes one of several changes', () => {
    const { ops } = after(blank('t', tag('t')), rename('b'), recolor, rename('c'));
    expect(ops).toMatchObject([{ kind: 'update', patch: { name: 'c', color: 'blue' } }]);
  });
  it('leaves alone what was sent', () => {
    const { ops } = after(sent(after(blank(), creation('a'))), rename('b'));
    expect(ops).toMatchObject([{ kind: 'create', name: 'a' }, { patch: { name: 'b' } }]);
  });
  it('says nothing of a tag that came and went', () => {
    expect(after(blank(), creation('a'), { kind: 'delete' }).ops).toEqual([]);
  });
  it('deletes one that the server may have heard of', () => {
    const queue = after(sent(after(blank(), creation('a'))), rename('b'), { kind: 'delete' });
    expect(queue.ops.map(({ kind }) => kind)).toEqual(['create', 'delete']);
    expect(applyTagOps(null, queue.ops, 't')).toBeNull();
  });
});

it('shows changed tags in place, new ones first, and deleted ones not at all', () => {
  const list = layTagsOver(
    [tag('a'), tag('b'), tag('c')],
    [
      after(blank('b', tag('b')), rename('bee')),
      after(blank('c', tag('c')), { kind: 'delete' }),
      after(blank('new'), creation('new')),
    ],
  );
  expect(list.map(({ _id, name }) => [_id, name])).toEqual([
    ['new', 'new'],
    ['a', 'a'],
    ['b', 'bee'],
  ]);
});

it('does not delete the tag of that name that was there before', () => {
  const queue = after(sent(after(blank(), creation('a'))), { kind: 'delete' });
  expect(settleTag(queue, queue.ops[0].id, tag('old', 'a')).ops).toEqual([]);
  expect(settleTag(queue, queue.ops[0].id, tag('t', 'a')).ops).toMatchObject([{ kind: 'delete' }]);
});

const noteWith = (noteId: string, order: string, tags: string[]): NoteQueue => ({
  userId: 'u1',
  tier: 'notes',
  noteId,
  confirmed: null,
  ops: [{ kind: 'tags', tags, id: order, order, editedAt: '', state: 'queued', failures: 0 }],
});
const newTag = (id: string, order: string): TagQueue => ({
  ...blank(id),
  ops: [
    { ...(creation(id) as TagOp & { kind: 'create' }), id: order, order, editedAt: '', state: 'queued', failures: 0 },
  ],
});

it('sends a new tag before a note that has it, and otherwise the oldest first', () => {
  const never = () => false;
  expect(nextToSend([noteWith('n', '1', ['x']), newTag('x', '2')], never)?.noteId).toBe('x');
  expect(nextToSend([noteWith('n', '1', ['y']), newTag('x', '2')], never)?.noteId).toBe('n');
  // Its tag cannot be sent, so the note has to wait. Others need not.
  const failed = ({ noteId }: { noteId: string }) => noteId === 'x';
  expect(nextToSend([noteWith('n', '1', ['x']), newTag('x', '2')], failed)).toBeUndefined();
  expect(nextToSend([noteWith('n', '1', ['x']), newTag('x', '2'), noteWith('m', '3', [])], failed)?.noteId).toBe('m');
});

it('replaces an id once, also where the other one is there as well', () => {
  const became = new Map([['x', 'y']]);
  expect(replaceTagIds(noteWith('n', '1', ['x', 'z', 'y']), became).ops).toMatchObject([{ tags: ['y', 'z'] }]);
  const untouched = noteWith('n', '1', ['z']);
  expect(replaceTagIds(untouched, became)).toBe(untouched);
});

describe('sending', () => {
  let names = 0;
  let outbox: Outbox;
  const engines: { stop: () => void }[] = [];
  beforeEach(() => {
    outbox = openOutbox(openSyncDatabase(`tags-${++names}`));
  });
  afterEach(async () => {
    for (const engine of engines.splice(0)) engine.stop();
    await outbox.close();
  });

  const failure = (code?: string) => Object.assign(new Error('failed'), code ? { data: { code } } : {});

  /** `sendTag` answers for the server; what is sent is written down in order. */
  function start(sendTag: NonNullable<SyncDeps['sendTag']>, isOnline = () => true) {
    const log: string[] = [];
    const events: SyncEvent[] = [];
    const engine = createSync({
      userId: 'u1',
      outbox,
      isOnline,
      onEvent: (event) => void events.push(event),
      send: async (_queue, op) => {
        const tags = op.kind === 'create' ? op.note.tags : op.kind === 'tags' ? op.tags : [];
        log.push(`note: ${tags}`);
        return {
          outcome: 'applied',
          reason: null,
          versionId: null,
          note: { _id: 'n', tags } as unknown as Row,
        } as Answer;
      },
      sendTag: (queue, op) => {
        log.push(`${op.kind} ${queue.noteId}`);
        return sendTag(queue, op);
      },
    });
    engines.push(engine);
    return { engine, log, events };
  }
  const noteTagged = (tags: string[]) => ({
    tier: 'notes' as const,
    noteId: 'n',
    change: {
      kind: 'create' as const,
      note: { title: '', content: '', color: null, pattern: null, position: 1, tags },
    },
  });

  it('a tag and a note made with it offline arrive together', async () => {
    let online = false;
    const { engine, log } = start(
      async () => tag('x'),
      () => online,
    );
    await engine.addTag('x', creation('x'), null);
    await engine.add(noteTagged(['x']));
    expect(engine.tagQueues()).toHaveLength(1);
    expect(log).toEqual([]);
    online = true;
    await engine.push();
    expect(log).toEqual(['create x', 'note: x']);
    expect([...engine.tagQueues(), ...engine.queues()]).toEqual([]);
  });

  it('a tag that exists already takes the place of the one made here', async () => {
    let online = false;
    const { engine, log, events } = start(
      async () => tag('old', 'x'),
      () => online,
    );
    await engine.addTag('x', creation('x'), null);
    await engine.add(noteTagged(['x']));
    online = true;
    await engine.push();
    expect(log).toEqual(['create x', 'note: old']);
    expect(events).toContainEqual({ type: 'tagAnswered', id: 'x', tag: tag('old', 'x') });
    expect(engine.tagAliases()).toEqual(new Map([['x', 'old']]));

    // An editor that is still open knows only the first id.
    await engine.add({ tier: 'notes', noteId: 'n', change: { kind: 'tags', tags: ['x', 'z'] } });
    await engine.addTag('x', recolor, tag('old', 'x'));
    await engine.push();
    expect(log.slice(2)).toEqual(['note: old,z', 'update old']);
  });

  it('a lost answer is asked for again, and the note waits for it', async () => {
    let lose = true;
    const { engine, log } = start(async () => {
      if (lose) throw failure();
      return tag('x');
    });
    await engine.addTag('x', creation('x'), null);
    await engine.add(noteTagged(['x']));
    await engine.push();
    expect(log).not.toContain('note: x');
    expect(engine.tagQueues()).toMatchObject([{ ops: [{ state: 'sent' }] }]);
    lose = false;
    await engine.push();
    expect(log.slice(-2)).toEqual(['create x', 'note: x']);
  });

  it('what the server refuses is dropped and said, and nothing else waits for it', async () => {
    const { engine, events } = start(async (queue) => {
      if (queue.noteId === 'x') throw failure('CONFLICT');
      return tag('y', 'other');
    });
    await engine.addTag('x', rename('taken'), tag('x'));
    await engine.addTag('y', rename('other'), tag('y'));
    await engine.push();
    expect(engine.tagQueues()).toEqual([]);
    expect(events).toContainEqual(expect.objectContaining({ type: 'tagRefused', failure: 'exists' }));
    expect(events).toContainEqual({ type: 'tagAnswered', id: 'y', tag: tag('y', 'other') });
  });

  it('without a disk it goes to the server directly', async () => {
    outbox.updateTag = () => Promise.reject(new Error('no disk'));
    const { engine, log } = start(async () => tag('x'));
    await engine.addTag('x', creation('x'), null);
    expect(log).toEqual(['create x']);
    const offline = start(
      async () => tag('x'),
      () => false,
    );
    await expect(offline.engine.addTag('x', creation('x'), null)).rejects.toThrow('no disk');
    expect(offline.engine.tagQueues()).toEqual([]);
  });
});
