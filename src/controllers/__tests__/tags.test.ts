import { count, eq } from 'drizzle-orm';

import type { Db } from '@/db/client';
import { notes, tags } from '@/db/schema';
import { resetTestDb, setupTestDb, teardownTestDb } from '@/test/db';
import {
  createTag,
  deleteTag,
  getOwnedTagIds,
  isDuplicateKeyError,
  listTagsWithCounts,
  tagNameTaken,
  touchTags,
  updateTag,
} from '@/controllers/tags';
import { noteTier, sealTier, secretTier } from '@/db/tiers';
import { normalizeTagName } from '@/lib/tagName';

let db: Db;

beforeAll(async () => {
  db = await setupTestDb();
});

afterAll(async () => {
  await teardownTestDb();
});

beforeEach(async () => {
  await resetTestDb(db);
});

const userId = '0xowner';
const other = '0xstranger';

const countTags = async (owner: string) => {
  const rows = await db.select({ n: count() }).from(tags).where(eq(tags.userId, owner));
  return Number(rows[0].n);
};

describe('createTag', () => {
  it('normalizes the name and auto-assigns a color when none given', async () => {
    const tag = await createTag(userId, '  Work  ');
    expect(tag.name).toBe('work');
    expect(tag.color).toBeTruthy();
  });

  it('is idempotent on duplicate names (returns the existing tag)', async () => {
    const a = await createTag(userId, 'Work', 'red');
    const b = await createTag(userId, 'work');
    expect(b._id.toString()).toBe(a._id.toString());
    expect(b.color).toBe('red'); // unchanged
    expect(await countTags(userId)).toBe(1);
  });

  it('honors an explicit valid color', async () => {
    const tag = await createTag(userId, 'blue-things', 'blue');
    expect(tag.color).toBe('blue');
  });

  it('survives a concurrent create of the same name (unique-index race)', async () => {
    const results = await Promise.all([
      createTag(userId, 'race'),
      createTag(userId, 'race'),
      createTag(userId, 'race'),
    ]);
    const ids = new Set(results.map((t) => t._id.toString()));
    expect(ids.size).toBe(1);
    expect(await countTags(userId)).toBe(1);
  });
});

describe('normalizeTagName', () => {
  it('trims, lowercases and truncates to 50 characters', () => {
    expect(normalizeTagName('  Work  ')).toBe('work');
    expect(normalizeTagName('x'.repeat(60))).toBe('x'.repeat(50));
  });

  it('truncates by code points so an emoji is never cut in half', () => {
    // 49 chars + emoji = 50 code points but 51 UTF-16 units; a naive slice
    // would leave a lone surrogate at the end.
    const name = normalizeTagName('a'.repeat(49) + '🔥');
    expect(name.endsWith('🔥')).toBe(true);
    expect([...name].length).toBe(50);
  });
});

describe('updateTag / uniqueness', () => {
  it('renames and recolors', async () => {
    const tag = await createTag(userId, 'draft', 'gray');
    const renamed = await updateTag(userId, tag._id, { name: 'final' });
    expect(renamed?.name).toBe('final');
    const recolored = await updateTag(userId, tag._id, { color: 'green' });
    expect(recolored?.color).toBe('green');
  });

  it('applies name and color together in one write', async () => {
    const tag = await createTag(userId, 'draft', 'gray');
    const updated = await updateTag(userId, tag._id, { name: 'shipped', color: 'blue' });
    expect(updated?.name).toBe('shipped');
    expect(updated?.color).toBe('blue');
  });

  it('renaming onto a taken name throws a recognizable duplicate-key error', async () => {
    await createTag(userId, 'work');
    const play = await createTag(userId, 'play');
    let caught: unknown;
    try {
      await updateTag(userId, play._id, { name: 'work' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    expect(isDuplicateKeyError(caught)).toBe(true);
    expect(isDuplicateKeyError(new Error('boom'))).toBe(false);
  });

  it('detects a name already taken by another tag', async () => {
    const a = await createTag(userId, 'work');
    const b = await createTag(userId, 'play');
    expect(await tagNameTaken(userId, 'work', b._id.toString())).toBe(true);
    expect(await tagNameTaken(userId, 'work', a._id.toString())).toBe(false); // itself
    expect(await tagNameTaken(userId, 'brand-new', b._id.toString())).toBe(false);
  });
});

describe('getOwnedTagIds', () => {
  it('keeps only ids owned by the user, preserving order', async () => {
    const a = await createTag(userId, 'a');
    const b = await createTag(userId, 'b');
    const foreign = await createTag(other, 'c');
    const result = await getOwnedTagIds(userId, [
      b._id.toString(),
      'not-a-real-id',
      foreign._id.toString(),
      a._id.toString(),
    ]);
    expect(result).toEqual([b._id.toString(), a._id.toString()]);
  });
});

describe('listTagsWithCounts / touchTags ordering', () => {
  it('lists most-recently-used first, with never-used tags last alphabetically', async () => {
    const apple = await createTag(userId, 'apple');
    const banana = await createTag(userId, 'banana');
    await createTag(userId, 'cherry'); // never used → null lastUsedAt

    // Explicit timestamps keep ordering independent of DB write timing.
    await db
      .update(tags)
      .set({ lastUsedAt: new Date('2024-01-01') })
      .where(eq(tags.id, banana._id.toString()));
    await db
      .update(tags)
      .set({ lastUsedAt: new Date('2024-06-01') })
      .where(eq(tags.id, apple._id.toString()));

    const { tags: ordered } = await listTagsWithCounts(userId);
    expect(ordered.map((t) => t.name)).toEqual(['apple', 'banana', 'cherry']);
  });

  it('stamps lastUsedAt on the given tags', async () => {
    const tag = await createTag(userId, 'work');
    expect(tag.lastUsedAt).toBeNull();
    await touchTags(userId, [tag._id]);
    const fresh = await db.select().from(tags).where(eq(tags.id, tag._id.toString()));
    expect(fresh[0]?.lastUsedAt).toBeInstanceOf(Date);
  });

  it('ignores unknown ids and never throws', async () => {
    await expect(touchTags(userId, ['not-a-real-id'])).resolves.toBeUndefined();
    await expect(touchTags(userId, [])).resolves.toBeUndefined();
  });
});

describe('tag usage counts', () => {
  it('counts usage across notes, secrets and seals', async () => {
    const work = await createTag(userId, 'work');
    const home = await createTag(userId, 'home');
    const wid = work._id.toString();
    const hid = home._id.toString();

    await noteTier.create(userId, { title: 'n1', content: '', tags: [wid, hid] });
    await noteTier.create(userId, { title: 'n2', content: '', tags: [wid] });
    await secretTier.create(userId, { title: 's1', encryptedBody: null, tags: [wid] });
    await sealTier.create(userId, { title: 'l1', encryptedBody: null, wrappedNoteKey: null, tags: [hid] });
    // soft-deleted note should not count
    const gone = await noteTier.create(userId, { title: 'gone', content: '', tags: [wid] });
    await db.update(notes).set({ deletedAt: new Date() }).where(eq(notes.id, gone._id.toString()));

    const { counts } = await listTagsWithCounts(userId);
    expect(counts[wid]).toBe(3); // 2 notes + 1 secret
    expect(counts[hid]).toBe(2); // 1 note + 1 seal
  });

  it('excludes expired docs, matching what tag-filtered lists return', async () => {
    const work = await createTag(userId, 'work');
    const wid = work._id.toString();

    await noteTier.create(userId, { title: 'live', content: '', tags: [wid] });
    const expired = await noteTier.create(userId, { title: 'expired', content: '', tags: [wid] });
    await db
      .update(notes)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(notes.id, expired._id.toString()));
    const later = await noteTier.create(userId, { title: 'expires later', content: '', tags: [wid] });
    await db
      .update(notes)
      .set({ expiresAt: new Date(Date.now() + 60 * 60_000) })
      .where(eq(notes.id, later._id.toString()));

    const { counts } = await listTagsWithCounts(userId);
    expect(counts[wid]).toBe(2); // live + future expiry; past expiry dropped
  });
});

describe('deleteTag', () => {
  it('deletes the tag and detaches its id from every tier', async () => {
    const work = await createTag(userId, 'work');
    const keep = await createTag(userId, 'keep');
    const wid = work._id.toString();
    const kid = keep._id.toString();

    const note = await noteTier.create(userId, { title: 'n', content: '', tags: [wid, kid] });
    const secret = await secretTier.create(userId, { title: 's', encryptedBody: null, tags: [wid] });

    await deleteTag(userId, wid);

    const goneRows = await db.select().from(tags).where(eq(tags.id, wid));
    expect(goneRows).toHaveLength(0);
    expect((await noteTier.getById(userId, note._id.toString()))?.tags).toEqual([kid]);
    expect((await secretTier.getById(userId, secret._id.toString()))?.tags).toEqual([]);
  });
});

describe('list tag filtering (via getNotesByUserId)', () => {
  it('paginates by note and returns all tags in their saved order', async () => {
    const first = await createTag(userId, 'first');
    const second = await createTag(userId, 'second');
    const tagIds = [second._id, first._id];
    await noteTier.create(userId, { title: 'untagged', content: '' });
    await noteTier.create(userId, { title: 'tagged', content: '', tags: tagIds });

    expect(await noteTier.list(userId, { archived: false, limit: 1 })).toMatchObject([
      { title: 'tagged', tags: tagIds },
    ]);
    expect(await noteTier.list(userId, { archived: false, limit: 1, offset: 1 })).toMatchObject([
      { title: 'untagged', tags: [] },
    ]);
    expect(await noteTier.list(userId, { archived: false, limit: 1, tagIds: [first._id] })).toMatchObject([
      { tags: tagIds },
    ]);
  });

  it('filters with OR (any) and AND (all) semantics', async () => {
    const a = await createTag(userId, 'a');
    const b = await createTag(userId, 'b');
    const aid = a._id.toString();
    const bid = b._id.toString();

    await noteTier.create(userId, { title: 'none', content: '' });
    await noteTier.create(userId, { title: 'onlyA', content: '', tags: [aid] });
    await noteTier.create(userId, { title: 'both', content: '', tags: [aid, bid] });

    const or = await noteTier.list(userId, { tagIds: [aid, bid], tagMode: 'or' });
    expect(or.map((n) => n.title).sort()).toEqual(['both', 'onlyA']);

    const and = await noteTier.list(userId, { tagIds: [aid, bid], tagMode: 'and' });
    expect(and.map((n) => n.title)).toEqual(['both']);
  });
});
