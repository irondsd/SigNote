import { eq } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import { reconcileAllFiles } from '@/controllers/fileMentions';
import type { Db } from '@/db/client';
import * as encryptionState from '@/db/encryptionState';
import { fileAttachments, notes, noteVersions, sealNotes, secretNotes, users, type NoteTier } from '@/db/schema';
import { TIER_TABLES } from '@/db/tierTables';
import { resetTestDb, setupTestDb, teardownTestDb } from '@/test/db';

/** The daily sweep over rows as they may be found. `fileLifecycle.test.ts` covers how they come about. */

let db: Db;
beforeAll(async () => {
  db = await setupTestDb();
});
afterAll(teardownTestDb);
beforeEach(() => resetTestDb(db));

const userId = '0xabc';
const mentioning = (...ids: string[]) => ids.map((id) => `<div data-file-id="${id}"></div>`).join('');

async function seedFile(values: Partial<typeof fileAttachments.$inferInsert> = {}) {
  const id = uuidv7();
  await db.insert(fileAttachments).values({
    id,
    userId,
    s3Key: `uploads/${id}`,
    filename: 'x',
    size: 1,
    mimeType: 'application/octet-stream',
    ...values,
  });
  return id;
}
const fileRow = async (id: string) => (await db.select().from(fileAttachments).where(eq(fileAttachments.id, id)))[0];
const seedHead = async (tier: NoteTier, values: { id?: string; userId?: string; fileIds?: string[] | null } = {}) => {
  const { heads } = TIER_TABLES[tier];
  const [row] = await db
    .insert(heads)
    .values({ userId, title: 't', position: 1, fileIds: [], ...values })
    .returning({ id: heads.id });
  return row.id;
};
const nothing = { accounts: 0, queued: 0, revived: 0, failed: 0, left: 0 };

describe('reconcileAllFiles', () => {
  it('has nothing to do without files', async () => {
    await seedHead('note');
    expect(await reconcileAllFiles()).toEqual(nothing);
  });

  it.each<NoteTier>(['note', 'secret', 'seal'])('files a file under the %s that mentions it', async (tier) => {
    const file = await seedFile();
    const noteId = await seedHead(tier, { fileIds: [file] });
    expect(await reconcileAllFiles()).toEqual({ ...nothing, accounts: 1 });
    expect(await fileRow(file)).toMatchObject({ noteId, noteTier: tier, deletedAt: null });
  });

  it('queues a file whose note is gone, or is of another tier or account', async () => {
    const shared = uuidv7();
    await seedHead('secret', { id: shared, fileIds: null });
    const elsewhere = await seedFile({ noteId: shared, noteTier: 'note' });
    const theirNote = await seedHead('note', { userId: '0xdef' });
    const foreign = await seedFile({ noteId: theirNote, noteTier: 'note' });
    await db
      .update(notes)
      .set({ content: mentioning(foreign), fileIds: [foreign] })
      .where(eq(notes.id, theirNote));
    const gone = await seedFile({ noteId: uuidv7(), noteTier: 'seal' });

    expect(await reconcileAllFiles()).toEqual({ ...nothing, accounts: 1, queued: 3 });
    for (const id of [elsewhere, foreign, gone]) expect((await fileRow(id)).deletedAt).toBeInstanceOf(Date);
  });

  it('settles in one run: the next has nothing to change', async () => {
    const [head, version] = [await seedFile(), await seedFile()];
    const id = await seedHead('note', { fileIds: [head] });
    await db.insert(noteVersions).values({ userId, noteId: id, title: 't', content: '', fileIds: [version] });
    await seedFile({ noteId: uuidv7(), noteTier: 'note' });
    expect(await reconcileAllFiles()).toMatchObject({ queued: 1 });
    const settled = await db.select().from(fileAttachments);
    expect(await reconcileAllFiles()).toEqual({ ...nothing, accounts: 1 });
    expect(await db.select().from(fileAttachments)).toEqual(settled);
  });

  it('revives a queued file that is mentioned again, with a clean record', async () => {
    const file = await seedFile({ deletedAt: new Date(), deleteAttempts: 3, lastDeleteError: 'timeout' });
    await seedHead('secret', { fileIds: [file] });
    expect(await reconcileAllFiles()).toMatchObject({ queued: 0, revived: 1 });
    expect(await fileRow(file)).toMatchObject({ deletedAt: null, deleteAttempts: 0, lastDeleteError: null });
  });

  it('does not touch a file whose stored object is gone', async () => {
    const file = await seedFile({ deletedAt: new Date(), storageDeletedAt: new Date() });
    await seedHead('secret', { fileIds: [file] });
    expect(await reconcileAllFiles()).toEqual(nothing);
    expect((await fileRow(file)).deletedAt).toBeInstanceOf(Date);
  });

  it('reads Notes that have no list yet, by either name the id goes by', async () => {
    const [written, parsed] = [await seedFile(), await seedFile()];
    const content = `<div data-file-id="${written}"></div><div fileid="${parsed}"></div>`;
    await db.insert(notes).values([
      { userId, title: 't', position: 1, content },
      { userId, title: 't', position: 2, content: 'no attachments' },
    ]);
    await reconcileAllFiles();
    const rows = await db.select({ fileIds: notes.fileIds }).from(notes).orderBy(notes.position);
    expect(rows).toEqual([{ fileIds: [written, parsed] }, { fileIds: [] }]);
    expect((await fileRow(parsed)).deletedAt).toBeNull();
  });

  it('gives an upload that was never filed anywhere a deadline, if its account exists', async () => {
    await db.insert(users).values({ id: userId, displayName: 'A' });
    const [waiting, abandoned] = [await seedFile(), await seedFile({ userId: 'erased' })];
    expect(await reconcileAllFiles()).toMatchObject({ queued: 1 });
    expect(await fileRow(waiting)).toMatchObject({ deletedAt: null, pendingUntil: expect.any(Date) });
    expect((await fileRow(abandoned)).deletedAt).toBeInstanceOf(Date);
  });

  it('carries on past an account that fails, and reports it', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const { withVaultMaintenance } = encryptionState;
    const spy = jest.spyOn(encryptionState, 'withVaultMaintenance').mockImplementation((id, work) => {
      if (id === 'broken') throw new Error('timeout');
      return withVaultMaintenance(id, work);
    });
    try {
      const orphans = await Promise.all(['a', 'broken', 'b'].map((owner) => seedFile({ userId: owner })));
      expect(await reconcileAllFiles()).toEqual({ ...nothing, accounts: 2, queued: 2, failed: 1 });
      expect((await fileRow(orphans[1])).deletedAt).toBeNull();
    } finally {
      spy.mockRestore();
      consoleError.mockRestore();
    }
  });

  it('says how many accounts it left when the time ran out', async () => {
    await seedFile({ userId: 'a' });
    await seedFile({ userId: 'b' });
    expect(await reconcileAllFiles(0)).toEqual({ ...nothing, left: 2 });
  });
});

describe('the key a file is under', () => {
  const wrappedNoteKey = { alg: 'A256GCM' as const, iv: 'AAAAAAAAAAAAAAAA', ciphertext: 'wrapped-note-key' };
  const underSeal = (keyNoteId: string) => ({ encrypted: true, keyScope: 'seal' as const, keyNoteId });
  const filedUnder = async (id: string) => {
    const { noteId, noteTier } = await fileRow(id);
    return noteId && { noteId, noteTier };
  };
  const seedSeal = async (fileIds: string[], id = uuidv7(), key: typeof wrappedNoteKey | null = wrappedNoteKey) => {
    await db.insert(sealNotes).values({ id, userId, title: 't', position: 1, wrappedNoteKey: key, fileIds });
    return id;
  };

  it('files a Seal-keyed file under its own Seal, never under another that mentions it', async () => {
    const [own, other] = [uuidv7(), uuidv7()];
    const file = await seedFile(underSeal(own));
    await seedSeal([file], other);
    await seedSeal([file], own);
    await reconcileAllFiles();
    expect(await filedUnder(file)).toEqual({ noteId: own, noteTier: 'seal' });
  });

  it('queues a Seal-keyed file nothing else than another Seal mentions', async () => {
    const file = await seedFile(underSeal(uuidv7()));
    const vaultKeyed = await seedFile({ encrypted: true });
    const other = await seedSeal([file, vaultKeyed]);
    await reconcileAllFiles();
    expect((await fileRow(file)).deletedAt).toBeInstanceOf(Date);
    expect(await filedUnder(vaultKeyed)).toEqual({ noteId: other, noteTier: 'seal' });
  });

  it('does not file a Seal-keyed file under a Seal that stores no key', async () => {
    const id = uuidv7();
    const file = await seedFile(underSeal(id));
    await seedSeal([file], id, null);
    await reconcileAllFiles();
    expect(await filedUnder(file)).toBeNull();
  });

  it.each<NoteTier>(['note', 'secret'])('does not file one under a %s with the same id', async (tier) => {
    const id = uuidv7();
    const file = await seedFile(underSeal(id));
    await seedHead(tier, { id, fileIds: [file] });
    await reconcileAllFiles();
    expect(await filedUnder(file)).toBeNull();
  });
});

describe('a body whose mentions are unknown', () => {
  it('keeps the files filed under its note, and no others', async () => {
    const id = await seedHead('secret', { fileIds: null });
    const kept = await seedFile({ noteId: id, noteTier: 'secret' });
    const other = await seedFile({ noteId: uuidv7(), noteTier: 'secret' });
    await reconcileAllFiles();
    expect((await fileRow(kept)).deletedAt).toBeNull();
    expect((await fileRow(other)).deletedAt).toBeInstanceOf(Date);
  });

  it('does not once the note is deleted or expired', async () => {
    const past = new Date(Date.now() - 1000);
    const [deleted, expired] = [
      await seedHead('secret', { fileIds: null }),
      await seedHead('secret', { fileIds: null }),
    ];
    await db.update(secretNotes).set({ deletedAt: past }).where(eq(secretNotes.id, deleted));
    await db.update(secretNotes).set({ expiresAt: past }).where(eq(secretNotes.id, expired));
    for (const noteId of [deleted, expired]) await seedFile({ noteId, noteTier: 'secret' });
    expect(await reconcileAllFiles()).toMatchObject({ queued: 2 });
  });
});
