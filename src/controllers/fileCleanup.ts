import { and, asc, eq, exists, inArray, isNotNull, isNull, lte, not, or, sql } from 'drizzle-orm';

import { FILE_DELETE_GRACE_MS } from '@/config/fileConstants';
import { getDb, type Db } from '@/db/client';
import { sweepByOwner } from '@/db/maintenance';
import { encryptionStates, fileAttachments } from '@/db/schema';
import { deleteFromS3 } from '@/server/storage/s3';
import { chunks } from '@/utils/collections';

const HOUR_MS = 60 * 60 * 1000;
const MAX_RETRY_DELAY_MS = 7 * 24 * HOUR_MS;
/** Files per account transaction: the account is locked while their objects are deleted. */
const FILES_PER_LOCK = 50;
const PARALLEL_DELETES = 10;

/** Doubles with every failure, up to a week. There is no last attempt: giving up would leave the object for good. */
const retryDelay = (attempts: number) => Math.min(HOUR_MS * 2 ** Math.min(attempts, 10), MAX_RETRY_DELAY_MS);

function due(db: Db, now: Date) {
  const changingKey = db
    .select({ id: encryptionStates.userId })
    .from(encryptionStates)
    .where(and(eq(encryptionStates.userId, fileAttachments.userId), isNotNull(encryptionStates.activeRotationId)));
  return and(
    lte(fileAttachments.deletedAt, new Date(now.getTime() - FILE_DELETE_GRACE_MS)),
    isNull(fileAttachments.storageDeletedAt),
    or(isNull(fileAttachments.nextDeleteAt), lte(fileAttachments.nextDeleteAt, now)),
    // Left out here and not just skipped, or their files would fill every batch.
    not(exists(changingKey)),
  );
}

/** Deletes one account's due files. The caller holds its fence, so a rotation cannot pick up an object as it goes. */
async function deleteObjects(userId: string, ids: string[], now: Date) {
  const db = getDb();
  const ownFiles = (fileIds: string[]) => and(eq(fileAttachments.userId, userId), inArray(fileAttachments.id, fileIds));
  // Selected again under the fence: a note may have taken a file back since the scan.
  const files = await db
    .select()
    .from(fileAttachments)
    .where(and(ownFiles(ids), due(db, now)));

  const deleted: string[] = [];
  const failures: { file: (typeof files)[number]; error: unknown }[] = [];
  for (const batch of chunks(files, PARALLEL_DELETES)) {
    await Promise.all(
      batch.map((file) =>
        deleteFromS3(file.s3Key).then(
          () => deleted.push(file.id),
          (error: unknown) => failures.push({ file, error }),
        ),
      ),
    );
  }

  if (deleted.length > 0) {
    await db.update(fileAttachments).set({ storageDeletedAt: new Date() }).where(ownFiles(deleted));
  }
  for (const { file, error } of failures) {
    const deleteAttempts = file.deleteAttempts + 1;
    const lastDeleteError = error instanceof Error ? error.message : String(error);
    console.error('[files delete]', { userId, fileId: file.id, deleteAttempts, lastDeleteError });
    await db
      .update(fileAttachments)
      .set({ deleteAttempts, lastDeleteError, nextDeleteAt: new Date(now.getTime() + retryDelay(file.deleteAttempts)) })
      .where(ownFiles([file.id]));
  }
  return { processed: files.length, deleted: deleted.length, failed: failures.length };
}

/**
 * Removes the stored objects of files that have been in the deletion queue for
 * the grace period, oldest first, until the queue is empty or the time is up.
 * A failed delete is tried again on a later run.
 */
export async function cleanupDeletedFiles(budgetMs = 60_000) {
  const now = new Date();
  const deadline = Date.now() + budgetMs;
  const total = { processed: 0, deleted: 0, failed: 0 };
  while (Date.now() < deadline) {
    const db = getDb();
    const candidates = await db
      .select({ id: fileAttachments.id, userId: fileAttachments.userId })
      .from(fileAttachments)
      .where(due(db, now))
      .orderBy(asc(fileAttachments.deletedAt))
      .limit(FILES_PER_LOCK);
    if (candidates.length === 0) break;

    const results = await sweepByOwner(candidates, (userId, files) =>
      deleteObjects(
        userId,
        files.map((file) => file.id),
        now,
      ),
    );
    const processed = results.reduce((sum, result) => sum + result.processed, 0);
    for (const result of results) {
      total.processed += result.processed;
      total.deleted += result.deleted;
      total.failed += result.failed;
    }
    // Every candidate was taken back or fenced off in the meantime. The next run looks again.
    if (processed === 0) break;
  }
  const [{ left }] = await getDb()
    .select({ left: sql<number>`count(*)::int` })
    .from(fileAttachments)
    .where(due(getDb(), now));
  return { ...total, left };
}
