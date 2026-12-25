import { cleanupExpiredRows } from '@/controllers/cleanup';
import { eraseSecrets } from '@/controllers/erase';
import { prepareNotePromotion, promoteNoteToSecret } from '@/controllers/promotions';
import type { Db } from '@/db/client';
import { users } from '@/db/schema';
import { TIER_TABLES } from '@/db/tierTables';
import { advance, useManualClock } from '@/test/clock';
import { resetTestDb, setupTestDb, teardownTestDb } from '@/test/db';
import { makeDevice } from '@/test/device';
import { randomFrom } from '@/test/random';
import { v7 as uuidv7 } from 'uuid';
import { notesRouter } from '../notes';
import { secretsRouter } from '../secrets';
import { tagsRouter } from '../tags';

jest.mock('@/server/auth/routeAuth', () => ({
  ...jest.requireActual('@/server/auth/routeAuth'),
  authenticateRequest: async () => ({ userId: 'owner', sid: 'sid', provider: 'siwe' }),
}));

/**
 * Random changes of every kind, while devices follow the feed at their own pace
 * and stop in the middle of downloads. Whenever one has caught up it must show
 * exactly what a device that has just downloaded everything shows. A write that
 * forgets its change number, or a removal without a trace, ends up here.
 */

const OWNER = 'owner';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const ctx = () => ({ req: new Request('http://localhost/api/trpc') }) as never;
const noteApi = notesRouter.createCaller(ctx);
const secretApi = secretsRouter.createCaller(ctx);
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

function makeSteps(random: () => number, pick: <T>(items: T[]) => T | undefined) {
  let texts = 0;
  const text = () => `text ${++texts}`;
  const cipher = () => ({ alg: 'A256GCM' as const, iv: 'AAAAAAAAAAAAAAAA', ciphertext: btoa(text()) });
  const anyHead = async (tier: 'note' | 'secret') => {
    const { heads } = TIER_TABLES[tier];
    return pick(await db.select().from(heads).orderBy(heads.id));
  };
  const someTags = async () => (await tagApi.list()).tags.map((tag) => tag._id).filter(() => random() < 0.5);
  const anyTag = async () => pick((await tagApi.list()).tags);

  const steps: Record<string, () => Promise<unknown>> = {
    createNote: async () => noteApi.create({ title: text(), content: text(), tags: await someTags() }),
    createSecret: async () => secretApi.create({ title: text(), encryptedBody: cipher(), tags: await someTags() }),
    createTag: () => tagApi.create({ name: `tag ${Math.floor(random() * 5)}` }),
    renameTag: async () => {
      const tag = await anyTag();
      if (tag) await tagApi.update({ id: tag._id, name: text() });
    },
    deleteTag: async () => {
      const tag = await anyTag();
      if (tag) await tagApi.delete({ id: tag._id });
    },
    promote: async () => {
      const head = await anyHead('note');
      if (!head || head.deletedAt || (head.expiresAt && head.expiresAt <= new Date())) return;
      const { note, versions } = await prepareNotePromotion(OWNER, head.id);
      await promoteNoteToSecret(OWNER, {
        id: head.id,
        expectedUpdatedAt: note.updatedAt.toISOString(),
        encryptedBody: cipher(),
        versions: versions.map((version) => ({ id: version._id, encryptedBody: cipher() })),
        fileReplacements: [],
      });
    },
    dailyJob: async () => {
      advance(DAY);
      await cleanupExpiredRows();
    },
    aSeasonPasses: async () => {
      advance(91 * DAY);
      await cleanupExpiredRows();
    },
    eraseSecrets: async () => {
      if (random() < 0.3) await eraseSecrets(OWNER);
    },
  };

  for (const [tier, api, body] of [
    ['note', noteApi, () => ({ content: text() })],
    ['secret', secretApi, () => ({ encryptedBody: cipher() })],
  ] as const) {
    // Each both as sent by today's app and as by a device that had it waiting.
    const act = (
      name: string,
      work: (id: string, op: { id: string; editedAt: Date; baseContentRev: number } | undefined) => Promise<unknown>,
    ) => {
      steps[`${name} ${tier}`] = async () => {
        const head = await anyHead(tier);
        if (!head) return;
        const waited = {
          id: uuidv7(),
          editedAt: new Date(Date.now() - random() * 3 * MINUTE),
          baseContentRev: random() < 0.5 ? head.contentRev : head.contentRev - 1,
        };
        waited.baseContentRev = Math.max(0, waited.baseContentRev);
        const expired = head.expiresAt && head.expiresAt <= new Date();
        if (random() < 0.5) return work(head.id, waited);
        // Without an op, a note that expired over an hour ago is a 404.
        if (!expired) await work(head.id, undefined);
      };
    };
    act('edit', (id, op) => (api as typeof noteApi).update({ id, title: text(), ...body(), op }));
    act('delete', (id, op) => api.delete({ id, op }));
    act('restore', (id, op) => api.restore({ id, op }));
    act('archive', (id, op) => api.setArchived({ id, archived: random() < 0.5, op }));
    act('snooze', (id, op) => api.setSnooze({ id, until: new Date(Date.now() + random() * DAY), op }));
    act('wake', (id, op) => api.setSnooze({ id, until: null, op }));
    act('color', (id, op) => api.setColor({ id, color: pick(['red', 'blue', null] as const)!, op }));
    act('position', (id, op) => api.setPosition({ id, position: random(), op }));
    act('tag', async (id, op) => api.setTags({ id, tags: await someTags(), op }));
    act('pin', (id, op) => api.setMeta({ id, pinned: random() < 0.5, op }));
    act('setTimer', (id, op) => api.setMeta({ id, expiresAt: new Date(Date.now() + random() * DAY), op }));
    act('cancelTimer', (id, op) => api.setMeta({ id, expiresAt: null, op }));
    act('restoreVersion', async (id, op) => {
      const { versions } = TIER_TABLES[tier];
      const all = await db.select().from(versions).orderBy(versions.seq);
      const version = pick(all.filter(({ noteId }) => noteId === id));
      if (version) await api.versions.restore({ id, versionId: version.id, op });
    });
  }
  return steps;
}

it.each([1, 2, 3, 4, 5, 6])('devices that follow the feed miss nothing (seed %i)', async (seed) => {
  const random = randomFrom(seed);
  const pick = <T>(items: T[]): T | undefined => items[Math.floor(random() * items.length)];
  const steps = makeSteps(random, pick);
  const rare = ['aSeasonPasses', 'eraseSecrets', 'dailyJob'];
  const often = Object.keys(steps).filter((name) => !rare.includes(name));
  const names = [...rare, ...often, ...often, 'createNote', 'createSecret', 'createNote', 'createSecret'];
  const devices = [makeDevice(OWNER), makeDevice(OWNER), makeDevice(OWNER)];

  const taken: string[] = [];
  for (let step = 0; step < 120; step++) {
    const name = pick(names)!;
    taken.push(name);
    await steps[name]();
    advance(random() * 5 * MINUTE);
    // Often only a page, so that changes fall into the middle of a download.
    const device = pick(devices)!;
    if (random() < 0.7) await device.pull({ rows: 2, bytes: 200 });
    if (random() < 0.2 || step === 119) {
      const complete = await makeDevice(OWNER).catchUp({ rows: 100, bytes: 1_000_000 });
      await device.catchUp({ rows: 2, bytes: 200 });
      expect({ shows: device.shows(), after: taken.slice(-10) }).toEqual({
        shows: complete.shows(),
        after: taken.slice(-10),
      });
    }
  }
});
