import { and, eq } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import { MAX_CONTENT, SYNC_HISTORY_RETENTION_MS } from '@/config/constants';
import { cleanupExpiredRows } from '@/controllers/cleanup';
import { eraseAccount, eraseSecrets } from '@/controllers/erase';
import { linkIdentity } from '@/controllers/identities';
import { prepareNotePromotion, promoteNoteToSecret } from '@/controllers/promotions';
import { fateOf, pullChanges, saveReceipt } from '@/controllers/sync';
import { createTag, deleteTag, touchTags, updateTag } from '@/controllers/tags';
import { nextRev } from '@/db/changes';
import type { Db } from '@/db/client';
import { withAccountLock, withRequestGeneration } from '@/db/encryptionState';
import { authIdentities, encryptionStates, notes, secretNotes, syncReceipts, syncTombstones, users } from '@/db/schema';
import { noteTier, secretTier } from '@/db/tiers';
import { advance, useManualClock } from '@/test/clock';
import { resetTestDb, setupTestDb, teardownTestDb } from '@/test/db';
import { makeDevice } from '@/test/device';

const USER = 'owner';
const HOUR = 3600_000;
const DAY = 24 * HOUR;

let db: Db;
beforeAll(async () => {
  db = await setupTestDb();
});
afterAll(teardownTestDb);
beforeEach(async () => {
  await resetTestDb(db);
  await db.insert(users).values({ id: USER, displayName: 'Owner' });
  useManualClock();
});
afterEach(() => {
  jest.useRealTimers();
});

const newNote = (title: string, content = '') => noteTier.create(USER, { title, content });
const newSecret = (title: string) => secretTier.create(USER, { title, encryptedBody: null });
const fresh = async (userId = USER) => (await makeDevice(userId).catchUp()).shows();
const state = async (userId = USER) =>
  (await db.select().from(encryptionStates).where(eq(encryptionStates.userId, userId)))[0];

describe('change numbers', () => {
  it('are given out one after the other, also to changes made at once', async () => {
    const created = await Promise.all([1, 2, 3, 4].map((n) => newNote(`${n}`)));
    expect(created.map(({ rev }) => rev).sort()).toEqual([1, 2, 3, 4]);
    expect((await state()).changeSeq).toBe(4);
  });

  it('need the account lock', async () => {
    await expect(nextRev(db, 'nobody')).rejects.toThrow('account lock');
    await expect(withAccountLock('nobody', (tx) => nextRev(tx, 'nobody'))).resolves.toBe(1);
  });

  it('do not move when nothing changes', async () => {
    const { _id: id, rev } = await newNote('title', 'text');
    expect(await noteTier.update(USER, id, { title: 'title', content: 'text' })).toMatchObject({ rev });
    expect(await noteTier.wake(USER, id)).toMatchObject({ rev });
    expect(await noteTier.deleteVersion(USER, id, 'missing')).toMatchObject({ rev });
  });
});

describe('the change feed', () => {
  it('is empty for a new account', async () => {
    const page = await pullChanges(USER, null);
    expect(page).toEqual({ changes: [], cursor: '0.0', upTo: 0, more: false, reset: true, generation: 0 });
    expect(await pullChanges(USER, page.cursor)).toMatchObject({ changes: [], more: false, reset: false });
  });

  it('brings notes from before there were change numbers', async () => {
    await db
      .insert(notes)
      .values(['a', 'b', 'c', 'd', 'e'].map((id, position) => ({ id, userId: USER, title: id, position })));
    await db.insert(secretNotes).values({ id: 'a', userId: USER, title: 'secret a', position: 1 });
    const device = await makeDevice(USER).catchUp({ rows: 2, bytes: 1_000 });
    expect(Object.keys(device.shows())).toEqual(['note a', 'note b', 'note c', 'note d', 'note e', 'secret a']);
    expect(device.resets).toBe(1);
  });

  it('brings only what changed, with its tags', async () => {
    const tag = await createTag(USER, 'work');
    const { _id: id } = await newNote('one');
    await newNote('two');
    const { cursor } = await pullChanges(USER, null);
    await noteTier.setTags(USER, id, [tag._id]);
    const page = await pullChanges(USER, cursor);
    expect(page.changes).toMatchObject([{ kind: 'note', id, note: { title: 'one', tags: [tag._id] } }]);
    expect((await pullChanges(USER, page.cursor)).changes).toEqual([]);
  });

  it('brings new, renamed, used and deleted tags', async () => {
    const { _id: id } = await createTag(USER, 'work');
    const device = await makeDevice(USER).catchUp();
    await updateTag(USER, id, { name: 'job' });
    await touchTags(USER, [id]);
    expect((await device.catchUp()).shows()).toMatchObject({ [`tag ${id}`]: { name: 'job', lastUsedAt: new Date() } });
    await deleteTag(USER, id);
    expect((await device.catchUp()).shows()).toEqual({});
    expect(device.resets).toBe(1);
  });

  it('keeps pages small enough to send', async () => {
    const text = 'x'.repeat(MAX_CONTENT);
    for (let n = 0; n < 6; n++) await newNote(`${n}`, text);
    const first = await pullChanges(USER, null);
    expect(first).toMatchObject({ more: true });
    expect(first.changes).toHaveLength(4);
    const second = await pullChanges(USER, first.cursor);
    expect(second).toMatchObject({ more: false, reset: false });
    expect(second.changes).toHaveLength(2);
  });

  it('gets past a note larger than a page', async () => {
    await newNote('large', 'x'.repeat(5_000));
    await newNote('small');
    const device = await makeDevice(USER).catchUp({ rows: 10, bytes: 100 });
    expect(Object.keys(device.shows())).toHaveLength(2);
  });

  it('does not lose what changes between two pages', async () => {
    const ids = [];
    for (const title of ['a', 'b', 'c', 'd']) ids.push((await newNote(title))._id);
    const device = makeDevice(USER);
    await device.pull({ rows: 2, bytes: 1_000 });
    await noteTier.update(USER, ids[0], { title: 'a, edited' });
    await noteTier.softDelete(USER, ids[1]);
    advance(2 * HOUR);
    await cleanupExpiredRows();
    expect((await device.catchUp()).shows()).toEqual(await fresh());
    expect(device.resets).toBe(1);
  });

  it('says nothing about another account', async () => {
    await newNote('mine');
    expect((await pullChanges('other', null)).changes).toEqual([]);
  });

  it('refuses a device with an old encryption key', async () => {
    await newNote('one');
    await db.update(encryptionStates).set({ generation: 1 });
    await expect(pullChanges(USER, null)).rejects.toThrow('GENERATION_MISMATCH');
    await expect(withRequestGeneration('1', () => pullChanges(USER, null))).resolves.toMatchObject({ generation: 1 });
  });

  it.each(['nonsense', '1', '1.2.other.x', '-1.0', '0.999'])('starts over from a cursor like %s', async (cursor) => {
    await newNote('one');
    const page = await pullChanges(USER, cursor);
    expect(page.reset).toBe(true);
    expect(page.changes).toHaveLength(1);
  });
});

describe('what is gone', () => {
  it('says so once deleted, and still when the row is removed', async () => {
    const { _id: id } = await newNote('secret plans', 'text');
    const present = await makeDevice(USER).catchUp();
    const away = await makeDevice(USER).catchUp();
    await noteTier.softDelete(USER, id);
    expect((await present.catchUp()).shows()).toEqual({});
    advance(2 * HOUR);
    await cleanupExpiredRows();
    expect((await away.catchUp()).shows()).toEqual({});
    expect(away.resets).toBe(1);
    // Nothing of what it said is kept.
    const tombstones = await db.select().from(syncTombstones);
    expect(tombstones).toEqual([
      { userId: USER, kind: 'note', id, rev: expect.any(Number), reason: 'deleted', createdAt: new Date() },
    ]);
  });

  it('counts a note as expired even if it was deleted too', async () => {
    const { _id: id } = await newNote('one');
    await noteTier.setMeta(USER, id, { expiresAt: new Date(Date.now() + HOUR) });
    await noteTier.softDelete(USER, id);
    expect(await fateOf(USER, 'note', id)).toBe('present');
    advance(DAY);
    expect(await fateOf(USER, 'note', id)).toBe('expired');
    await cleanupExpiredRows();
    expect(await fateOf(USER, 'note', id)).toBe('expired');
    expect(await fateOf(USER, 'note', 'other')).toBe('unknown');
  });

  it('is remembered for 90 days, after which a device starts over', async () => {
    const { _id: id } = await newNote('gone');
    await newNote('kept');
    const away = await makeDevice(USER).catchUp();
    await noteTier.softDelete(USER, id);
    advance(DAY);
    await cleanupExpiredRows();
    const present = await makeDevice(USER).catchUp();
    await saveReceipt(USER, { opId: uuidv7(), action: 'note.delete', noteId: id, outcome: 'applied' });

    advance(SYNC_HISTORY_RETENTION_MS - HOUR);
    expect(await cleanupExpiredRows()).toMatchObject({ syncTombstones: 0, syncReceipts: 0 });
    advance(2 * HOUR);
    expect(await cleanupExpiredRows()).toMatchObject({ syncTombstones: 1, syncReceipts: 1 });
    expect(await db.select().from(syncTombstones)).toEqual([]);

    await Promise.all([away.catchUp(), present.catchUp()]);
    expect(away.shows()).toEqual(await fresh());
    expect([away.resets, present.resets]).toEqual([2, 1]);
  });
});

describe('changes to many notes at once', () => {
  it('a note moved up a tier leaves the old one and arrives in the new', async () => {
    const { _id: id } = await newNote('one', 'text');
    const device = await makeDevice(USER).catchUp();
    const { note, versions } = await prepareNotePromotion(USER, id);
    await promoteNoteToSecret(USER, {
      id,
      expectedUpdatedAt: note.updatedAt.toISOString(),
      encryptedBody: null,
      versions: versions.map((version) => ({ id: version._id, encryptedBody: null })),
      fileReplacements: [],
    });
    await device.catchUp();
    expect(Object.keys(device.shows())).toEqual([`secret ${id}`]);
    expect(await fateOf(USER, 'note', id)).toBe('moved');
  });

  it('erasing a tier makes every device start over', async () => {
    await newNote('kept');
    await newSecret('erased');
    const device = await makeDevice(USER).catchUp();
    await eraseSecrets(USER);
    expect((await device.catchUp()).shows()).toEqual(await fresh());
    expect(Object.keys(device.shows())).toHaveLength(1);
    expect(device.resets).toBe(2);
  });

  it('erasing a tier in the middle of a download starts it over', async () => {
    for (const title of ['a', 'b', 'c']) await newSecret(title);
    await newNote('kept');
    const device = makeDevice(USER);
    await device.pull({ rows: 2, bytes: 1_000 });
    await eraseSecrets(USER);
    expect((await device.catchUp()).shows()).toEqual(await fresh());
    expect(device.resets).toBe(2);
  });

  it('erasing the account leaves no trace of its notes', async () => {
    const { _id: id } = await newNote('one');
    const device = await makeDevice(USER).catchUp();
    await noteTier.softDelete(USER, id);
    advance(DAY);
    await cleanupExpiredRows();
    await saveReceipt(USER, { opId: uuidv7(), action: 'note.delete', noteId: id, outcome: 'applied' });
    await newNote('two');
    await eraseAccount(USER);
    expect(await db.select().from(syncTombstones)).toEqual([]);
    expect(await db.select().from(syncReceipts)).toEqual([]);
    expect((await device.catchUp()).shows()).toEqual({});
  });

  it('merging accounts brings the other one’s notes and tags, and its receipts', async () => {
    await db.insert(users).values({ id: 'second', displayName: 'Second' });
    await db.insert(authIdentities).values({ userId: 'second', provider: 'google', providerSubject: 'subject' });
    await newNote('mine');
    const shared = await createTag(USER, 'shared');
    const device = await makeDevice(USER).catchUp();

    const moved = await noteTier.create('second', { title: 'theirs', content: '' });
    const own = await createTag('second', 'own');
    const duplicate = await createTag('second', 'shared');
    await noteTier.setTags('second', moved._id, [own._id, duplicate._id]);
    await saveReceipt('second', { opId: 'op', action: 'note.create', noteId: moved._id, outcome: 'applied' });
    await linkIdentity(USER, 'google', 'subject', {});

    expect((await device.catchUp()).shows()).toEqual(await fresh());
    expect(device.shows()[`note ${moved._id}`]).toMatchObject({ title: 'theirs', tags: [own._id, shared._id] });
    expect(device.resets).toBe(1);
    const receipts = await db
      .select()
      .from(syncReceipts)
      .where(and(eq(syncReceipts.userId, USER), eq(syncReceipts.opId, 'op')));
    expect(receipts).toHaveLength(1);
  });
});
