/** @jest-environment jsdom */
import '@/test/idb';

import { createSync, PendingChangesError, type SyncDeps, type SyncEvent, type TabMessage } from '../engine';
import { openSyncDatabase } from '../database';
import { openOutbox, type Outbox } from '../outbox';
import type { Answer, Change, PendingOp, Row } from '../types';

const creation = (title: string): Change => ({
  kind: 'create',
  note: { title, content: title, color: null, pattern: null, tags: [], position: 1 },
});
const edit = (content: string): Change => ({ kind: 'content', text: { content } });

let rev = 0;
/** A server that applies everything. */
const applied = (op: PendingOp): Answer => {
  const text = op.kind === 'content' ? op.text : op.kind === 'create' ? op.note : {};
  return {
    outcome: 'applied',
    reason: null,
    versionId: null,
    note: {
      _id: 'n',
      deletedAt: null,
      expiresAt: null,
      tags: [],
      ...text,
      rev: ++rev,
      contentRev: rev,
    } as unknown as Row,
  };
};
const failure = (code?: string, message = 'failed') =>
  Object.assign(new Error(message), code ? { data: { code } } : {});

let names = 0;
let outbox: Outbox;
const engines: { stop: () => void }[] = [];
beforeEach(() => {
  outbox = openOutbox(openSyncDatabase(`test-${++names}`));
});
afterEach(async () => {
  for (const engine of engines.splice(0)) engine.stop();
  await outbox.close();
});

function start(deps: Partial<SyncDeps> = {}) {
  const sent: PendingOp[] = [];
  const events: SyncEvent[] = [];
  const send = deps.send ?? (async (_queue, op) => applied(op));
  const engine = createSync({
    userId: 'u1',
    outbox,
    onEvent: (event) => void events.push(event),
    ...deps,
    send: (queue, op) => {
      sent.push(op);
      return send(queue, op);
    },
  });
  engines.push(engine);
  return { engine, sent, events };
}

const kinds = (ops: PendingOp[]) => ops.map(({ kind }) => kind);

describe('taking changes in', () => {
  it('shows a change at once, stores it, sends it, and forgets it', async () => {
    const { engine, sent, events } = start();
    const added = engine.add({ tier: 'notes', noteId: 'n', change: creation('a') });
    expect(engine.queues()).toHaveLength(1);
    await added;
    await engine.push();
    expect(kinds(sent)).toEqual(['create']);
    expect(engine.queues()).toEqual([]);
    expect(await outbox.all('u1')).toEqual([]);
    expect(events.map(({ type }) => type)).toEqual(['answered', 'caughtUp']);
  });

  it('keeps it across a restart while there is no connection', async () => {
    const offline = start({ isOnline: () => false });
    await offline.engine.add({ tier: 'notes', noteId: 'n', change: creation('a') });
    await offline.engine.push();
    offline.engine.stop();
    expect(offline.sent).toEqual([]);

    const online = start();
    await online.engine.reload();
    expect(online.engine.queues()).toHaveLength(1);
    await online.engine.push();
    expect(online.sent).toHaveLength(1);
  });

  it('changes made before any of them is stored are all kept, in order', async () => {
    const { engine } = start({ isOnline: () => false });
    await Promise.all(
      ['a', 'b', 'c'].map((name) => engine.add({ tier: 'notes', noteId: name, change: creation(name) })),
    );
    expect((await outbox.all('u1')).map(({ noteId }) => noteId).sort()).toEqual(['a', 'b', 'c']);
    expect(engine.queues()).toHaveLength(3);
  });

  it('where nothing can be stored, a change counts as saved once the server has it', async () => {
    const broken = { ...outbox, update: () => Promise.reject(new Error('QuotaExceededError')) };
    const { engine, sent } = start({ outbox: broken });
    await engine.add({ tier: 'notes', noteId: 'n', change: creation('a') });
    expect(sent).toHaveLength(1);

    const offline = start({ outbox: broken, isOnline: () => false });
    await expect(offline.engine.add({ tier: 'notes', noteId: 'n', change: creation('a') })).rejects.toThrow('Quota');
    expect(offline.engine.queues()).toEqual([]);
  });
});

describe('sending', () => {
  it('sends in the order of the first changes, each note one at a time', async () => {
    let online = false;
    const { engine, sent } = start({ isOnline: () => online });
    await engine.add({ tier: 'notes', noteId: 'a', change: creation('a') });
    await engine.add({ tier: 'notes', noteId: 'b', change: creation('b') });
    await engine.add({ tier: 'notes', noteId: 'a', change: { kind: 'archived', archived: true } });
    const [queue] = engine.queues().filter(({ noteId }) => noteId === 'a');
    await engine.add({ tier: 'notes', noteId: 'a', change: edit('later'), from: { textOp: queue.ops[0].id } });
    online = true;
    await engine.push();
    expect(sent.map((op) => (op.kind === 'create' ? op.note.content : op.kind))).toEqual(['later', 'b', 'archived']);
  });

  it('an edit made while the one before is on its way is based on its answer', async () => {
    let release = () => {};
    const { engine, sent } = start({
      send: async (_queue, op) => {
        if (op.id === ids[0]) await new Promise<void>((resolve) => (release = resolve));
        return applied(op);
      },
    });
    const ids = ['00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002'];
    await engine.add({ tier: 'notes', noteId: 'n', change: edit('one'), from: { contentRev: 3 }, id: ids[0] });
    while (sent.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    await engine.add({
      tier: 'notes',
      noteId: 'n',
      change: edit('two'),
      from: { contentRev: 3, textOp: ids[0] },
      id: ids[1],
    });
    release();
    await engine.push();
    expect(sent.map(({ base }) => base)).toEqual([3, rev - 1]);
    // And one from the same editor, long after.
    await engine.add({ tier: 'notes', noteId: 'n', change: edit('three'), from: { contentRev: 3, textOp: ids[1] } });
    await engine.push();
    expect(sent[2].base).toBe(rev - 1);
  });

  it('repeats exactly the same operation after a lost answer, later edits separately', async () => {
    let lose = true;
    const { engine, sent } = start({
      send: async (_queue, op) => {
        if (lose) throw failure();
        return applied(op);
      },
    });
    await engine.add({ tier: 'notes', noteId: 'n', change: edit('one'), from: { contentRev: 3 }, id: 'first' });
    await engine.push();
    await engine.add({ tier: 'notes', noteId: 'n', change: edit('two'), from: { contentRev: 3, textOp: 'first' } });
    await engine.push();
    lose = false;
    await engine.push();
    expect(new Set(sent.slice(0, -1).map(({ id }) => id))).toEqual(new Set(['first']));
    expect(sent.at(-1)).toMatchObject({ text: { content: 'two' } });
    expect(engine.queues()).toEqual([]);
  });

  const addTwo = async (engine: ReturnType<typeof start>['engine']) => {
    await engine.add({ tier: 'notes', noteId: 'a', change: creation('a') });
    await engine.add({ tier: 'notes', noteId: 'b', change: creation('b') });
    await engine.push();
  };

  it('one note the server fails for does not hold up the others', async () => {
    const { engine } = start({
      send: async (queue, op) => {
        if (queue.noteId === 'a') throw failure('INTERNAL_SERVER_ERROR');
        return applied(op);
      },
    });
    await addTwo(engine);
    expect(engine.queues()).toMatchObject([{ noteId: 'a', ops: [{ state: 'sent' }] }]);
  });

  it('a refused one waits for the user, who can give it up', async () => {
    const { engine, events } = start({
      send: async (queue, op) => {
        if (queue.noteId === 'a') throw failure('BAD_REQUEST', 'too long');
        return applied(op);
      },
    });
    await addTwo(engine);
    const [queue] = engine.queues();
    expect(queue).toMatchObject({ noteId: 'a', ops: [{ state: 'blocked', problem: { message: 'too long' } }] });
    expect(events).toContainEqual(expect.objectContaining({ type: 'blocked', noteId: 'a' }));
    await expect(engine.settled('notes', 'a')).rejects.toBeInstanceOf(PendingChangesError);
    await engine.discard(queue, queue.ops[0].id);
    expect(engine.queues()).toEqual([]);
    await engine.settled('notes', 'a');
  });

  it.each([
    ['UNAUTHORIZED', 'UNAUTHORIZED'],
    ['FORBIDDEN', 'ACCOUNT_MISMATCH'],
    ['CONFLICT', 'GENERATION_MISMATCH'],
  ])('%s %s: sends nothing more and keeps everything', async (code, message) => {
    const { engine, sent } = start({ send: () => Promise.reject(failure(code, message)) });
    await engine.add({ tier: 'notes', noteId: 'a', change: creation('a') });
    await engine.push();
    const before = sent.length;
    await engine.add({ tier: 'notes', noteId: 'b', change: creation('b') });
    await engine.push();
    expect(new Set(sent.map(({ id }) => id)).size).toBeLessThanOrEqual(before);
    expect(await outbox.all('u1')).toHaveLength(2);
  });
});

describe('several tabs', () => {
  function tabs() {
    const listeners: ((message: TabMessage) => void)[] = [];
    const channelOf = (own: { listener?: (message: TabMessage) => void }): SyncDeps['channel'] => ({
      post: (message) => listeners.forEach((listener) => listener !== own.listener && listener(message)),
      listen: (listener) => {
        own.listener = listener;
        listeners.push(listener);
        return () => void listeners.splice(listeners.indexOf(listener), 1);
      },
    });
    let turn: Promise<void> = Promise.resolve();
    const exclusively = (work: () => Promise<void>) => (turn = turn.then(work, work));
    return [start({ channel: channelOf({}), exclusively }), start({ channel: channelOf({}), exclusively })];
  }

  it('send a change once, and both hear the answer', async () => {
    const [one, two] = tabs();
    await one.engine.add({ tier: 'notes', noteId: 'n', change: creation('a') });
    await Promise.all([one.engine.push(), two.engine.push()]);
    expect([...one.sent, ...two.sent]).toHaveLength(1);
    for (const { events } of [one, two]) expect(events).toContainEqual(expect.objectContaining({ type: 'answered' }));
  });

  it('a tab that missed a message sees at the next round that there is nothing left', async () => {
    const asleep = start({ isOnline: () => false });
    await asleep.engine.add({ tier: 'notes', noteId: 'n', change: creation('a') });
    await start().engine.push();
    expect(asleep.engine.queues()).toHaveLength(1);
    await asleep.engine.push();
    expect(asleep.engine.queues()).toEqual([]);
  });

  it('one that deletes a new note not knowing of the text in the other does not delete that', async () => {
    const [one, two] = [start({ isOnline: () => false }), start({ isOnline: () => false })];
    const note = { tier: 'notes' as const, noteId: 'n' };
    await one.engine.add({ ...note, change: creation('a'), id: 'first' });
    await one.engine.add({ ...note, change: edit('unseen'), from: { textOp: 'first' }, id: 'second' });
    await two.engine.reload();
    await two.engine.add({ ...note, change: { kind: 'delete' }, from: { textOp: 'first' } });
    expect(two.engine.queues()).toMatchObject([{ ops: [{ kind: 'create', note: { content: 'unseen' } }] }]);
    expect(two.events).toEqual([{ type: 'notDeleted', tier: 'notes', noteId: 'n', title: 'a' }]);
    await two.engine.add({ ...note, change: { kind: 'delete' }, from: { textOp: 'second' } });
    expect(two.engine.queues()).toEqual([]);
    expect(two.events).toHaveLength(1);
  });

  it('both texts are sent when both edit the same note', async () => {
    const [one, two] = tabs();
    await Promise.all([
      one.engine.add({ tier: 'notes', noteId: 'n', change: edit('one'), from: { contentRev: 3 } }),
      two.engine.add({ tier: 'notes', noteId: 'n', change: edit('two'), from: { contentRev: 3 } }),
    ]);
    await Promise.all([one.engine.push(), two.engine.push()]);
    expect([...one.sent, ...two.sent].map(({ base }) => base)).toEqual([3, 3]);
  });
});

it('another account sees and sends nothing of it', async () => {
  const mine = start({ isOnline: () => false });
  await mine.engine.add({ tier: 'notes', noteId: 'n', change: creation('a') });
  mine.engine.stop();
  const theirs = start({ userId: 'u2' });
  await theirs.engine.reload();
  await theirs.engine.push();
  expect(theirs.sent).toEqual([]);
  await theirs.engine.clear();
  expect(await outbox.all('u1')).toHaveLength(1);
});
