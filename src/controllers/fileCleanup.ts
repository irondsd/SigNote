import { and, eq, inArray, isNotNull, isNull, lt, lte, notExists, or } from 'drizzle-orm';

import { getDb, type Db } from '@/db/client';
import { sweepByOwner } from '@/db/maintenance';
import { fileAttachments } from '@/db/schema';
import { NOTE_TIERS, TIER_TABLES } from '@/db/tierTables';
import { deleteFromS3 } from '@/server/storage/s3';

const DELETE_GRACE_MS = 60 * 60 * 1000;
const MAX_DELETE_ATTEMPTS = 5;

const total = <Key extends string>(results: Record<Key, number>[], key: Key) =>
  results.reduce((sum, result) => sum + result[key], 0);

/**
 * Live, linked files whose note row is physically gone from its tier's table.
 * A note that is soft-deleted or expired but not yet purged still counts as
 * there. Note ids are unique per account, so the owner is part of the match.
 */
function orphaned(db: Db) {
  return and(
    isNull(fileAttachments.deletedAt),
    isNotNull(fileAttachments.noteId),
    or(
      ...NOTE_TIERS.map((tier) => {
        const { heads } = TIER_TABLES[tier];
        const parent = db
          .select({ id: heads.id })
          .from(heads)
          .where(and(eq(heads.userId, fileAttachments.userId), eq(heads.id, fileAttachments.noteId)));
        return and(eq(fileAttachments.noteTier, tier), notExists(parent));
      }),
    ),
  );
}

/**
 * Find live file attachments whose linked note no longer exists in the
 * corresponding tier table (typically because the note self-destructed and
 * the cleanup cron removed it) and soft-delete them. The regular
 * `cleanupDeletedFiles` pass will then remove them from S3.
 *
 * `batchSize` limits orphans, not files looked at; any beyond it are left for
 * the next run. `scanned` counts the orphans picked up, `orphaned` those still
 * orphaned once their account's fence was held.
 */
export async function cleanupOrphanedFiles(batchSize = 500) {
  const db = getDb();
  const candidates = await db
    .select({ id: fileAttachments.id, userId: fileAttachments.userId })
    .from(fileAttachments)
    .where(orphaned(db))
    .limit(batchSize);

  const results = await sweepByOwner(candidates, async (userId, files) => {
    const fenced = getDb();
    const ids = files.map((file) => file.id);
    const deleted = await fenced
      .update(fileAttachments)
      .set({ deletedAt: new Date() })
      .where(and(eq(fileAttachments.userId, userId), inArray(fileAttachments.id, ids), orphaned(fenced)))
      .returning({ id: fileAttachments.id });
    return { scanned: files.length, orphaned: deleted.length };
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
