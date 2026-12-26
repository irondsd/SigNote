/** @jest-environment jsdom */
import '@/test/idb';

import { openSyncDatabase, type KeptFile } from '../database';
import { createSync, type SyncEvent } from '../engine';
import { openFileStore, type FileStore } from '../files';
import { openOutbox } from '../outbox';
import type { Answer, Change, PendingOp, Row } from '../types';
import { filesIn, filesNotSettled, sendFilesOf } from '../uploads';

const DAY = 24 * 60 * 60 * 1000;
const USER = 'u1';
const bytes = (size: number) => new Uint8Array(size).buffer;
const file = (id: string, patch: Partial<KeptFile> = {}) => ({
  userId: USER,
  id,
  filename: `${id}.png`,
  mimeType: 'image/png',
  state: 'unsent' as const,
  ...patch,
});
const mention = (...ids: string[]) => ids.map((id) => `<div data-file-id="${id}"></div>`).join('');

let names = 0;
let database: ReturnType<typeof openSyncDatabase>;
let files: FileStore;
beforeEach(() => {
  database = openSyncDatabase(`files-${++names}`);
  files = openFileStore(database, 100);
});
afterEach(async () => {
  jest.restoreAllMocks();
  await database.close();
});
const at = (now: number) => jest.spyOn(Date, 'now').mockReturnValue(now);
/** As if the file had been here for so long. */
const age = async (id: string, ms: number) => {
  const db = await database.open();
  const kept = await db.get('files', [USER, id]);
  await db.put('files', { ...kept!, at: new Date(Date.now() - ms).toISOString() });
};
const here = async (...ids: string[]) => {
  const found = await Promise.all(ids.map((id) => files.get(USER, id)));
  return ids.filter((_, index) => found[index]);
};

describe('files on this device', () => {
  it('make room for each other, the ones not opened for longest first, but unsent ones stay', async () => {
    await files.keep(file('unsent'), bytes(40));
    await files.keep(file('a', { state: 'copy' }), bytes(30));
    await files.keep(file('b', { state: 'copy' }), bytes(30));
    await age('a', 2 * DAY);
    await age('b', 3 * DAY);
    await files.opened(USER, 'b');
    await files.keep(file('c', { state: 'copy' }), bytes(20));
    expect(await here('unsent', 'a', 'b', 'c')).toEqual(['unsent', 'b', 'c']);
    // Not at the expense of everything else.
    await files.keep(file('huge', { state: 'copy' }), bytes(90));
    expect(await here('unsent', 'huge')).toEqual(['unsent']);
    // One that is nowhere else is always taken in.
    await files.keep(file('more'), bytes(90));
    expect(await here('unsent', 'more')).toEqual(['unsent', 'more']);
  });

  it('go when nothing mentions them, but a new one waits for its note first', async () => {
    await files.keep(file('copy', { state: 'copy' }), bytes(1));
    await files.keep(file('used', { state: 'copy' }), bytes(1));
    await files.keep(file('new'), bytes(1));
    await files.keep(file('old'), bytes(1));
    await age('old', 8 * DAY);
    await files.sweep(USER, ({ id }) => id === 'used');
    expect(await here('copy', 'used', 'new', 'old')).toEqual(['used', 'new']);
  });

  it('are not taken in for an account that has signed out meanwhile', async () => {
    await files.keep(file('a', { state: 'copy' }), bytes(1), () => false);
    expect(await here('a')).toEqual([]);
  });

  it('copies go on signing out, unsent ones with the unsent changes', async () => {
    await files.keep(file('copy', { state: 'copy' }), bytes(1));
    await files.keep(file('plain'), bytes(1));
    await files.keep(file('sealed', { encryption: { iv: 'iv', generation: 0 } }), bytes(1));
    await files.keep(file('theirs', { userId: 'u2' }), bytes(1));
    await files.clearCopies();
    expect(await here('copy', 'plain', 'sealed')).toEqual(['plain', 'sealed']);
    await files.clear(USER, { encryptedOnly: true });
    expect(await here('plain', 'sealed')).toEqual(['plain']);
    await files.clear(USER);
    expect(await files.any(USER)).toBe(false);
    expect(await files.any('u2')).toBe(true);
  });
});

const content = (html: string): Change => ({ kind: 'content', text: { content: html } });
const creation = (html: string): Change => ({
  kind: 'create',
  note: { title: '', content: html, color: null, pattern: null, tags: [], position: 1 },
});
const opOf = (change: Change) => change as PendingOp;

it('a change brings the files its text mentions, encrypted or not', () => {
  expect(filesIn(opOf(content(mention('a', 'b', 'a'))))).toEqual(['a', 'b']);
  expect(filesIn(opOf({ kind: 'content', text: { fileIds: ['c'] } }))).toEqual(['c']);
  expect(filesIn(opOf({ kind: 'color', color: 'red' }))).toEqual([]);
});

describe('sending', () => {
  let posted: string[];
  let refuse: Record<string, unknown> | null;
  const post = async ({ file: { id } }: { file: KeptFile }) => {
    if (refuse) throw Object.assign(new Error(String(refuse.message)), { data: refuse.code ? refuse : undefined });
    posted.push(id);
  };
  const sendFiles = (op: PendingOp, generation = 0) =>
    sendFilesOf(op, { files, userId: USER, generation: () => generation, post });
  beforeEach(() => {
    posted = [];
    refuse = null;
  });

  it('happens once, and again if no note came for the file in a day', async () => {
    const op = opOf(content(mention('a', 'elsewhere')));
    await files.keep(file('a'), bytes(1));
    await sendFiles(op);
    await sendFiles(op);
    expect(posted).toEqual(['a']);
    at(Date.now() + 2 * DAY);
    await sendFiles(op);
    expect(posted).toEqual(['a', 'a']);
    await files.settled(USER, ['a']);
    at(Date.now() + 2 * DAY);
    await sendFiles(op);
    expect(posted).toEqual(['a', 'a']);
  });

  it('leaves out what was encrypted with replaced keys', async () => {
    await files.keep(file('a', { encryption: { iv: 'iv', generation: 0 } }), bytes(1));
    await sendFiles(opOf({ kind: 'content', text: { fileIds: ['a'] } }), 1);
    expect(posted).toEqual([]);
  });

  function start(answer: (op: PendingOp, missingFiles?: string[]) => Partial<Answer> = () => ({})) {
    const outbox = openOutbox(database);
    const log: string[] = [];
    const events: SyncEvent[] = [];
    const engine = createSync({
      userId: USER,
      outbox,
      onEvent: (event) => void events.push(event),
      send: async (_queue, op, missingFiles) => {
        log.push(...posted.splice(0), op.kind);
        const note = { _id: 'n', content: 'x', contentRev: 1, tags: [] } as unknown as Row;
        return { outcome: 'applied', reason: null, versionId: null, note, ...answer(op, missingFiles) };
      },
      files: {
        send: (op) => sendFiles(op),
        notSettled: (op) => filesNotSettled(op, files, USER),
        settled: (op) => files.settled(USER, filesIn(op)),
        neededAgain: (op) => files.neededAgain(USER, filesIn(op)),
      },
    });
    return { engine, log, events };
  }
  const ref = { tier: 'notes' as const, noteId: 'n' };

  it('comes before the note, which then keeps it', async () => {
    await files.keep(file('a'), bytes(1));
    const { engine, log } = start();
    await engine.add({ ...ref, change: creation(mention('a')) });
    await engine.push();
    expect(log).toEqual(['a', 'create']);
    expect(await files.about(USER, 'a')).toMatchObject({ state: 'copy' });
    engine.stop();
  });

  it('holds the note back while it does not work, which stays editable', async () => {
    await files.keep(file('a'), bytes(1));
    refuse = { message: 'offline' };
    const { engine, log } = start();
    await engine.add({ ...ref, change: creation(mention('a')) });
    await engine.push();
    expect(log).toEqual([]);
    expect(engine.queues()[0].ops).toMatchObject([{ kind: 'create', state: 'queued', failures: expect.any(Number) }]);
    refuse = null;
    await engine.push();
    expect(log).toEqual(['a', 'create']);
    engine.stop();
  });

  it('that the server refuses leaves the note to the user, who can try again', async () => {
    await files.keep(file('a'), bytes(1));
    refuse = { message: 'Storage quota exceeded', code: 'BAD_REQUEST' };
    const { engine, log, events } = start();
    await engine.add({ ...ref, change: creation(mention('a')) });
    await engine.push();
    const [queue] = engine.queues();
    expect(queue.ops).toMatchObject([{ state: 'blocked', problem: { message: 'Storage quota exceeded' } }]);
    expect(events).toContainEqual(expect.objectContaining({ type: 'blocked' }));
    refuse = null;
    await engine.retry(queue, queue.ops[0].id);
    expect(log).toEqual(['a', 'create']);
    engine.stop();
  });

  /** The first request about the note is lost, and by the next one the account is full and the upload cleaned up. */
  describe('again after a long time without a connection', () => {
    const lost = () => new Error('Failed to fetch');
    const missing = () => Object.assign(new Error('FILES_MISSING'), { data: { code: 'BAD_REQUEST' } });
    const comeBackLater = async (answer: (missingFiles?: string[]) => Partial<Answer>) => {
      await files.keep(file('a'), bytes(1));
      let isLost = true;
      const started = start((_op, missingFiles) => {
        if (isLost) throw lost();
        return answer(missingFiles);
      });
      await started.engine.add({ ...ref, change: creation(mention('a')) });
      await started.engine.push();
      expect(started.engine.queues()[0].ops).toMatchObject([{ state: 'sent' }]);
      expect(await files.about(USER, 'a')).toMatchObject({ state: 'uploaded' });
      await age('a', 8 * DAY);
      isLost = false;
      refuse = { message: 'Storage quota exceeded', code: 'BAD_REQUEST' };
      await started.engine.push();
      return started;
    };

    it('keeps the note and the file if neither had arrived', async () => {
      const { engine, events } = await comeBackLater((missingFiles) => {
        if (missingFiles?.includes('a')) throw missing();
        return {};
      });
      const [queue] = engine.queues();
      expect(queue.ops).toMatchObject([
        { kind: 'create', state: 'blocked', problem: { reason: 'refused', message: 'Storage quota exceeded' } },
      ]);
      expect(events).toContainEqual(expect.objectContaining({ type: 'blocked' }));
      // Not a copy, which could go at any time.
      expect(await files.about(USER, 'a')).toMatchObject({ state: 'uploaded' });
      await files.clearCopies();
      expect(await here('a')).toEqual(['a']);

      posted = [];
      refuse = null;
      await engine.retry(queue, queue.ops[0].id);
      expect(engine.queues()).toEqual([]);
      expect(await files.about(USER, 'a')).toMatchObject({ state: 'copy' });
      engine.stop();
    });

    it('is not needed if the note had arrived and only the answer was lost', async () => {
      const { engine } = await comeBackLater(() => ({}));
      expect(engine.queues()).toEqual([]);
      expect(await files.about(USER, 'a')).toMatchObject({ state: 'copy' });
      engine.stop();
    });
  });

  it('is repeated for a note that is made anew because the server does not have it any more', async () => {
    await files.keep(file('a', { state: 'copy' }), bytes(1));
    const { engine, log } = start((op) =>
      op.kind === 'content' ? { outcome: 'gone', reason: 'deleted', note: null } : {},
    );
    await engine.add({ ...ref, change: content(mention('a')), from: { contentRev: 1 } });
    await engine.push();
    expect(log).toEqual(['content', 'a', 'create']);
    engine.stop();
  });
});
