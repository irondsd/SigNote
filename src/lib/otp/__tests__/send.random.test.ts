import 'fake-indexeddb/auto';

import { eq } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import type { Db } from '@/db/client';
import { encryptionStates, otpRecords, users } from '@/db/schema';
import { ENCRYPTION_GENERATION_HEADER } from '@/lib/encryptionGeneration';
import type { OtpCachedRecord } from '@/lib/otpStore';
import { openSyncDatabase } from '@/lib/sync/database';
import { otpRouter } from '@/server/routers/otp';
import { resetTestDb, setupTestDb, teardownTestDb } from '@/test/db';
import { randomFrom } from '@/test/random';
import { addOtpChange, layOtpChanges, type OtpFields, type OtpInput } from '../changes';
import { openOtpOutbox } from '../outbox';
import { sendOtpChanges } from '../send';

jest.mock('@/server/auth/routeAuth', () => ({
  ...jest.requireActual('@/server/auth/routeAuth'),
  authenticateRequest: async () => ({ userId: 'owner', sid: 'sid', provider: 'siwe' }),
}));

/**
 * Several devices change the same credentials against the real router, while
 * requests and answers get lost and the app is closed at any point.
 *
 * In the end every device shows the same, and every seed that was saved is there,
 * unless someone who saw it replaced or deleted it.
 */

jest.setTimeout(60_000);

const OWNER = 'owner';
const KEYS = 'profile:0';

let db: Db;
beforeAll(async () => {
  db = await setupTestDb();
});
afterAll(teardownTestDb);
beforeEach(async () => {
  await resetTestDb(db);
  await db.insert(users).values({ id: OWNER, displayName: 'Owner' });
  await db.insert(encryptionStates).values({ userId: OWNER });
});

const server = () =>
  otpRouter.createCaller({
    req: new Request('http://localhost/api/trpc', { headers: { [ENCRYPTION_GENERATION_HEADER]: '0' } }),
  } as never);

const cached = (row: unknown) => ({ ...(JSON.parse(JSON.stringify(row)) as OtpCachedRecord), userId: OWNER });

/** Stands in for encryption: bound to its record, and with an IV of its own every time. */
const seal = (id: string, seed: string) => ({
  alg: 'A256GCM' as const,
  iv: uuidv7(),
  ciphertext: btoa(`${id}|${seed}`),
});
const unseal = (id: string, { ciphertext }: { ciphertext: string }) => {
  const [boundTo, seed] = atob(ciphertext).split('|');
  if (boundTo !== id) throw new Error('This payload belongs to another record');
  return seed;
};

class Crash extends Error {}

function makeDevice(name: string, random: () => number, network: { bad: boolean }) {
  const outbox = openOtpOutbox(openSyncDatabase(`${name}-${uuidv7()}`));
  let records: OtpCachedRecord[] = [];
  const crashes = () => {
    if (network.bad && random() < 0.04) throw new Crash();
  };

  const request = async <T>(run: () => Promise<T>): Promise<T> => {
    if (network.bad && random() < 0.15) throw new TypeError('Failed to fetch');
    let answer: T;
    try {
      answer = await run();
    } catch (error) {
      const { code, message, cause } = error as { code?: string; message: string; cause?: { current?: unknown } };
      if (network.bad && random() < 0.15) throw new TypeError('Failed to fetch');
      const conflict = cause && 'current' in cause ? { conflict: cause.current } : {};
      throw Object.assign(new Error(message), { data: { code, ...conflict } });
    }
    if (network.bad && random() < 0.15) throw new TypeError('Failed to fetch');
    return answer;
  };

  const keep = async (answered: OtpCachedRecord[]) => {
    crashes();
    const changed = new Map(answered.map((record) => [record.id, record]));
    records = [...records.filter(({ id }) => !changed.has(id)), ...answered];
  };

  const device = {
    outbox,
    shows: async () =>
      layOtpChanges(records, await outbox.all(OWNER), KEYS)
        .filter(({ payload, deletedAt }) => payload && !deletedAt)
        .sort((a, b) => (a.id < b.id ? -1 : 1)),
    async change(inputs: { id: string; input: OtpInput }[]) {
      await outbox.updateAll(
        OWNER,
        inputs.map(({ id, input }) => {
          const base = records.find((record) => record.id === id) ?? null;
          return [id, (now) => addOtpChange(now, input, { userId: OWNER, id, base, keys: KEYS })];
        }),
      );
    },
    async sync() {
      const { records: listed } = await request(() => server().list());
      records = listed.map(cached);
      await sendOtpChanges({
        userId: OWNER,
        keys: KEYS,
        records: new Map(records.map((record) => [record.id, record])),
        outbox: {
          all: outbox.all,
          async update(...args) {
            crashes();
            const after = await outbox.update(...args);
            crashes();
            return after;
          },
        },
        api: {
          create: async (id, fields) =>
            cached(
              await request(() =>
                server().create({ id, ...fields } as Parameters<ReturnType<typeof server>['create']>[0]),
              ),
            ),
          update: async (id, expectedRevision, { payload, payloadVersion: _made, ...style }: OtpFields) =>
            cached(
              await request(() => server().update({ id, expectedRevision, payload: payload ?? undefined, ...style })),
            ),
          remove: async (id, expectedRevision) =>
            cached(await request(() => server().remove({ id, expectedRevision }))),
          reorder: async (items) => (await request(() => server().reorder({ items }))).records.map(cached),
        },
        conflictOf: (error) => {
          const { data } = error as { data?: { conflict?: unknown } };
          return data && 'conflict' in data ? (data.conflict ? cached(data.conflict) : null) : undefined;
        },
        keep,
        reseal: async (payload, from, to) => seal(to, unseal(from, payload)),
      });
      records = (await request(() => server().list())).records.map(cached);
    },
  };
  return device;
}

async function run(seed: number): Promise<void> {
  const random = randomFrom(seed);
  const pick = <T>(items: T[]): T | undefined => items[Math.floor(random() * items.length)];
  const network = { bad: true };
  const devices = ['one', 'two', 'three'].map((name) => makeDevice(name, random, network));
  const saved = new Set<string>();
  /** Replaced or deleted by someone who had it on screen. */
  const given = new Set<string>();
  let seeds = 0;
  const newSeed = () => {
    const name = `seed ${++seeds}`;
    saved.add(name);
    return name;
  };

  for (let turn = 0; turn < 60; turn++) {
    const device = pick(devices)!;
    const shown = await device.shows();
    const record = pick(shown);
    const change = (input: OtpInput) => device.change([{ id: record!.id, input }]);
    const roll = random();
    if (roll < 0.15 || !record) {
      const id = uuidv7();
      const fields = { payload: seal(id, newSeed()), payloadVersion: 1, position: turn, archived: false };
      await device.change([{ id, input: { kind: 'create', fields } }]);
    } else if (roll < 0.35) {
      given.add(unseal(record.id, record.payload!));
      await change({ kind: 'update', fields: { payload: seal(record.id, newSeed()) } });
    } else if (roll < 0.45) {
      given.add(unseal(record.id, record.payload!));
      await change({ kind: 'delete' });
    } else if (roll < 0.55) {
      await change({ kind: 'update', fields: { color: pick(['teal', 'rose', null] as const) ?? null } });
    } else if (roll < 0.6) {
      await device.change(
        [...shown]
          .sort(() => random() - 0.5)
          .map(({ id }, index) => ({ id, input: { kind: 'update', fields: { position: index } } })),
      );
    } else if (roll < 0.63) {
      // Tombstones do not stay forever.
      await db
        .delete(otpRecords)
        .where(eq(otpRecords.userId, `${OWNER}`))
        .returning()
        .then(async (rows) => {
          const kept = rows.filter(({ deletedAt }) => !deletedAt);
          if (kept.length > 0) await db.insert(otpRecords).values(kept);
        });
    } else {
      const some = devices.filter(() => random() < 0.6);
      await Promise.all(some.map((other) => other.sync().catch(expectLoss)));
    }
  }

  network.bad = false;
  for (const device of [...devices, ...devices]) await device.sync();

  const live = (await server().list()).records.filter(({ deletedAt }) => !deletedAt).map(cached);
  const present = new Set(live.map(({ id, payload }) => unseal(id, payload!)));
  expect([...saved].filter((name) => !given.has(name) && !present.has(name))).toEqual([]);
  live.sort((a, b) => (a.id < b.id ? -1 : 1));
  for (const device of devices) {
    expect(await device.outbox.all(OWNER)).toEqual([]);
    expect(await device.shows()).toEqual(live);
  }
}

const expectLoss = (error: unknown) => {
  if (!(error instanceof Crash) && !(error instanceof TypeError)) throw error;
};

const FIRST = Number(process.env.SEED ?? 1);
const COUNT = Number(process.env.SEEDS ?? 12);
it.each(Array.from({ length: COUNT }, (_, index) => FIRST + index))('nothing gets lost (seed %i)', run);
