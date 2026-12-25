import { v7 as uuidv7 } from 'uuid';

import type { Db } from '@/db/client';
import { noteTier, secretTier } from '@/db/tiers';

import { buildPrefixTsQuery } from '@/db/tierSearch';
import { resetTestDb, setupTestDb, teardownTestDb } from '@/test/db';

let db: Db;
const userId = uuidv7();

beforeAll(async () => {
  db = await setupTestDb();
});

afterAll(teardownTestDb);

beforeEach(async () => {
  await resetTestDb(db);
});

const titles = (rows: { title: string }[]) => rows.map((r) => r.title);

describe('buildPrefixTsQuery', () => {
  it('makes every term a prefix so incremental typing still matches', () => {
    expect(buildPrefixTsQuery('groc')).toBe('groc:*');
    expect(buildPrefixTsQuery('buy milk')).toBe('buy:* & milk:*');
  });

  it('strips tsquery operators rather than letting them reach to_tsquery', () => {
    expect(buildPrefixTsQuery('a & b | !c')).toBe('a:* & b:* & c:*');
    expect(buildPrefixTsQuery("o'brien (test)")).toBe('obrien:* & test:*');
  });

  it('returns null when nothing searchable is left', () => {
    expect(buildPrefixTsQuery('   ')).toBeNull();
    expect(buildPrefixTsQuery('!!! ???')).toBeNull();
  });
});

describe('tier search', () => {
  it('matches a word prefix, the way the old regex search did', async () => {
    await noteTier.create(userId, { title: 'Groceries', content: '<p>milk and eggs</p>' });
    await noteTier.create(userId, { title: 'Unrelated', content: '<p>nothing here</p>' });

    expect(titles(await noteTier.list(userId, { search: 'groc' }))).toEqual(['Groceries']);
  });

  it('ranks a title hit above a body-only hit', async () => {
    await noteTier.create(userId, { title: 'Shopping', content: '<p>we are out of milk</p>' });
    await noteTier.create(userId, { title: 'Milk', content: '<p>unrelated body</p>' });

    expect(titles(await noteTier.list(userId, { search: 'milk' }))).toEqual(['Milk', 'Shopping']);
  });

  it('ignores the HTML tags that tier-1 content is stored as', async () => {
    await noteTier.create(userId, { title: 'Note', content: '<p class="x"><strong>visible</strong></p>' });

    expect(await noteTier.list(userId, { search: 'strong' })).toHaveLength(0);
    expect(titles(await noteTier.list(userId, { search: 'visible' }))).toEqual(['Note']);
  });

  it('stems, so a search for one form finds the other', async () => {
    await noteTier.create(userId, { title: 'Running', content: '<p>a jog</p>' });

    expect(titles(await noteTier.list(userId, { search: 'run' }))).toEqual(['Running']);
  });

  it('requires every term to match', async () => {
    await noteTier.create(userId, { title: 'Milk', content: '<p>dairy</p>' });
    await noteTier.create(userId, { title: 'Bread', content: '<p>bakery</p>' });

    expect(await noteTier.list(userId, { search: 'milk bread' })).toHaveLength(0);
    expect(titles(await noteTier.list(userId, { search: 'milk dairy' }))).toEqual(['Milk']);
  });

  it('searches a secret by its plaintext title only — never the ciphertext', async () => {
    const body = { alg: 'A256GCM' as const, iv: 'aXY=', ciphertext: 'c2VjcmV0' };
    await secretTier.create(userId, { title: 'Passport', encryptedBody: body });

    expect(titles(await secretTier.list(userId, { search: 'passp' }))).toEqual(['Passport']);
    expect(await secretTier.list(userId, { search: 'c2VjcmV0' })).toHaveLength(0);
  });

  it('matches nothing when the search reduces to no searchable terms', async () => {
    await noteTier.create(userId, { title: 'Anything', content: '<p>body</p>' });

    expect(await noteTier.list(userId, { search: '!!!' })).toHaveLength(0);
  });

  it('keeps pinned notes on top regardless of relevance', async () => {
    const shopping = await noteTier.create(userId, { title: 'Shopping', content: '<p>out of milk</p>' });
    await noteTier.create(userId, { title: 'Milk', content: '<p>unrelated</p>' });
    await noteTier.setMeta(userId, shopping._id, { pinned: true });

    expect(titles(await noteTier.list(userId, { search: 'milk' }))).toEqual(['Shopping', 'Milk']);
  });
});
