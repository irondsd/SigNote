import 'fake-indexeddb/auto';

import { v7 as uuidv7 } from 'uuid';

import { POSITION_STEP } from '@/config/constants';
import { cleanupExpiredRows } from '@/controllers/cleanup';
import { prepareNotePromotion, promoteNoteToSecret } from '@/controllers/promotions';
import type { Db } from '@/db/client';
import { notes, noteVersions, users } from '@/db/schema';
import { notesRouter } from '@/server/routers/notes';
import { tagsRouter } from '@/server/routers/tags';
import { advance, useManualClock } from '@/test/clock';
import { resetTestDb, setupTestDb, teardownTestDb } from '@/test/db';
import { randomFrom } from '@/test/random';
import { showNote } from '../applyPending';
import { createSync, type AddInput, type SyncEngine } from '../engine';
import { openOutbox, type Outbox } from '../outbox';
import { sendOp } from '../transport';
import type { Change, Row, TextSource } from '../types';

jest.mock('@/server/auth/routeAuth', () => ({
  ...jest.requireActual('@/server/auth/routeAuth'),
  authenticateRequest: async () => ({ userId: 'owner', sid: 'sid', provider: 'siwe' }),
}));

/**
 * Several devices with the real engine, against the real routers. Requests and
 * answers get lost, the app is closed in the middle of things, clocks are wrong,
 * and editors stay open while the note changes elsewhere.
 *
 * In the end every device shows the same, and every text anybody saved is in a
 * note, in its history, or waiting for the user. Not kept are only texts that
 * someone had in front of them when they saved another over them or deleted the
 * note, and notes that destroyed themselves.
 */

jest.setTimeout(60_000);

const OWNER = 'owner';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const ctx = () => ({ req: new Request('http://localhost/api/trpc') }) as never;
const noteApi = notesRouter.createCaller(ctx);
const tagApi = tagsRouter.createCaller(ctx);

let db: Db;
beforeAll(async () => {
  db = await setupTestDb();
});
afterAll(teardownTestDb);
beforeEach(async () => {
  await resetTestDb(db);
  await db.insert(users).values({ id: OWNER, displayName: 'Owner' });
  useManualClock();
});
afterEach(() => {
  jest.useRealTimers();
});

const overTheWire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** The routers behind an interface like the browser's client. */
const api = {
  notes: Object.fromEntries(
    Object.keys(notesRouter._def.record)
      .filter((name) => name !== 'versions')
      .map((name) => [
        name,
        {
          mutate: async (input: unknown) => {
            const sent = overTheWire(input);
            await null;
            try {
              return overTheWire(await (noteApi[name as 'delete'] as (input: unknown) => Promise<unknown>)(sent));
            } catch (error) {
              const { message, code } = error as { message: string; code?: string };
              throw Object.assign(new Error(message), { data: { code: code ?? 'INTERNAL_SERVER_ERROR' } });
            }
          },
        },
      ]),
  ),
} as unknown as Parameters<typeof sendOp>[0];

type Editor = { noteId: string; note: Row; text: string; from: TextSource };

class Crash extends Error {}

function makeDevice(name: string, clockError: number, random: () => number, network: { bad: boolean }) {
  const pick = <T>(items: T[]): T | undefined => items[Math.floor(random() * items.length)];
  let outbox: Outbox;
  let engine: SyncEngine;
  let crashIn = Infinity;
  /** What the lists hold: the server's answers, without anything pending. */
  let rows = new Map<string, Row>();
  let editors: Editor[] = [];

  /** Runs the synchronous part of `work` by this device's clock. */
  const byOwnClock = <T>(work: () => T): T => {
    advance(clockError);
    try {
      return work();
    } finally {
      advance(-clockError);
    }
  };

  const start = async () => {
    const opened = openOutbox(`convergence-${name}`);
    /** The app can disappear between any two accesses to the disk. */
    const mayCrash =
      <A extends unknown[], R>(work: (...args: A) => Promise<R>) =>
      async (...args: A): Promise<R> => {
        if (crashIn <= 0) throw new Crash();
        crashIn--;
        return work(...args);
      };
    outbox = { ...opened, all: mayCrash(opened.all), update: mayCrash(opened.update) as Outbox['update'] };
    engine = createSync({
      userId: OWNER,
      outbox,
      send: async (queue, op) => {
        const luck = network.bad ? random() : 1;
        if (luck < 0.15) throw new Error('request lost');
        if (luck < 0.2) throw Object.assign(new Error('down'), { data: { code: 'INTERNAL_SERVER_ERROR' } });
        const answer = await byOwnClock(() => sendOp(api, queue, op));
        if (luck < 0.4) throw new Error('answer lost');
        return answer;
      },
      onEvent: (event) => {
        if (event.type !== 'answered') return;
        const { noteId, answer } = event;
        const known = rows.get(noteId);
        if (!answer.note) rows.delete(noteId);
        else if ((answer.note.rev ?? 0) >= (known?.rev ?? -1)) rows.set(noteId, answer.note);
      },
    });
    await engine.reload();
  };

  const stuck = () => engine.queues().filter(({ ops }) => ops[0].state === 'blocked');

  const device = {
    name,
    start,
    shows(): Row[] {
      const queues = engine.queues();
      const pending = new Map(queues.map((queue) => [queue.noteId, queue]));
      const ids = [...new Set([...rows.keys(), ...pending.keys()])].sort();
      return ids.flatMap((noteId) => {
        const queue = pending.get(noteId) ?? { userId: OWNER, tier: 'notes', noteId, confirmed: null, ops: [] };
        const note = showNote(queue, rows.get(noteId));
        return note ? [note] : [];
      });
    },
    /** What waits for the user, and what waits for that. */
    blocked: () => stuck().flatMap(({ ops }) => ops),
    unsent: () => engine.queues().filter((queue) => !stuck().includes(queue)),
    async restart() {
      engine.stop();
      crashIn = Infinity;
      editors = [];
      await start();
    },
    async refresh() {
      const all = overTheWire([
        ...(await noteApi.list({ archived: false, limit: 100 })),
        ...(await noteApi.list({ archived: true, limit: 100 })),
      ]) as unknown as Row[];
      rows = new Map(all.map((note) => [note._id, note]));
    },
    push: () => engine.push().catch(ignoreCrash),
    crashSoon() {
      crashIn = Math.floor(random() * 6);
    },
    /** False if the app went away before the change was safe. */
    async add(input: Omit<AddInput, 'tier'>): Promise<boolean> {
      try {
        await byOwnClock(() => engine.add({ tier: 'notes', ...input }));
        return true;
      } catch (error) {
        ignoreCrash(error);
        return false;
      }
    },
    openEditor(note: Row): Editor {
      const editor = {
        noteId: note._id,
        note,
        text: note.content!,
        from: { contentRev: note.contentRev, textOp: note.textOp },
      };
      editors.push(editor);
      return editor;
    },
    /** Any of the open ones, however old. */
    someEditor: () => pick(editors),
    closeEditors() {
      editors = [];
    },
  };
  return device;
}

const ignoreCrash = (error: unknown) => {
  if (!(error instanceof Crash) && (error as Error).message !== 'request lost') {
    const known = ['answer lost', 'down', 'PENDING_CHANGES'];
    if (!known.includes((error as Error).message)) throw error;
  }
};

const SEEDS = [1, 2, 3, 4, 7, 27];

it.each(SEEDS)('nothing is lost and everyone agrees in the end (seed %i)', async (seed) => {
  const random = randomFrom(seed);
  const pick = <T>(items: T[]): T | undefined => items[Math.floor(random() * items.length)];
  const network = { bad: true };
  const devices = [
    makeDevice(`${seed}-exact`, 0, random, network),
    makeDevice(`${seed}-slow`, -3 * HOUR, random, network),
    makeDevice(`${seed}-fast`, 2 * HOUR, random, network),
  ];
  for (const device of devices) await device.start();
  type Device = (typeof devices)[number];

  let texts = 0;
  const saved = new Map<string, string>(); // text → its note
  /** Texts someone saw when replacing them or deleting their note. */
  const seenAndReplaced = new Set<string>();
  /** Texts the server has had at some point, and notes that were deleted there. */
  const arrived = new Set<string>();
  const wasDeleted = new Set<string>();
  const destroyed = new Set<string>();
  const log: string[] = [];

  const observe = async () => {
    for (const { id, content, deletedAt, expiresAt } of await db.select().from(notes)) {
      arrived.add(content);
      if (deletedAt) wasDeleted.add(id);
      if (expiresAt && expiresAt <= new Date()) destroyed.add(id);
    }
    for (const { content } of await db.select().from(noteVersions)) arrived.add(content);
  };

  const save = async (device: Device, editor: Editor) => {
    const text = `text ${++texts}`;
    const id = uuidv7();
    const change: Change = {
      kind: 'content',
      text: random() < 0.7 ? { title: text, content: text } : { content: text },
    };
    log.push(`${device.name}: ${text} over ${editor.text} in ${editor.noteId.slice(-4)}`);
    if (!(await device.add({ noteId: editor.noteId, change, note: editor.note, from: editor.from, id }))) return;
    saved.set(text, editor.noteId);
    seenAndReplaced.add(editor.text);
    editor.text = text;
    editor.from = { ...editor.from, textOp: id };
  };
  const onShown = (work: (device: Device, note: Row) => Promise<unknown>) => async (device: Device) => {
    const note = pick(device.shows());
    if (note) await work(device, note);
  };
  const change = (make: (note: Row) => Change | Promise<Change>) =>
    onShown(async (device, note) => {
      const made = await make(note);
      log.push(`${device.name}: ${JSON.stringify(made)} on ${note._id.slice(-4)}`);
      return device.add({ noteId: note._id, change: made, note });
    });
  const ownNow = () => Date.now();

  const steps: Record<string, (device: Device) => Promise<unknown>> = {
    create: async (device) => {
      const text = `text ${++texts}`;
      const noteId = uuidv7();
      const top = Math.max(0, ...device.shows().map(({ position }) => position));
      const note = { title: text, content: text, color: null, pattern: null, tags: [], position: top + POSITION_STEP };
      log.push(`${device.name}: create ${text} as ${noteId.slice(-4)}`);
      if (await device.add({ noteId, change: { kind: 'create', note } })) saved.set(text, noteId);
    },
    edit: onShown((device, note) => save(device, device.openEditor(note))),
    editAgain: async (device) => {
      const editor = device.someEditor();
      if (editor) await save(device, editor);
    },
    openOnly: onShown(async (device, note) => device.openEditor(note)),
    remove: onShown(async (device, note) => {
      const from = { contentRev: note.contentRev, textOp: note.textOp };
      log.push(`${device.name}: delete ${note._id.slice(-4)} showing ${note.content}`);
      if (!(await device.add({ noteId: note._id, change: { kind: 'delete' }, note, from }))) return;
      seenAndReplaced.add(note.content!);
      wasDeleted.add(note._id);
      if (random() < 0.4) {
        if (random() < 0.5) await device.push();
        log.push(`${device.name}: undo`);
        await device.add({ noteId: note._id, change: { kind: 'restore' }, note });
      }
    }),
    color: change(() => ({ kind: 'color', color: pick(['red', 'blue', null])! })),
    archive: change((note) => ({ kind: 'archived', archived: !note.archived })),
    snooze: change(() => ({ kind: 'snooze', until: new Date(ownNow() + random() * HOUR).toISOString() })),
    wake: change((note) => ({ kind: 'snooze', until: null, position: note.position })),
    move: change(() => ({ kind: 'position', position: Math.round(random() * 1e6) })),
    pin: change((note) => ({ kind: 'meta', meta: { pinned: !note.pinned } })),
    tag: change(async () => ({
      kind: 'tags',
      tags: (await tagApi.list()).tags.map(({ _id }) => _id).filter(() => random() < 0.5),
    })),
    destroy: async (device) => {
      if (random() < 0.3) {
        await change(() => ({
          kind: 'meta',
          meta: { expiresAt: new Date(ownNow() + random() * HOUR).toISOString(), burnAfterReading: false },
        }))(device);
      }
    },
    promote: async () => {
      if (random() < 0.7) return;
      const head = pick((await db.select().from(notes)).filter(({ deletedAt, expiresAt }) => !deletedAt && !expiresAt));
      if (!head) return;
      log.push(`promote ${head.id.slice(-4)}`);
      const { note, versions } = await prepareNotePromotion(OWNER, head.id);
      for (const { content } of [note, ...versions]) seenAndReplaced.add(content);
      const encryptedBody = { alg: 'A256GCM' as const, iv: 'AAAAAAAAAAAAAAAA', ciphertext: 'AAAA' };
      await promoteNoteToSecret(OWNER, {
        id: head.id,
        expectedUpdatedAt: note.updatedAt.toISOString(),
        encryptedBody,
        versions: versions.map(({ _id }) => ({ id: _id, encryptedBody })),
        fileReplacements: [],
      });
    },
    dailyJob: async () => {
      if (random() > 0.3) return;
      log.push('two hours later: clean up');
      advance(2 * HOUR);
      await observe();
      await cleanupExpiredRows();
    },
    refresh: (device) => device.refresh(),
    push: (device) => device.push(),
    crash: async (device) => {
      device.crashSoon();
      await steps[pick(['edit', 'create', 'push', 'editAgain', 'color'])!](device);
      await device.push();
      log.push(`${device.name}: restart`);
      await device.restart();
    },
    closeEditors: async (device) => device.closeEditors(),
  };
  for (const name of ['one', 'two', 'three']) await tagApi.create({ name });

  const often = ['create', 'edit', 'edit', 'edit', 'editAgain', 'editAgain', 'push', 'push', 'refresh', 'refresh'];
  const names = [...Object.keys(steps), ...often];
  for (let step = 0; step < 150; step++) {
    await steps[pick(names)!](pick(devices)!);
    await observe();
    advance(random() * 4 * MINUTE);
  }

  // The connection is good again. Sending may give another device something new to say.
  network.bad = false;
  for (const device of devices) await device.restart();
  for (let round = 0; round < 3; round++) for (const device of devices) await device.push();
  await observe();
  expect(devices.flatMap((device) => device.unsent())).toEqual([]);

  // Agreement.
  const shown: Row[][] = [];
  for (const device of devices) {
    await device.refresh();
    shown.push(device.shows().filter(({ pending }) => !pending));
  }
  expect(shown[1]).toEqual(shown[0]);
  expect(shown[2]).toEqual(shown[0]);

  // Nothing lost.
  const heads = await db.select().from(notes);
  const versions = await db.select().from(noteVersions);
  const kept = new Set([
    ...versions.map(({ content }) => content),
    ...heads.filter(({ deletedAt }) => !deletedAt).map(({ content }) => content),
    ...devices.flatMap((device) =>
      device
        .blocked()
        .map((op) => (op.kind === 'content' ? op.text.content : op.kind === 'create' ? op.note.content : '')),
    ),
  ]);
  const lost = [...saved].filter(
    ([text, noteId]) =>
      !kept.has(text) &&
      !seenAndReplaced.has(text) &&
      !destroyed.has(noteId) &&
      // In the history of a note that somebody deleted knowingly, later on.
      !(
        arrived.has(text) &&
        wasDeleted.has(noteId) &&
        !heads.some(({ id, content }) => id === noteId && content === text)
      ),
  );
  expect({ lost, log: lost.length > 0 ? log : [] }).toEqual({ lost: [], log: [] });
});
