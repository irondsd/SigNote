import { and, eq, inArray, isNotNull, isNull, lt, lte } from 'drizzle-orm';

import { getDb } from '@/db/client';
import { sweepByOwner } from '@/db/maintenance';
import { fileAttachments, type NoteTier } from '@/db/schema';
import { NOTE_TIERS, TIER_TABLES } from '@/db/tierTables';
import { deleteFromS3 } from '@/server/storage/s3';

const DELETE_GRACE_MS = 60 * 60 * 1000;
const MAX_DELETE_ATTEMPTS = 5;

const total = <Key extends string>(results: Record<Key, number>[], key: Key) =>
  results.reduce((sum, result) => sum + result[key], 0);

/** Which of these notes still exist, whatever state they are in. */
async function existingNoteIds(userId: string, tier: NoteTier, noteIds: string[]): Promise<string[]> {
  if (noteIds.length === 0) return [];
  const { heads } = TIER_TABLES[tier];
  const rows = await getDb()
    .select({ id: heads.id })
    .from(heads)
    .where(and(eq(heads.userId, userId), inArray(heads.id, noteIds)));
  return rows.map((row) => row.id);
}

/**
 * Find live file attachments whose linked note no longer exists in the
 * corresponding tier table (typically because the note self-destructed and
 * the cleanup cron removed it) and soft-delete them. The regular
 * `cleanupDeletedFiles` pass will then remove them from S3.
 */
export async function cleanupOrphanedFiles(batchSize = 500) {
  const linked = and(
    isNull(fileAttachments.deletedAt),
    isNotNull(fileAttachments.noteId),
    isNotNull(fileAttachments.noteTier),
  );
  const candidates = await getDb()
    .select({ id: fileAttachments.id, userId: fileAttachments.userId })
    .from(fileAttachments)
    .where(linked)
    .limit(batchSize);

  const results = await sweepByOwner(candidates, async (userId, files) => {
    const db = getDb();
    const ids = files.map((file) => file.id);
    const current = await db
      .select({ id: fileAttachments.id, noteId: fileAttachments.noteId, noteTier: fileAttachments.noteTier })
      .from(fileAttachments)
      .where(and(inArray(fileAttachments.id, ids), eq(fileAttachments.userId, userId), linked));

    const orphanIds: string[] = [];
    for (const tier of NOTE_TIERS) {
      const ofTier = current.flatMap(({ id, noteId, noteTier }) =>
        noteTier === tier && noteId ? [{ id, noteId }] : [],
      );
      const noteIds = [...new Set(ofTier.map((file) => file.noteId))];
      const existing = new Set(await existingNoteIds(userId, tier, noteIds));
      orphanIds.push(...ofTier.filter((file) => !existing.has(file.noteId)).map((file) => file.id));
    }

    if (orphanIds.length > 0) {
      await db
        .update(fileAttachments)
        .set({ deletedAt: new Date() })
        .where(
          and(
            inArray(fileAttachments.id, orphanIds),
            eq(fileAttachments.userId, userId),
            isNull(fileAttachments.deletedAt),
          ),
        );
    }
    return { scanned: current.length, orphaned: orphanIds.length };
  });

  return { scanned: total(results, 'scanned'), orphaned: total(results, 'orphaned') };
}

/** Removes the stored objects of files soft-deleted a while ago, retrying failures on later runs. */
export async function cleanupDeletedFiles(batchSize = 50) {
  const due = and(
    lte(fileAttachments.deletedAt, new Date(Date.now() - DELETE_GRACE_MS)),
    isNull(fileAttachments.storageDeletedAt),
    lt(fileAttachments.deleteAttempts, MAX_DELETE_ATTEMPTS),
  );
  const candidates = await getDb()
    .select({ id: fileAttachments.id, userId: fileAttachments.userId })
    .from(fileAttachments)
    .where(due)
    .limit(batchSize);

  const results = await sweepByOwner(candidates, async (userId, files) => {
    const db = getDb();
    const counts = { processed: 0, deleted: 0, failed: 0 };
    for (const { id } of files) {
      const thisFile = and(eq(fileAttachments.id, id), eq(fileAttachments.userId, userId));
      // Re-select after acquiring the fence. A candidate chosen before begin
      // may have become active/referenced during the scan.
      const [file] = await db.select().from(fileAttachments).where(and(thisFile, due)).limit(1);
      if (!file) continue;
      counts.processed++;
      try {
        // The account fence remains held during physical deletion, so a
        // rotation cannot inventory the object while it is being removed.
        await deleteFromS3(file.s3Key);
        await db
          .update(fileAttachments)
          .set({ storageDeletedAt: new Date() })
          .where(and(thisFile, isNull(fileAttachments.storageDeletedAt)));
        counts.deleted++;
      } catch (err) {
        await db
          .update(fileAttachments)
          .set({
            deleteAttempts: file.deleteAttempts + 1,
            lastDeleteError: err instanceof Error ? err.message : String(err),
          })
          .where(thisFile);
        counts.failed++;
      }
    }
    return counts;
  });

  return {
    processed: total(results, 'processed'),
    deleted: total(results, 'deleted'),
    failed: total(results, 'failed'),
  };
}
