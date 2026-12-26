import 'fake-indexeddb/auto';

import { eq } from 'drizzle-orm';

import { pullChanges, purgeSyncHistory } from '@/controllers/sync';
import { createTag, deleteTag, updateTag } from '@/controllers/tags';
import type { Db } from '@/db/client';
import { encryptionStates, notes, users } from '@/db/schema';
import { noteTier, secretTier } from '@/db/tiers';
import { advance, useManualClock } from '@/test/clock';
import { resetTestDb, setupTestDb, teardownTestDb } from '@/test/db';
import { randomFrom } from '@/test/random';
import type { ClientTag } from '@/lib/tiers';
import { openSyncDatabase } from '../database';
import { openOutbox } from '../outbox';
import { createPuller, type PullDeps } from '../pull';
import { openReplica, type FeedPage } from '../replica';
import type { Answer, Row } from '../types';

/** This device's copy, filled from the real change feed. */

const OWNER = 'owner';
const DAY = 24 * 60 * 60 * 1000;

let db: Db;
let names = 0;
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

const overTheWire = <T>(value: unknown) => JSON.parse(JSON.stringify(value)) as T;
const create = (title: string) =>
  noteTier.create(OWNER, { title, content: `<p>${title}</p>`, color: null, pattern: null });

function makeDevice(options: Partial<PullDeps> = {}, name = `replica-${++names}`) {
  const database = openSyncDatabase(name);
  const replica = openReplica(database);
  const fetchPage: PullDeps['fetchPage'] = async ({ cursor }) =>
    overTheWire<FeedPage>(await pullChanges(OWNER, cursor, { rows: 3, bytes: 1e6 }));
  const pull = createPuller({ userId: OWNER, replica, fetchPage, ...options });
  const titles = async () => (await replica.rows(OWNER, 'notes')).map(({ title }) => title).sort();
  return { name, replica, outbox: openOutbox(database), pull, fetchPage, titles };
}

it.each([1, 2, 3, 4, 5, 6])(
  'ends up with what the server has, however often it is interrupted (seed %i)',
  async (seed) => {
    const random = randomFrom(seed);
    const pick = <T>(items: T[]): T | undefined => items[Math.floor(random() * items.length)];
    const name = `interrupted-${seed}`;
    let bad = true;
    // A new object each time: as after closing the app.
    const pull = async () => {
      const device = makeDevice(
        {
          fetchPage: async ({ cursor }) => {
            if (bad && random() < 0.3) throw new Error('lost');
            const page = await pullChanges(OWNER, cursor, { rows: 3, bytes: 1e6 });
            if (bad && random() < 0.2) await create('in between');
            if (bad && random() < 0.2) throw new Error('lost');
            return overTheWire<FeedPage>(page);
          },
        },
        name,
      );
      await device.pull().catch(() => undefined);
      return device;
    };
    const anyNote = async () => pick(await db.select().from(notes));
    const steps = [
      () => create(`note ${Math.floor(random() * 1e6)}`),
      async () => {
        const note = await anyNote();
        if (note) await noteTier.softDelete(OWNER, note.id);
      },
      async () => {
        const note = await anyNote();
        if (note) await noteTier.edit(OWNER, note.id, { title: 'changed', content: '' });
      },
      () => secretTier.create(OWNER, { title: 'secret', encryptedBody: null, color: null, pattern: null }),
      () => createTag(OWNER, `tag ${Math.floor(random() * 5)}`),
      async () => {
        const { changes } = await pullChanges(OWNER, null);
        const tag = pick(changes.filter(({ kind }) => kind === 'tag'));
        if (tag) await deleteTag(OWNER, tag.id);
      },
      // Whoever has not heard of the latest deletions by now has to start over.
      async () => {
        if (random() < 0.4) await purgeSyncHistory(new Date(Date.now() + DAY));
      },
      pull,
      pull,
    ];
    for (let step = 0; step < 60; step++) {
      await pick(steps)!();
      advance(1000);
    }
    bad = false;
    const { replica } = await pull();

    const byId = (rows: Row[]) => [...rows].sort((a, b) => (a._id < b._id ? -1 : 1));
    for (const [tier, repo] of [
      ['notes', noteTier],
      ['secrets', secretTier],
    ] as const) {
      const listed = overTheWire<Row[]>(await repo.list(OWNER, { limit: 1000 }));
      expect(byId(await replica.rows(OWNER, tier))).toEqual(byId(listed));
    }
    const { changes } = overTheWire<FeedPage>(await pullChanges(OWNER, null, { rows: 1000, bytes: 1e9 }));
    const names = changes.flatMap((change) => ('tag' in change ? [change.tag.name] : []));
    expect((await replica.tags(OWNER)).map((tag) => tag.name).sort()).toEqual(names.sort());
    expect(await replica.state(OWNER)).toMatchObject({ complete: true });
  },
);

describe('what an answer says', () => {
  const change = { userId: OWNER, tier: 'notes' as const };
  const answer = (note: unknown): Answer => ({
    outcome: 'applied',
    reason: null,
    versionId: null,
    note: overTheWire<Row>(note),
  });

  it('is in the copy at once, and an older page does not undo it', async () => {
    const { _id: noteId } = await create('before');
    let onPage: (() => Promise<unknown>) | undefined;
    const device = makeDevice({
      fetchPage: async ({ cursor }) => {
        const page = overTheWire<FeedPage>(await pullChanges(OWNER, cursor));
        await onPage?.();
        return page;
      },
    });
    await device.pull();

    const noted = await noteTier.edit(OWNER, noteId, { title: 'after', content: '' });
    await device.outbox.update({ ...change, noteId }, (queue) => queue, answer(noted?.note));
    expect(await device.titles()).toEqual(['after']);

    // Deleted while a page is on its way that still has it.
    onPage = async () => {
      onPage = undefined;
      const deleted = await noteTier.softDelete(OWNER, noteId);
      await device.outbox.update({ ...change, noteId }, (queue) => queue, answer(deleted ?? null));
    };
    await device.pull();
    expect(await device.titles()).toEqual([]);
  });

  describe('and comes after a page with something later', () => {
    /** The copy as it is after the late answer, and after looking at the feed once more. */
    const afterLate = async (device: ReturnType<typeof makeDevice>, noteId: string, late: Answer) => {
      await device.outbox.update({ ...change, noteId }, (queue) => queue, late);
      const titles = await device.titles();
      await device.pull();
      expect(await device.titles()).toEqual(titles);
      return titles;
    };

    it('does not bring back a note deleted since', async () => {
      const { _id: noteId } = await create('before');
      const device = makeDevice();
      await device.pull();
      const late = answer((await noteTier.edit(OWNER, noteId, { title: 'edited', content: '' }))?.note);
      await noteTier.softDelete(OWNER, noteId);
      await device.pull();
      expect(await afterLate(device, noteId, late)).toEqual([]);
    });

    it('does not remove a note restored since', async () => {
      const { _id: noteId } = await create('note');
      const device = makeDevice();
      await device.pull();
      const late = answer(await noteTier.softDelete(OWNER, noteId));
      const { changeSeq } = (await db.select().from(encryptionStates))[0];
      await noteTier.restore(OWNER, noteId);
      await device.pull();
      expect(await afterLate(device, noteId, late)).toEqual(['note']);
      // The same from a note that was not there at all, and from an answer that does not know when.
      const gone: Answer = { outcome: 'gone', reason: 'deleted', versionId: null, note: null };
      expect(await afterLate(device, noteId, { ...gone, rev: changeSeq })).toEqual(['note']);
      expect(await afterLate(device, noteId, gone)).toEqual(['note']);
    });

    it('does not bring back or change a tag', async () => {
      const kept = await createTag(OWNER, 'kept');
      const removed = await createTag(OWNER, 'removed');
      const device = makeDevice();
      await device.pull();
      const late = overTheWire<ClientTag[]>([
        await updateTag(OWNER, kept._id, { color: 'red' }),
        await updateTag(OWNER, removed._id, { color: 'red' }),
      ]);
      await updateTag(OWNER, kept._id, { color: 'blue' });
      await deleteTag(OWNER, removed._id);
      await device.pull();
      for (const tag of late) await device.outbox.settleTag(OWNER, tag._id, 'op', tag);
      expect(await device.replica.tags(OWNER)).toMatchObject([{ name: 'kept', color: 'blue' }]);
    });

    it.each(Array.from({ length: 12 }, (_, index) => index + 1))(
      'however many are late, and in whatever order (seed %i)',
      async (seed) => {
        const random = randomFrom(seed);
        const pick = <T>(items: T[]): T | undefined => items[Math.floor(random() * items.length)];
        const device = makeDevice();
        const late: { noteId: string; answer: Answer }[] = [];
        for (let i = 0; i < 4; i++) await create(`note ${i}`);
        await device.pull();
        for (let step = 0; step < 60; step++) {
          const note = pick(await db.select().from(notes))!;
          const roll = random();
          if (roll < 0.2) await device.pull();
          else if (roll < 0.5) {
            const [given] = late.splice(Math.floor(random() * late.length), 1);
            if (given) await device.outbox.update({ ...change, noteId: given.noteId }, (queue) => queue, given.answer);
          } else {
            const work = pick([
              () => noteTier.setColor(OWNER, note.id, 'red'),
              () => noteTier.softDelete(OWNER, note.id),
              () => noteTier.restore(OWNER, note.id),
              async () => (await noteTier.edit(OWNER, note.id, { title: `edit ${step}`, content: '' }))?.note,
            ])!;
            const changed = await work();
            if (changed) late.push({ noteId: note.id, answer: answer(changed) });
          }
          advance(1000);
        }
        await device.pull();
        for (const { noteId, answer } of late)
          await device.outbox.update({ ...change, noteId }, (queue) => queue, answer);
        await device.pull();
        const listed = overTheWire<Row[]>(await noteTier.list(OWNER, { limit: 100 }));
        const byId = (rows: Row[]) => [...rows].sort((a, b) => (a._id < b._id ? -1 : 1));
        expect(byId(await device.replica.rows(OWNER, 'notes'))).toEqual(byId(listed));
      },
    );
  });

  it('does not bring back a copy that was deleted', async () => {
    const note = await create('mine');
    const device = makeDevice();
    await device.pull();
    await device.replica.clear();
    await device.outbox.update({ ...change, noteId: note._id }, (queue) => queue, answer(note));
    expect(await device.titles()).toEqual([]);
    expect(await device.replica.state(OWNER)).toBeUndefined();
  });
});

it('asks for the account it stores the pages under, and stores nothing if that is not the one signed in', async () => {
  await create('of the other account');
  // The session has changed in another tab, which this one has not heard of.
  const device = makeDevice({
    userId: 'stale',
    fetchPage: async ({ cursor, account }) => {
      expect(cursor).toBeNull();
      if (account !== OWNER) throw new Error('ACCOUNT_MISMATCH');
      return device.fetchPage({ cursor, account });
    },
  });
  await expect(device.pull()).rejects.toThrow('ACCOUNT_MISMATCH');
  expect(await device.replica.rows('stale', 'notes')).toEqual([]);
  expect(await device.replica.state('stale')).toMatchObject({ cursor: null, complete: false });
});

it('signing out while a page is on its way leaves nothing behind', async () => {
  await create('mine');
  let signedIn = true;
  const device = makeDevice({
    isActive: () => signedIn,
    fetchPage: async (request) => {
      const page = await device.fetchPage(request);
      signedIn = false;
      await device.replica.clear();
      return page;
    },
  });
  await device.pull();
  await device.pull();
  expect(await device.replica.state(OWNER)).toBeUndefined();
  expect(await device.titles()).toEqual([]);
});

it('deletes what destroys itself, by its own clock and without a connection', async () => {
  const note = await create('short-lived');
  await db
    .update(notes)
    .set({ expiresAt: new Date(Date.now() + DAY) })
    .where(eq(notes.id, note._id));
  await create('stays');
  let online = true;
  const device = makeDevice({ isOnline: () => online });
  await device.pull();
  expect(await device.titles()).toEqual(['short-lived', 'stays']);
  online = false;
  advance(2 * DAY);
  await device.pull();
  expect(await device.titles()).toEqual(['stays']);
});

it('keeps only recent notes if asked to, and fetches the rest again when that ends', async () => {
  const old = await create('old');
  const pinned = await create('old but pinned');
  await db.update(notes).set({ pinned: true }).where(eq(notes.id, pinned._id));
  advance(100 * DAY);
  await create('new');
  let recentDays: number | undefined;
  const device = makeDevice({ recentDays: () => recentDays });
  await device.pull();
  expect(await device.titles()).toEqual(['new', 'old', 'old but pinned']);

  recentDays = 90;
  await device.pull();
  expect(await device.titles()).toEqual(['new', 'old but pinned']);

  // Used again, so it is recent.
  await noteTier.edit(OWNER, old._id, { title: 'old, edited', content: '' });
  await device.pull();
  expect(await device.titles()).toEqual(['new', 'old but pinned', 'old, edited']);

  advance(100 * DAY);
  await device.pull();
  expect(await device.titles()).toEqual(['old but pinned']);

  recentDays = undefined;
  await device.pull();
  expect(await device.titles()).toEqual(['new', 'old but pinned', 'old, edited']);
  expect(await device.replica.state(OWNER)).toMatchObject({ complete: true });
});

it('keeps accounts apart', async () => {
  await create('mine');
  const device = makeDevice();
  await device.pull();
  expect(await device.replica.rows('someone else', 'notes')).toEqual([]);
  await device.replica.clear('someone else');
  expect(await device.titles()).toEqual(['mine']);
  expect(await db.select().from(encryptionStates)).toHaveLength(1);
});
