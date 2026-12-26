import 'fake-indexeddb/auto';

import { eq } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import { MAX_VERSIONS, POSITION_STEP } from '@/config/constants';
import { cleanupExpiredRows } from '@/controllers/cleanup';
import { prepareNotePromotion, promoteNoteToSecret } from '@/controllers/promotions';
import type { Db } from '@/db/client';
import { encryptionStates, notes, noteVersions, secretNotes, secretNoteVersions, users } from '@/db/schema';
import { ENCRYPTION_GENERATION_HEADER } from '@/lib/encryptionGeneration';
import { notesRouter } from '@/server/routers/notes';
import { secretsRouter } from '@/server/routers/secrets';
import { syncRouter } from '@/server/routers/sync';
import { tagsRouter } from '@/server/routers/tags';
import { advance, useManualClock } from '@/test/clock';
import { resetTestDb, setupTestDb, teardownTestDb } from '@/test/db';
import { randomFrom } from '@/test/random';
import { showNote } from '../applyPending';
import { createSync, type AddInput, type SyncEngine } from '../engine';
import { openSyncDatabase } from '../database';
import { openOutbox, type Outbox } from '../outbox';
import type { ClientTag } from '@/lib/tiers';
import { createPuller, type Puller } from '../pull';
import { openReplica, type Replica } from '../replica';
import { sendOp, sendTagOp } from '../transport';
import { layTagsOver } from '../tagQueue';
import type { Change, NoteText, PendingOp, Row, TagChange, TextSource } from '../types';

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
 *
 * With Secrets, the account's keys are also replaced from time to time. Nothing
 * encrypted with earlier ones may reach the server any more.
 */

jest.setTimeout(60_000);

const OWNER = 'owner';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** The generation of the account's keys, as the server has it. */
let generation = 0;
const ctx = (claimed = 0) => ({
  req: new Request('http://localhost/api/trpc', { headers: { [ENCRYPTION_GENERATION_HEADER]: String(claimed) } }),
});
type Tier = 'notes' | 'secrets';
const callerFor = (tier: Tier, claimed: number) =>
  (tier === 'notes' ? notesRouter : secretsRouter).createCaller(ctx(claimed) as never) as ReturnType<
    typeof notesRouter.createCaller
  >;
const tagApi = () => tagsRouter.createCaller(ctx(generation) as never);

let db: Db;
beforeAll(async () => {
  db = await setupTestDb();
});
afterAll(teardownTestDb);
beforeEach(async () => {
  await resetTestDb(db);
  await db.insert(users).values({ id: OWNER, displayName: 'Owner' });
  await db.insert(encryptionStates).values({ userId: OWNER });
  generation = 0;
  useManualClock();
});
afterEach(() => {
  jest.useRealTimers();
});

const overTheWire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

type Procedures = Record<string, (input: unknown) => Promise<unknown>>;
const mutations = (names: string[], callerNow: () => unknown) =>
  Object.fromEntries(
    names.map((name) => [
      name,
      {
        mutate: async (input: unknown) => {
          const sent = overTheWire(input);
          const caller = callerNow() as Procedures;
          await null;
          try {
            return overTheWire(await caller[name](sent));
          } catch (error) {
            const { message, code } = error as { message: string; code?: string };
            throw Object.assign(new Error(message), { data: { code: code ?? 'INTERNAL_SERVER_ERROR' } });
          }
        },
      },
    ]),
  );

/** The routers behind an interface like the browser's client. `claimed` is what the device takes for the generation. */
const apiFor = (tier: Tier, claimed: () => number) =>
  ({
    [tier]: {
      ...mutations(
        Object.keys(notesRouter._def.record).filter((name) => name !== 'versions'),
        () => callerFor(tier, claimed()),
      ),
      versions: mutations(['delete'], () => callerFor(tier, claimed()).versions),
    },
    tags: mutations(['create', 'update', 'delete'], () => tagsRouter.createCaller(ctx(claimed()) as never)),
  }) as unknown as Parameters<typeof sendOp>[0] & Parameters<typeof sendTagOp>[0];

/** Stands in for encryption: what matters is which keys a text was made with. */
const seal = (text: string, madeWith: number) => ({
  alg: 'A256GCM' as const,
  iv: 'AAAAAAAAAAAAAAAA',
  ciphertext: btoa(`${madeWith}|${text}`),
});
const unseal = (ciphertext: string) => atob(ciphertext).split('|') as [madeWith: string, text: string];

const bodyFor = (tier: Tier, text: string, madeWith: number): NoteText =>
  tier === 'notes' ? { content: text } : { encryptedBody: seal(text, madeWith) };
const textIn = ({ content, encryptedBody }: Pick<NoteText, 'content' | 'encryptedBody'>): string =>
  encryptedBody ? unseal(encryptedBody.ciphertext)[1] : (content ?? '');
const textOfOp = (op: PendingOp) =>
  op.kind === 'content' ? textIn(op.text) : op.kind === 'create' ? textIn(op.note) : '';

type Editor = { noteId: string; note: Row; text: string; from: TextSource };

class Crash extends Error {}

function makeDevice(tier: Tier, name: string, clockError: number, random: () => number, network: { bad: boolean }) {
  const pick = <T>(items: T[]): T | undefined => items[Math.floor(random() * items.length)];
  let outbox: Outbox;
  let replica: Replica;
  let pull: Puller;
  let engine: SyncEngine;
  let crashIn = Infinity;
  /** The generation this device is at. */
  let known = 0;
  const api = apiFor(tier, () => known);
  /** What this device's copy holds: what the server said, without anything pending. */
  let rows = new Map<string, Row>();
  let tags: ClientTag[] = [];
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

  const readCopy = async () => {
    rows = new Map((await replica.rows(OWNER, tier)).map((note) => [note._id, note]));
    tags = await replica.tags(OWNER);
  };

  const start = async () => {
    const database = openSyncDatabase(`convergence-${tier}-${name}`);
    const opened = openOutbox(database);
    /** The app can disappear between any two accesses to the disk. */
    const mayCrash =
      <A extends unknown[], R>(work: (...args: A) => Promise<R>) =>
      async (...args: A): Promise<R> => {
        if (crashIn <= 0) throw new Crash();
        crashIn--;
        return work(...args);
      };
    outbox = {
      ...opened,
      all: mayCrash(opened.all),
      update: mayCrash(opened.update) as Outbox['update'],
      updateTag: mayCrash(opened.updateTag),
      settleTag: mayCrash(opened.settleTag),
    };
    const copy = openReplica(database);
    replica = { ...copy, apply: mayCrash(copy.apply) };
    pull = createPuller({
      userId: OWNER,
      replica,
      fetchPage: async (request) => {
        if (network.bad && random() < 0.2) throw new Error('request lost');
        return overTheWire(await syncRouter.createCaller(ctx(known) as never).pull(request)) as never;
      },
    });
    const overBadNetwork = async <T>(request: () => Promise<T>): Promise<T> => {
      const luck = network.bad ? random() : 1;
      if (luck < 0.15) throw new Error('request lost');
      if (luck < 0.2) throw Object.assign(new Error('down'), { data: { code: 'INTERNAL_SERVER_ERROR' } });
      const answer = await byOwnClock(request);
      if (luck < 0.4) throw new Error('answer lost');
      return answer;
    };
    engine = createSync({
      userId: OWNER,
      outbox,
      generation: () => known,
      send: (queue, op) => overBadNetwork(() => sendOp(api, queue, op)),
      sendTag: (queue, op) => overBadNetwork(() => sendTagOp(api, queue, op)),
      onEvent: async (event) => {
        if (event.type === 'answered' || event.type === 'tagAnswered') await readCopy();
      },
    });
    await engine.reload();
    await readCopy();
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
        const queue = pending.get(noteId) ?? { userId: OWNER, tier, noteId, confirmed: null, ops: [] };
        const note = showNote(queue, rows.get(noteId));
        return note ? [note] : [];
      });
    },
    tags: () => layTagsOver(tags, engine.tagQueues()),
    async changeTag(id: string, change: TagChange) {
      const known = tags.find(({ _id }) => _id === id) ?? null;
      await byOwnClock(() => engine.addTag(id, change, known)).catch(ignoreCrash);
    },
    /** What waits for the user, and what waits for that. */
    blocked: () => stuck().flatMap(({ ops }) => ops),
    blockedOf: (noteId: string) =>
      engine
        .queues()
        .flatMap((queue) => (queue.noteId === noteId ? queue.ops.filter(({ state }) => state === 'blocked') : [])),
    unsent: () => [...engine.queues().filter((queue) => !stuck().includes(queue)), ...engine.tagQueues()],
    async restart() {
      engine.stop();
      crashIn = Infinity;
      editors = [];
      await start();
    },
    /** Learns of a key change, as every request would tell it, and follows the change feed. */
    async refresh() {
      if (known !== generation) await replica.clear(OWNER);
      known = generation;
      await pull().catch(ignoreCrash);
      await readCopy();
    },
    push: () => engine.push().catch(ignoreCrash),
    crashSoon() {
      crashIn = Math.floor(random() * 6);
    },
    bodyFor: (text: string) => bodyFor(tier, text, known),
    /** Opens a text made with replaced keys, as the old passphrase allows. */
    async reopen() {
      for (const queue of engine.queues()) {
        const op = queue.ops.find(({ problem }) => problem?.reason === 'outdated');
        if (op) await engine.rewrite(queue, op.id, bodyFor(tier, textOfOp(op), known)).catch(ignoreCrash);
      }
    },
    /** False if the app went away before the change was safe. */
    async add(input: Omit<AddInput, 'tier'>): Promise<boolean> {
      try {
        await byOwnClock(() => engine.add({ tier, generation: known, ...input }));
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
        text: textIn(note),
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

const SEEDS = [1, 2, 3, 4, 27, 1012];

const CASES = SEEDS.flatMap((seed) => (['notes', 'secrets'] as const).map((tier) => [tier, seed] as const));

it.each(CASES)('nothing is lost and everyone agrees in the end (%s, seed %i)', async (tier, seed) => {
  const [headTable, versionTable] = (tier === 'notes' ? [notes, noteVersions] : [secretNotes, secretNoteVersions]) as [
    typeof notes,
    typeof noteVersions,
  ];
  const random = randomFrom(seed);
  const pick = <T>(items: T[]): T | undefined => items[Math.floor(random() * items.length)];
  const network = { bad: true };
  const devices = [
    makeDevice(tier, `${seed}-exact`, 0, random, network),
    makeDevice(tier, `${seed}-slow`, -3 * HOUR, random, network),
    makeDevice(tier, `${seed}-fast`, 2 * HOUR, random, network),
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

  const readable = ({ encryptedBody }: NoteText) => {
    if (encryptedBody) expect(unseal(encryptedBody.ciphertext)[0]).toBe(String(generation));
  };
  const observe = async () => {
    for (const row of await db.select().from(headTable)) {
      const { id, deletedAt, expiresAt } = row;
      readable(row);
      arrived.add(textIn(row));
      if (deletedAt) wasDeleted.add(id);
      if (expiresAt && expiresAt <= new Date()) destroyed.add(id);
    }
    for (const row of await db.select().from(versionTable)) {
      readable(row);
      arrived.add(textIn(row));
    }
  };

  const save = async (device: Device, editor: Editor) => {
    const text = `text ${++texts}`;
    const id = uuidv7();
    const change: Change = {
      kind: 'content',
      text: { ...(random() < 0.7 && { title: text }), ...device.bodyFor(text) },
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
  const change = (make: (note: Row, device: Device) => Change) =>
    onShown(async (device, note) => {
      const made = make(note, device);
      log.push(`${device.name}: ${JSON.stringify(made)} on ${note._id.slice(-4)}`);
      return device.add({ noteId: note._id, change: made, note });
    });
  const someVersionOf = async ({ _id }: Row) =>
    pick(await db.select().from(versionTable).where(eq(versionTable.noteId, _id)));
  const ownNow = () => Date.now();
  const someTagsOf = (device: Device) =>
    device
      .tags()
      .map(({ _id }) => _id)
      .filter(() => random() < 0.5);

  const steps: Record<string, (device: Device) => Promise<unknown>> = {
    create: async (device) => {
      const text = `text ${++texts}`;
      const noteId = uuidv7();
      const top = Math.max(0, ...device.shows().map(({ position }) => position));
      const look = { color: null, pattern: null, tags: someTagsOf(device), position: top + POSITION_STEP };
      const note = { title: text, ...device.bodyFor(text), ...look };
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
      // A change that waits for the user is marked on the card, and goes with the note.
      const waiting = device.blockedOf(note._id).map(textOfOp);
      const from = { contentRev: note.contentRev, textOp: note.textOp };
      log.push(`${device.name}: delete ${note._id.slice(-4)} showing ${textIn(note)}`);
      if (!(await device.add({ noteId: note._id, change: { kind: 'delete' }, note, from }))) return;
      for (const text of [textIn(note), ...waiting]) seenAndReplaced.add(text);
      wasDeleted.add(note._id);
      if (random() < 0.4) {
        if (random() < 0.5) await device.push();
        log.push(`${device.name}: undo`);
        await device.add({ noteId: note._id, change: { kind: 'restore' }, note });
      }
    }),
    // In a tab that has been open for a while: other tabs may have saved since.
    removeInEditor: async (device) => {
      const editor = device.someEditor();
      if (!editor) return;
      const { noteId, note, from, text } = editor;
      const waiting = device.blockedOf(noteId).filter(({ problem }) => problem?.reason === 'outdated');
      log.push(`${device.name}: delete ${noteId.slice(-4)} in an editor showing ${text}`);
      if (!(await device.add({ noteId, change: { kind: 'delete' }, note, from }))) return;
      for (const seen of [text, ...waiting.map(textOfOp)]) seenAndReplaced.add(seen);
      wasDeleted.add(noteId);
    },
    // Any version will do: the device may have had the history since before.
    goBack: onShown(async (device, note) => {
      const version = await someVersionOf(note);
      if (!version) return;
      const text = textIn(version);
      log.push(`${device.name}: back from ${textIn(note)} to ${text} in ${note._id.slice(-4)}`);
      const from = { contentRev: note.contentRev, textOp: note.textOp };
      const change: Change = { kind: 'content', text: device.bodyFor(text), keepReplaced: true };
      await device.add({ noteId: note._id, change, note, from });
    }),
    dropVersion: onShown(async (device, note) => {
      const version = await someVersionOf(note);
      if (!version || random() < 0.5) return;
      log.push(`${device.name}: forget ${textIn(version)} of ${note._id.slice(-4)}`);
      seenAndReplaced.add(textIn(version));
      await device.add({ noteId: note._id, change: { kind: 'dropVersion', versionId: version.id }, note });
    }),
    color: change(() => ({ kind: 'color', color: pick(['red', 'blue', null])! })),
    archive: change((note) => ({ kind: 'archived', archived: !note.archived })),
    snooze: change(() => ({ kind: 'snooze', until: new Date(ownNow() + random() * HOUR).toISOString() })),
    wake: change((note) => ({ kind: 'snooze', until: null, position: note.position })),
    move: change(() => ({ kind: 'position', position: Math.round(random() * 1e6) })),
    pin: change((note) => ({ kind: 'meta', meta: { pinned: !note.pinned } })),
    tag: change((_note, device) => ({ kind: 'tags', tags: someTagsOf(device) })),
    // From few names, so that devices often make the same one.
    createTag: async (device) => {
      const name = `tag ${Math.floor(random() * 6)}`;
      if (device.tags().some((tag) => tag.name === name)) return;
      const id = uuidv7();
      log.push(`${device.name}: tag ${name} as ${id.slice(-4)}`);
      await device.changeTag(id, { kind: 'create', name, color: 'red' });
      if (random() < 0.7) await steps.tag(device);
    },
    changeTag: async (device) => {
      const tag = pick(device.tags());
      if (!tag) return;
      const name = `tag ${Math.floor(random() * 6)}`;
      const isFree = !device.tags().some((other) => other.name === name);
      const patch = isFree && random() < 0.5 ? { name } : { color: pick(['red', 'blue', 'green'] as const) };
      log.push(`${device.name}: ${JSON.stringify(patch)} on tag ${tag._id.slice(-4)}`);
      await device.changeTag(tag._id, { kind: 'update', patch });
    },
    deleteTag: async (device) => {
      const tag = pick(device.tags());
      if (!tag || random() < 0.5) return;
      log.push(`${device.name}: delete tag ${tag._id.slice(-4)}`);
      await device.changeTag(tag._id, { kind: 'delete' });
    },
    destroy: async (device) => {
      if (random() < 0.3) {
        await change(() => ({
          kind: 'meta',
          meta: { expiresAt: new Date(ownNow() + random() * HOUR).toISOString(), burnAfterReading: false },
        }))(device);
      }
    },
    promote: async () => {
      if (random() < 0.7 || tier !== 'notes') return;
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
    // What the wizard does to the server's copy: everything is encrypted anew, all at once.
    changeKeys: async () => {
      if (random() < 0.5 || tier === 'notes') return;
      generation += 1;
      log.push(`keys replaced: ${generation}`);
      await db.transaction(async (tx) => {
        await tx.update(encryptionStates).set({ generation });
        for (const table of [secretNotes, secretNoteVersions]) {
          for (const row of await tx.select().from(table)) {
            const encryptedBody = row.encryptedBody && seal(textIn(row), generation);
            await tx.update(table).set({ encryptedBody }).where(eq(table.id, row.id));
          }
        }
      });
    },
    reopen: async (device) => device.reopen(),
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

  const often = ['create', 'edit', 'edit', 'edit', 'editAgain', 'editAgain', 'push', 'push', 'refresh', 'refresh'];
  const names = [...Object.keys(steps), ...often];
  for (let step = 0; step < 150; step++) {
    await steps[pick(names)!](pick(devices)!);
    await observe();
    advance(random() * 4 * MINUTE);
  }

  // The connection is good again. Sending may give another device something new to say.
  network.bad = false;
  for (const device of devices) {
    await device.restart();
    await device.refresh();
  }
  for (let round = 0; round < 3; round++) for (const device of devices) await device.push();
  await observe();
  expect(devices.flatMap((device) => device.unsent())).toEqual([]);

  // Agreement.
  const onlyShown = ({ _id, name, color }: ClientTag) => ({ _id, name, color });
  const byId = (a: ClientTag, b: ClientTag) => (a._id < b._id ? -1 : 1);
  const tags = overTheWire((await tagApi().list()).tags) as unknown as ClientTag[];
  const existing = new Set(tags.map(({ _id }) => _id));
  // A note may still have the id of a tag that is gone. Nothing shows for it.
  const withTags = (note: Row): Row => ({ ...note, tags: note.tags.filter((id) => existing.has(id)) });
  const shown: Row[][] = [];
  for (const device of devices) {
    await device.refresh();
    shown.push(device.shows().map(withTags));
    expect(device.tags().sort(byId).map(onlyShown)).toEqual(tags.sort(byId).map(onlyShown));
  }
  // A device that has something to ask the user shows that note in its own way.
  const inQuestion = new Set(shown.flatMap((rows) => rows.filter(({ pending }) => pending).map(({ _id }) => _id)));
  const [first, ...others] = shown.map((rows) => rows.filter(({ _id }) => !inQuestion.has(_id)));
  for (const other of others) expect(other).toEqual(first);
  const server = callerFor(tier, generation);
  const listed = overTheWire([
    ...(await server.list({ archived: false, limit: 500 })),
    ...(await server.list({ archived: true, limit: 500 })),
  ]) as unknown as Row[];
  const onServer = listed.filter(({ _id }) => !inQuestion.has(_id)).sort((a, b) => (a._id < b._id ? -1 : 1));
  expect(first).toEqual(onServer);

  // Nothing lost.
  const heads = await db.select().from(headTable);
  const versions = await db.select().from(versionTable);
  const kept = new Set([
    ...versions.map(textIn),
    ...heads.filter(({ deletedAt }) => !deletedAt).map(textIn),
    ...devices.flatMap((device) => device.blocked().map(textOfOp)),
  ]);
  const lost = [...saved].filter(
    ([text, noteId]) =>
      !kept.has(text) &&
      !seenAndReplaced.has(text) &&
      !destroyed.has(noteId) &&
      // Pushed out of a full history by later ones.
      !(arrived.has(text) && versions.filter((version) => version.noteId === noteId).length >= MAX_VERSIONS) &&
      // In the history of a note that somebody deleted knowingly, later on.
      !(arrived.has(text) && wasDeleted.has(noteId) && !heads.some((row) => row.id === noteId && textIn(row) === text)),
  );
  expect({ lost, log: lost.length > 0 ? log : [] }).toEqual({ lost: [], log: [] });
});
