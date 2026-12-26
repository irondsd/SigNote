import { and, eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import { cleanupExpiredRows } from '@/controllers/cleanup';
import { eraseAccount, eraseEncryptionProfile, eraseNotes } from '@/controllers/erase';
import { cleanupDeletedFiles } from '@/controllers/fileCleanup';
import { reconcileAllFiles } from '@/controllers/fileMentions';
import { createFileAttachment, getFileAttachment, releaseFiles, storageUsed } from '@/controllers/files';
import { linkIdentity } from '@/controllers/identities';
import { prepareNotePromotion } from '@/controllers/promotions';
import type { Db } from '@/db/client';
import {
  authIdentities,
  authSessions,
  encryptionStates,
  fileAttachments,
  notes,
  noteVersions,
  sealNotes,
  secretNotes,
  secretNoteVersions,
  users,
} from '@/db/schema';
import { notesRouter } from '@/server/routers/notes';
import { sealsRouter } from '@/server/routers/seals';
import { secretsRouter } from '@/server/routers/secrets';
import { advance, useManualClock } from '@/test/clock';
import { resetTestDb, setupTestDb, teardownTestDb } from '@/test/db';
import { faults, objects, resetObjectStore } from '@/test/objectStore';
import type { EncryptedPayload } from '@/types/crypto';

jest.mock('@/server/storage/s3', () => jest.requireActual('@/test/objectStore').s3);

let actor = 'owner';
jest.mock('@/server/auth/routeAuth', () => ({
  ...jest.requireActual('@/server/auth/routeAuth'),
  authenticateRequest: async () => ({ userId: actor, sid: 'sid', provider: 'siwe' }),
}));

// A context per call: it caches who is calling.
const ctx = () => ({ req: new Request('http://localhost/api/trpc') }) as never;
const noteApi = notesRouter.createCaller(ctx);
const secretApi = secretsRouter.createCaller(ctx);
const sealApi = sealsRouter.createCaller(ctx);

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

let db: Db;
let consoleError: jest.SpyInstance;
beforeAll(async () => {
  db = await setupTestDb();
});
afterAll(teardownTestDb);
beforeEach(async () => {
  await resetTestDb(db);
  resetObjectStore();
  actor = 'owner';
  await db.insert(users).values({ id: 'owner', displayName: 'Owner' });
  useManualClock();
  consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  jest.useRealTimers();
  consoleError.mockRestore();
});

/** The daily storage job, as far as files are concerned. */
const runCron = async () => {
  const expired = await cleanupExpiredRows();
  const files = await reconcileAllFiles();
  return { expired, files, storage: await cleanupDeletedFiles() };
};
const days = async (count: number) => {
  for (let day = 0; day < count; day++) {
    advance(DAY);
    await runCron();
  }
};

type UploadOptions = Partial<Parameters<typeof createFileAttachment>[1]>;
const upload = async (options: UploadOptions = {}) =>
  (
    await createFileAttachment(actor, {
      filename: 'a.png',
      size: 10,
      mimeType: 'image/png',
      buffer: Buffer.alloc(10),
      ...options,
    })
  )._id;
const ENCRYPTED: UploadOptions = { encrypted: true, encryptionIv: 'AAAAAAAAAAAAAAAA' };

/** A body that mentions these files. */
const html = (...ids: string[]) =>
  `<p>text</p>${ids.map((id) => `<div data-type="image-attachment" fileid="${id}" data-file-id="${id}"></div>`).join('')}`;
let nonce = 0;
/** Opaque to the server, as ciphertext is; a new one every time. */
const cipher = (): EncryptedPayload => ({
  alg: 'A256GCM',
  iv: 'AAAAAAAAAAAAAAAA',
  ciphertext: Buffer.from(`body ${nonce++}`).toString('base64'),
});

const fileRow = async (id: string) =>
  (await db.select().from(fileAttachments).where(eq(fileAttachments.id, id)))[0] ?? null;
const isStored = (id: string) => [...objects.keys()].some((key) => key.includes(id));
const isQueued = async (id: string) => (await fileRow(id))?.deletedAt != null;
const canOpen = async (id: string) => (await getFileAttachment(id, actor)) !== null;

describe('uploads that are never saved', () => {
  it('are deleted a week later, and count towards the quota until then', async () => {
    const id = await upload();
    await days(6);
    expect(await canOpen(id)).toBe(true);
    expect(await storageUsed(db, actor)).toBe(10);

    await days(2);
    expect(await storageUsed(db, actor)).toBe(0);
    await days(2);
    expect(isStored(id)).toBe(false);
    expect(await fileRow(id)).toBeNull();
  });

  it('are let go at once when their draft is discarded', async () => {
    const id = await upload();
    await releaseFiles(actor, [id]);
    expect(await storageUsed(db, actor)).toBe(0);
    await days(2);
    expect(isStored(id)).toBe(false);
  });

  it('are kept through a discard that a save got ahead of', async () => {
    const id = await upload();
    await noteApi.create({ content: html(id) });
    await releaseFiles(actor, [id]);
    await days(30);
    expect(await canOpen(id)).toBe(true);
  });

  it('come back if their note is saved after all, within a day of letting go', async () => {
    const id = await upload();
    await releaseFiles(actor, [id]);
    advance(23 * HOUR);
    await runCron();
    await noteApi.create({ content: html(id) });
    await days(30);
    expect(await canOpen(id)).toBe(true);
  });

  it('get a week from the first sweep if they are from before uploads recorded a deadline', async () => {
    const id = await upload();
    await db.update(fileAttachments).set({ pendingUntil: null, createdAt: new Date('2025-01-01') });
    await days(6);
    expect(await canOpen(id)).toBe(true);
    await days(4);
    expect(isStored(id)).toBe(false);
  });

  it('go when the encryption profile they were encrypted for does', async () => {
    const plain = await upload();
    const encrypted = await upload(ENCRYPTED);
    await eraseEncryptionProfile(actor);
    expect(await isQueued(encrypted)).toBe(true);
    expect(await isQueued(plain)).toBe(false);
  });
});

describe('an upload that does not complete', () => {
  it('leaves nothing behind when storage refuses it', async () => {
    faults.upload = true;
    await expect(upload()).rejects.toThrow('Storage unavailable');
    expect(await storageUsed(db, actor)).toBe(0);
    await days(3);
    expect(await db.select().from(fileAttachments)).toHaveLength(0);
  });

  it('is cleaned up when the process dies right after the object was written', async () => {
    // Neither the confirmation nor the clean-up after it goes through.
    await db.execute(sql`
      create function refuse() returns trigger language plpgsql as $$ begin raise exception 'connection lost'; end $$
    `);
    await db.execute(
      sql`create trigger refuse before update on file_attachments for each row execute function refuse()`,
    );
    try {
      await expect(upload()).rejects.toThrow();
    } finally {
      await db.execute(sql`drop trigger refuse on file_attachments`);
      await db.execute(sql`drop function refuse`);
    }
    expect(objects.size).toBe(1);
    const [row] = await db.select().from(fileAttachments);
    expect(row).toMatchObject({ uploading: true, deletedAt: null });
    // Nobody was told its id, so nobody can have it.
    expect(await canOpen(row.id)).toBe(false);
    await noteApi.create({ content: html(row.id) });
    expect(await fileRow(row.id)).toMatchObject({ uploading: true, noteId: null });

    await days(3);
    expect(objects.size).toBe(0);
  });

  it('is refused when a key rotation began meanwhile, and deleted after it', async () => {
    faults.afterUpload = () => db.update(encryptionStates).set({ activeRotationId: 'rotation' });
    await expect(upload(ENCRYPTED)).rejects.toMatchObject({ code: 'ROTATION_IN_PROGRESS' });
    await days(3);
    expect(objects.size).toBe(1);

    await db.update(encryptionStates).set({ activeRotationId: null });
    await days(2);
    expect(objects.size).toBe(0);
  });

  it('is deleted if it was waiting while its account was erased', async () => {
    await eraseAccount(actor);
    const id = await upload();
    await days(2);
    expect(isStored(id)).toBe(false);
  });
});

describe('an upload with an id from the browser', () => {
  const again = (id: string) => upload({ id });

  it('is stored once, and waits a full week from the last time it was sent', async () => {
    const id = uuidv7();
    expect(await again(id)).toBe(id);
    await days(5);
    expect(await again(id)).toBe(id);
    expect(await storageUsed(db, actor)).toBe(10);
    await days(5);
    expect(await canOpen(id)).toBe(true);
    await days(4);
    expect(isStored(id)).toBe(false);
  });

  it.each([1, 8, 9, 20])('is stored anew if it was let go of (%i days on)', async (later) => {
    const id = uuidv7();
    await again(id);
    await releaseFiles(actor, [id]);
    await days(later);
    await again(id);
    await noteApi.create({ content: html(id) });
    await days(10);
    expect(await canOpen(id)).toBe(true);
    expect(isStored(id)).toBe(true);
    expect(objects.size).toBe(1);
  });

  it('leaves the file of a note alone', async () => {
    const id = uuidv7();
    await again(id);
    await noteApi.create({ content: html(id) });
    const before = await fileRow(id);
    await again(id);
    expect(await fileRow(id)).toEqual(before);
  });

  it('may arrive twice at the same time', async () => {
    const id = uuidv7();
    let first = true;
    faults.afterUpload = async () => {
      if (!first) return;
      first = false;
      await again(id);
    };
    expect(await again(id)).toBe(id);
    expect(await fileRow(id)).toMatchObject({ uploading: false, deletedAt: null });
    expect(objects.size).toBe(1);
  });

  it('is not counted twice towards the quota', async () => {
    const id = uuidv7();
    faults.upload = true;
    await expect(again(id)).rejects.toThrow('Storage unavailable');
    faults.upload = false;
    await again(id);
    expect(await storageUsed(db, actor)).toBe(10);
  });

  it('may be the same in two accounts', async () => {
    const id = uuidv7();
    await again(id);
    await db.insert(users).values({ id: 'other', displayName: 'Other' });
    actor = 'other';
    await again(id);
    expect(await db.select().from(fileAttachments).where(eq(fileAttachments.id, id))).toHaveLength(2);
    expect(objects.size).toBe(2);
  });
});

describe('attachments taken out of a note', () => {
  it('stay while a kept version mentions them, and go with that version', async () => {
    const id = await upload();
    const note = await noteApi.create({ content: html(id) });
    advance(HOUR);
    await noteApi.update({ id: note._id, content: '<p>without</p>' });
    await days(30);
    expect(await canOpen(id)).toBe(true);

    const [version] = await db.select().from(noteVersions);
    await noteApi.versions.delete({ id: note._id, versionId: version.id });
    expect(await isQueued(id)).toBe(true);
    await days(2);
    expect(isStored(id)).toBe(false);
  });

  it('go when no version was kept, because the edits were minutes apart', async () => {
    const id = await upload();
    const note = await noteApi.create({ content: '<p>1</p>' });
    advance(HOUR);
    await noteApi.update({ id: note._id, content: html(id) });
    advance(MINUTE);
    await noteApi.update({ id: note._id, content: '<p>2</p>' });
    expect(await isQueued(id)).toBe(true);
    await days(2);
    expect(isStored(id)).toBe(false);
  });

  it('go when the last version mentioning them falls out of the history', async () => {
    const id = await upload();
    const note = await noteApi.create({ content: html(id) });
    for (let edit = 0; edit < 10; edit++) {
      advance(HOUR);
      await noteApi.update({ id: note._id, content: `<p>${edit}</p>` });
    }
    expect(await isQueued(id)).toBe(false);
    advance(HOUR);
    await noteApi.update({ id: note._id, content: '<p>last</p>' });
    expect(await isQueued(id)).toBe(true);
  });

  it('come back with a restored version', async () => {
    const id = await upload(ENCRYPTED);
    const secret = await secretApi.create({ encryptedBody: cipher(), fileIds: [id] });
    advance(HOUR);
    await secretApi.update({ id: secret._id, encryptedBody: cipher(), fileIds: [] });
    const [version] = await db.select().from(secretNoteVersions);
    const restored = await secretApi.versions.restore({ id: secret._id, versionId: version.id });
    expect(restored.fileIds).toEqual([id]);
    await days(30);
    expect(await canOpen(id)).toBe(true);
  });

  it('are not brought back by changes that have nothing to do with the text', async () => {
    const id = await upload();
    const note = await noteApi.create({ content: html(id) });
    await noteApi.update({ id: note._id, content: '<p>without</p>' });
    await db.delete(noteVersions);
    await reconcileAllFiles();
    await noteApi.setColor({ id: note._id, color: 'yellow' });
    await noteApi.update({ id: note._id, title: 'New title' });
    expect(await isQueued(id)).toBe(true);
  });
});

describe('notes that go away', () => {
  it('take their files along when deleted, and bring them back when restored', async () => {
    const id = await upload();
    const note = await noteApi.create({ content: html(id) });
    await noteApi.delete({ id: note._id });
    expect(await canOpen(id)).toBe(false);
    expect(await storageUsed(db, actor)).toBe(0);

    await noteApi.restore({ id: note._id });
    expect(await canOpen(id)).toBe(true);
    await days(30);
    expect(isStored(id)).toBe(true);
  });

  it('take them for good once the time to restore has passed', async () => {
    const id = await upload();
    const note = await noteApi.create({ content: html(id) });
    await noteApi.delete({ id: note._id });
    await days(3);
    expect(objects.size).toBe(0);
    expect(await db.select().from(fileAttachments)).toHaveLength(0);
  });

  it('take them when a self-destruct timer runs out, unless it is cancelled in the last moment', async () => {
    const [kept, gone] = [await upload(), await upload()];
    const expiresAt = new Date(Date.now() + DAY);
    const first = await noteApi.create({ content: html(kept) });
    const second = await noteApi.create({ content: html(gone) });
    for (const { _id } of [first, second]) await noteApi.setMeta({ id: _id, expiresAt });
    advance(DAY + 10 * MINUTE);
    await runCron();
    expect(await isQueued(kept)).toBe(true);

    await noteApi.setMeta({ id: first._id, expiresAt: null });
    expect(await canOpen(kept)).toBe(true);
    await days(3);
    expect(isStored(kept)).toBe(true);
    expect(isStored(gone)).toBe(false);
  });

  it('take them when all notes are erased', async () => {
    const id = await upload();
    await noteApi.create({ content: html(id) });
    await eraseNotes(actor);
    expect(await isQueued(id)).toBe(true);
  });
});

describe('a file more than one note mentions', () => {
  it('outlives any one of them, and stays readable throughout', async () => {
    const id = await upload();
    const original = await noteApi.create({ content: html(id) });
    const copy = await noteApi.create({ content: html(id) });
    await noteApi.delete({ id: original._id });
    expect(await canOpen(id)).toBe(true);
    await days(3);
    expect(await canOpen(id)).toBe(true);
    expect(await fileRow(id)).toMatchObject({ noteId: copy._id });

    await noteApi.delete({ id: copy._id });
    await days(3);
    expect(isStored(id)).toBe(false);
  });

  it('is readable the moment the note it is filed under self-destructs', async () => {
    const id = await upload();
    const original = await noteApi.create({ content: html(id) });
    await noteApi.create({ content: html(id) });
    await noteApi.setMeta({ id: original._id, expiresAt: new Date(Date.now() + HOUR) });
    advance(HOUR + 1);
    expect(await canOpen(id)).toBe(true);
  });

  it('may be shared between a Secret and a Seal while it is under the vault key', async () => {
    const id = await upload(ENCRYPTED);
    const secret = await secretApi.create({ encryptedBody: cipher(), fileIds: [id] });
    await sealApi.create({ encryptedBody: cipher(), wrappedNoteKey: cipher(), fileIds: [id] });
    await secretApi.delete({ id: secret._id });
    await days(3);
    expect(await canOpen(id)).toBe(true);
  });

  it('is not shared when it is under the key of one Seal', async () => {
    const sealId = uuidv7();
    const id = await upload({ ...ENCRYPTED, keyScope: 'seal', keyNoteId: sealId });
    await sealApi.create({ id: sealId, encryptedBody: cipher(), wrappedNoteKey: cipher(), fileIds: [id] });
    await sealApi.create({ encryptedBody: cipher(), wrappedNoteKey: cipher(), fileIds: [id] });
    expect(await fileRow(id)).toMatchObject({ noteId: sealId });
    await sealApi.delete({ id: sealId });
    expect(await isQueued(id)).toBe(true);
  });
});

describe('Secrets and Seals whose attachments nobody reported', () => {
  const tiers = [
    ['secret', secretApi, secretNotes],
    ['seal', sealApi, sealNotes],
  ] as const;

  it.each(tiers)('keep every file on record for the %s, until they are', async (tier, api, table) => {
    const [used, unused] = [await upload(ENCRYPTED), await upload(ENCRYPTED)];
    const body = { encryptedBody: cipher(), ...(tier === 'seal' && { wrappedNoteKey: cipher() }) };
    const note = await api.create({ ...body, fileIds: [used, unused] });
    // As a row from before the column was added.
    await db.update(table).set({ fileIds: null });
    await days(30);
    expect(await canOpen(used)).toBe(true);
    expect(await canOpen(unused)).toBe(true);

    await api.reportFiles({ id: note._id, updatedAt: note.updatedAt, fileIds: [used], versions: [] });
    expect(await isQueued(used)).toBe(false);
    expect(await isQueued(unused)).toBe(true);
  });

  it.each(tiers)('do not take a %s saved without the list for one that mentions nothing', async (_, api) => {
    const id = await upload(ENCRYPTED);
    const note = await api.create({ encryptedBody: cipher(), fileIds: [id] });
    const saved = await api.update({ id: note._id, encryptedBody: cipher() });
    expect(saved?.fileIds).toBeNull();
    await db.delete(secretNoteVersions);
    await days(30);
    expect(await canOpen(id)).toBe(true);
  });

  it('ignore a report on a body that has been replaced since, or was reported already', async () => {
    const id = await upload(ENCRYPTED);
    const secret = await secretApi.create({ encryptedBody: cipher(), fileIds: [id] });
    await secretApi.reportFiles({ id: secret._id, updatedAt: secret.updatedAt, fileIds: [], versions: [] });
    expect((await db.select().from(secretNotes))[0].fileIds).toEqual([id]);

    advance(MINUTE);
    await secretApi.update({ id: secret._id, encryptedBody: cipher() });
    await secretApi.reportFiles({ id: secret._id, updatedAt: secret.updatedAt, fileIds: [], versions: [] });
    expect((await db.select().from(secretNotes))[0].fileIds).toBeNull();
    expect(await isQueued(id)).toBe(false);
  });

  it('keep the file while only a version is unreported', async () => {
    const id = await upload(ENCRYPTED);
    const secret = await secretApi.create({ encryptedBody: cipher(), fileIds: [id] });
    await db.update(secretNotes).set({ fileIds: null });
    advance(HOUR);
    await secretApi.update({ id: secret._id, encryptedBody: cipher(), fileIds: [] });
    expect(await isQueued(id)).toBe(false);

    const [version] = await db.select().from(secretNoteVersions);
    await secretApi.reportFiles({
      id: secret._id,
      updatedAt: secret.updatedAt,
      versions: [{ id: version.id, fileIds: [] }],
    });
    expect(await isQueued(id)).toBe(true);
  });

  it("cannot be reported on for another account's note", async () => {
    const secret = await secretApi.create({ encryptedBody: cipher() });
    actor = 'stranger';
    await expect(
      secretApi.reportFiles({ id: secret._id, updatedAt: secret.updatedAt, fileIds: [], versions: [] }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('Notes from before mentions were recorded', () => {
  it('have them read from the text, history included', async () => {
    const [head, past, neither] = [await upload(), await upload(), await upload()];
    const note = await noteApi.create({ content: html(past, neither) });
    advance(HOUR);
    await noteApi.update({ id: note._id, content: html(head) });
    await db.update(noteVersions).set({ fileIds: null, content: html(past) });
    await db.update(notes).set({ fileIds: null });

    await runCron();
    expect((await db.select().from(notes))[0].fileIds).toEqual([head]);
    expect((await db.select().from(noteVersions))[0].fileIds).toEqual([past]);
    expect(await isQueued(head)).toBe(false);
    expect(await isQueued(past)).toBe(false);
    expect(await isQueued(neither)).toBe(true);
  });
});

describe('the deletion queue', () => {
  const queueMany = async (count: number) => {
    const keys = Array.from({ length: count }, (_, index) => `uploads/owner/${index}`);
    for (const key of keys) objects.set(key, 1);
    await db.insert(fileAttachments).values(
      keys.map((s3Key) => ({
        userId: 'owner',
        s3Key,
        filename: 'a',
        size: 1,
        mimeType: 'image/png',
        deletedAt: new Date(),
      })),
    );
  };

  it('never gives up on a file, and tries less and less often', async () => {
    const id = await upload();
    await releaseFiles(actor, [id]);
    faults.delete = true;
    await days(60);
    const { deleteAttempts, lastDeleteError } = (await fileRow(id))!;
    expect(deleteAttempts).toBeGreaterThan(5);
    expect(deleteAttempts).toBeLessThan(20);
    expect(lastDeleteError).toBe('Storage unavailable');

    faults.delete = false;
    await days(8);
    expect(isStored(id)).toBe(false);
  });

  it('picks up files an earlier version had given up on', async () => {
    const id = await upload();
    await releaseFiles(actor, [id]);
    await db.update(fileAttachments).set({ deleteAttempts: 5 });
    await days(1);
    expect(isStored(id)).toBe(false);
  });

  it('empties in one run, however long it is', async () => {
    await queueMany(120);
    advance(DAY);
    expect((await runCron()).storage).toEqual({ processed: 120, deleted: 120, failed: 0, left: 0 });
    expect(objects.size).toBe(0);
  });

  it('says how much it left when the time ran out', async () => {
    await releaseFiles(actor, [await upload()]);
    advance(DAY);
    expect(await cleanupDeletedFiles(0)).toEqual({ processed: 0, deleted: 0, failed: 0, left: 1 });
  });

  it('is not held up by an account that is changing its key', async () => {
    await queueMany(60);
    await db.insert(encryptionStates).values({ userId: 'owner', activeRotationId: 'r' });
    actor = 'other';
    const theirs = await upload();
    await releaseFiles(actor, [theirs]);

    await days(1);
    expect(isStored(theirs)).toBe(false);
    expect(objects.size).toBe(60);
  });
});

describe('moving a Note to Secrets', () => {
  it('leaves behind what the note no longer mentions', async () => {
    const [used, unused] = [await upload(), await upload()];
    const note = await noteApi.create({ content: html(used, unused) });
    await noteApi.update({ id: note._id, content: html(used) });
    await db.delete(noteVersions);
    const { attachments } = await prepareNotePromotion(actor, note._id);
    expect(attachments.map((attachment) => attachment._id)).toEqual([used]);
  });

  it('includes a file that is filed under another note', async () => {
    const id = await upload();
    await noteApi.create({ content: html(id) });
    const copy = await noteApi.create({ content: html(id) });
    const { attachments } = await prepareNotePromotion(actor, copy._id);
    expect(attachments.map((attachment) => attachment._id)).toEqual([id]);
  });
});

describe('merging accounts', () => {
  beforeEach(async () => {
    await db.insert(users).values({ id: 'secondary', displayName: 'Secondary' });
    await db.insert(authIdentities).values({ userId: 'secondary', provider: 'google', providerSubject: 'subject' });
  });
  const merge = () => linkIdentity('owner', 'google', 'subject', {});

  it('is not blocked by an encrypted upload that was never saved, which goes', async () => {
    actor = 'secondary';
    const abandoned = await upload(ENCRYPTED);
    const plain = await upload();
    await noteApi.create({ content: html(plain) });

    await merge();
    actor = 'owner';
    expect(await fileRow(abandoned)).toMatchObject({ userId: 'owner', noteId: null, deletedAt: expect.any(Date) });
    await days(3);
    expect(isStored(abandoned)).toBe(false);
    expect(await canOpen(plain)).toBe(true);
  });

  it('is still blocked by one a note mentions', async () => {
    actor = 'secondary';
    await noteApi.create({ content: html(await upload(ENCRYPTED)) });
    await expect(merge()).rejects.toThrow('CONFLICT_ENCRYPTED_DATA');
  });

  it('ends the sessions of the account that is gone', async () => {
    const session = { provider: 'google', client: 'web', expiresAt: new Date(Date.now() + DAY) } as const;
    await db.insert(authSessions).values([
      { id: 'theirs', userId: 'secondary', ...session },
      { id: 'mine', userId: 'owner', ...session },
    ]);
    await merge();
    const revoked = async (id: string) =>
      (
        await db
          .select()
          .from(authSessions)
          .where(and(eq(authSessions.id, id)))
      )[0].revokedAt !== null;
    expect(await revoked('theirs')).toBe(true);
    expect(await revoked('mine')).toBe(false);
    const [state] = await db.select().from(encryptionStates).where(eq(encryptionStates.userId, 'secondary'));
    expect(state.sessionEpoch).toBe(1);
  });
});
