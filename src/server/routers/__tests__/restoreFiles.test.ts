import { and, eq, isNull, sql } from 'drizzle-orm';

import { deleteFileAttachment, storageUsed } from '@/controllers/files';
import type { Db } from '@/db/client';
import { fileAttachments, type NoteTier } from '@/db/schema';
import { TIER_TABLES } from '@/db/tierTables';
import { resetTestDb, setupTestDb, teardownTestDb } from '@/test/db';
import { notesRouter } from '../notes';
import { sealsRouter } from '../seals';
import { secretsRouter } from '../secrets';

const userId = 'restore-user';

jest.mock('@/server/auth/routeAuth', () => ({
  ...jest.requireActual('@/server/auth/routeAuth'),
  authenticateRequest: async () => ({ userId: 'restore-user', sid: 'sid', provider: 'siwe' }),
}));

const ctx = { req: new Request('http://localhost/api/trpc') } as never;

const TIERS: [NoteTier, Pick<ReturnType<typeof notesRouter.createCaller>, 'delete' | 'restore'>][] = [
  ['note', notesRouter.createCaller(ctx)],
  ['secret', secretsRouter.createCaller(ctx) as never],
  ['seal', sealsRouter.createCaller(ctx) as never],
];

let db: Db;

beforeAll(async () => {
  db = await setupTestDb();
});
afterAll(teardownTestDb);
beforeEach(() => resetTestDb(db));

/** Separate requests are never in the same millisecond; back-to-back test calls could be. */
const laterRequest = () => new Promise((resolve) => setTimeout(resolve, 5));

describe.each(TIERS)('deleting and restoring a %s with attachments', (tier, api) => {
  const { heads } = TIER_TABLES[tier];

  const seedNote = async () => {
    const [note] = await db
      .insert(heads)
      .values({ userId, title: 't', position: 1, fileIds: [] })
      .returning({ id: heads.id });
    return note.id;
  };
  /** A file filed under the note but not mentioned in it: it was taken out of the text. */
  const seedRemoved = async (noteId: string, filename = 'removed') => {
    const [file] = await db
      .insert(fileAttachments)
      .values({ userId, noteId, noteTier: tier, s3Key: filename, filename, size: 10, mimeType: 'image/png' })
      .returning({ id: fileAttachments.id });
    return file.id;
  };
  const seedFile = async (noteId: string, filename: string) => {
    const id = await seedRemoved(noteId, filename);
    await db
      .update(heads)
      .set({ fileIds: sql`array_append(${heads.fileIds}, ${id})` })
      .where(eq(heads.id, noteId));
    return id;
  };
  const noteDeletedAt = async (id: string) => {
    const [note] = await db.select({ deletedAt: heads.deletedAt }).from(heads).where(eq(heads.id, id));
    return note.deletedAt;
  };
  const liveFiles = async (noteId: string) => {
    const rows = await db
      .select({ filename: fileAttachments.filename })
      .from(fileAttachments)
      .where(and(eq(fileAttachments.noteId, noteId), isNull(fileAttachments.deletedAt)));
    return rows.map((row) => row.filename).sort();
  };

  it('brings back the files deleted with the note, but not one removed from it earlier', async () => {
    const id = await seedNote();
    await seedFile(id, 'a');
    await seedFile(id, 'b');
    const removed = await seedRemoved(id);
    await deleteFileAttachment(removed, userId);
    await laterRequest();

    await api.delete({ id });
    expect(await noteDeletedAt(id)).toBeInstanceOf(Date);
    expect(await liveFiles(id)).toEqual([]);

    await api.restore({ id });
    expect(await noteDeletedAt(id)).toBeNull();
    expect(await liveFiles(id)).toEqual(['a', 'b']);
    expect(await storageUsed(db, userId)).toBe(20);
  });

  it('restores the note without a file whose stored object is gone', async () => {
    const id = await seedNote();
    await seedFile(id, 'kept');
    const purged = await seedFile(id, 'purged');
    await api.delete({ id });
    await db.update(fileAttachments).set({ storageDeletedAt: new Date() }).where(eq(fileAttachments.id, purged));

    await expect(api.restore({ id })).resolves.toMatchObject({ _id: id, deletedAt: null });
    expect(await liveFiles(id)).toEqual(['kept']);
  });

  it('still restores the files when the note was deleted twice', async () => {
    const id = await seedNote();
    await seedFile(id, 'a');
    await api.delete({ id });
    const deletedAt = await noteDeletedAt(id);
    await laterRequest();

    await expect(api.delete({ id })).resolves.toEqual({ success: true });
    expect(await noteDeletedAt(id)).toEqual(deletedAt);

    await api.restore({ id });
    expect(await liveFiles(id)).toEqual(['a']);
  });

  it('changes no files when the note is not deleted', async () => {
    const id = await seedNote();
    await seedFile(id, 'a');
    await deleteFileAttachment(await seedRemoved(id), userId);

    await expect(api.restore({ id })).resolves.toMatchObject({ _id: id, deletedAt: null });
    expect(await liveFiles(id)).toEqual(['a']);
  });

  it('restores files stamped slightly after their note, as older deletions were', async () => {
    const id = await seedNote();
    const file = await seedFile(id, 'a');
    const deletedAt = new Date();
    await db.update(heads).set({ deletedAt }).where(eq(heads.id, id));
    await db
      .update(fileAttachments)
      .set({ deletedAt: new Date(deletedAt.getTime() + 3) })
      .where(eq(fileAttachments.id, file));

    await api.restore({ id });
    expect(await liveFiles(id)).toEqual(['a']);
  });
});
