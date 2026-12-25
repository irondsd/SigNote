import type { Db } from '@/db/client';
import { fileAttachments, sealNotes, secretNotes, secretNoteVersions } from '@/db/schema';
import { resetTestDb, setupTestDb, teardownTestDb } from '@/test/db';
import { ROTATION_LIMITS } from '../contracts';
import { captureInventory } from '../inventory';

/** Which attachments a rotation re-encrypts, and under which key. */

const userId = 'inventory-user';
const payload = { alg: 'A256GCM' as const, iv: 'AAAAAAAAAAAAAAAA', ciphertext: Buffer.alloc(32).toString('base64') };

let db: Db;
beforeAll(async () => {
  db = await setupTestDb();
});
afterAll(teardownTestDb);
beforeEach(async () => {
  await resetTestDb(db);
  await db
    .insert(secretNotes)
    .values({ id: 'secret', userId, title: 't', position: 1, encryptedBody: payload, fileIds: [] });
  await seedSeal('seal', ['file']);
});

const seedSeal = (id: string, fileIds: string[] | null) =>
  db
    .insert(sealNotes)
    .values({ id, userId, title: 't', position: 1, encryptedBody: payload, wrappedNoteKey: payload, fileIds });
const seedFile = (values: Partial<typeof fileAttachments.$inferInsert> = {}) =>
  db.insert(fileAttachments).values({
    id: 'file',
    userId,
    noteId: 'seal',
    noteTier: 'seal',
    s3Key: 'key',
    filename: 'a.bin',
    size: 64,
    mimeType: 'application/octet-stream',
    encrypted: true,
    encryptionIv: 'AAAAAAAAAAAAAAAA',
    ...values,
  });
const underSeal = (keyNoteId: string) => ({ keyScope: 'seal' as const, keyNoteId });
const fileKinds = async () =>
  (await captureInventory(db, userId, ROTATION_LIMITS)).entries
    .filter((entry) => entry.resourceId === 'file')
    .map((entry) => entry.kind);

it("moves a vault-keyed file to its Seal's own key when nothing else uses it", async () => {
  await seedFile();
  expect(await fileKinds()).toEqual(['seal-file']);
});

it('leaves it on the vault key when another note mentions it too', async () => {
  await seedFile();
  await seedSeal('copy', ['file']);
  expect(await fileKinds()).toEqual(['file']);
});

it('leaves it on the vault key while a body nobody has reported on might mention it', async () => {
  await seedFile();
  await db
    .insert(secretNoteVersions)
    .values({ userId, noteId: 'secret', title: 't', encryptedBody: payload, fileIds: null });
  expect(await fileKinds()).toEqual(['file']);
});

it('re-encrypts a queued file that restoring its note would bring back', async () => {
  await seedFile({ ...underSeal('seal'), deletedAt: new Date() });
  expect(await fileKinds()).toEqual(['seal-file']);
});

it.each([
  ['an upload in flight', { noteId: null, noteTier: null, uploading: true }],
  ['a queued file that was never in a note', { noteId: null, noteTier: null, deletedAt: new Date() }],
  ['a queued file whose Seal is gone', { ...underSeal('gone'), noteId: 'gone', deletedAt: new Date() }],
  ['a file whose object is gone', { storageDeletedAt: new Date() }],
])('leaves out %s', async (_, values) => {
  await seedFile(values);
  expect(await fileKinds()).toEqual([]);
});
