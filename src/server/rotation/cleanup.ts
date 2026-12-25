import { and, asc, eq, inArray, isNull, lte, sql } from 'drizzle-orm';

import { getDb } from '@/db/client';
import { withAccountLock } from '@/db/encryptionState';
import { encryptionRotations, fileAttachments, rotationCleanup, rotationItems, users } from '@/db/schema';
import { terminal, type RotationContext, type RotationOperations } from './operation';

/** Expiring abandoned rotations, and deleting the objects that finished ones leave behind. */
export function createRotationCleanup({ storage, limits, now }: RotationContext, { owned, abort }: RotationOperations) {
  /**
   * One pass over due cleanup tasks, deleting each object under the same
   * account fence every other writer takes.
   *
   * Shared by the scheduled sweep and by the per-account reclaim `begin` runs,
   * which is what keeps a once-a-day schedule from stranding an account: the
   * reservation a cancelled attempt charged is only released when its objects
   * are actually gone, so an account has to be able to reclaim its own.
   *
   * `pendingOnly` is that distinction. A tombstone re-check releases nothing —
   * its bytes were credited the first time — so the reclaim skips them and
   * pays for no S3 round trip it does not need.
   */
  async function drainCleanup(options: { userId?: string; pendingOnly?: boolean; limit: number }) {
    const due = await getDb()
      .select()
      .from(rotationCleanup)
      .where(
        and(
          lte(rotationCleanup.notBefore, now()),
          ...(options.userId ? [eq(rotationCleanup.userId, options.userId)] : []),
          ...(options.pendingOnly ? [isNull(rotationCleanup.completedAt)] : []),
        ),
      )
      // Pending work first: a re-check of an already-deleted key must never
      // displace an object that has never been deleted. ASC alone would sort
      // the pending rows (null `completedAt`) last.
      .orderBy(sql`${rotationCleanup.completedAt} asc nulls first`, asc(rotationCleanup.notBefore))
      .limit(options.limit);
    let removed = 0;
    for (const candidate of due)
      await withAccountLock(candidate.userId, async (db) => {
        const [task] = await db.select().from(rotationCleanup).where(eq(rotationCleanup.id, candidate.id));
        if (!task || task.notBefore > now()) return;
        const [active] = await db
          .select({ id: fileAttachments.id })
          .from(fileAttachments)
          .where(eq(fileAttachments.s3Key, task.objectKey))
          .limit(1);
        const [staged] = await db
          .select({ id: rotationItems.resourceId })
          .from(rotationItems)
          .where(
            and(
              eq(rotationItems.operationId, task.operationId),
              sql`${rotationItems.fileGrant}->>'key' = ${task.objectKey}`,
            ),
          )
          .limit(1);
        const op = await owned(db, { userId: task.userId, sid: '' }, task.operationId);
        if (active || (!terminal(op) && staged)) return;
        try {
          // Cleanup holds the same account fence while deleting one object.
          // Activation itself never performs S3 operations in its transaction.
          await storage.removeKey(task.objectKey);
          await db
            .update(rotationCleanup)
            .set({
              completedAt: task.completedAt ?? now(),
              lastSweptAt: now(),
              attempts: task.attempts + 1,
              lastError: null,
              // A PUT begun before expiry may finish after deletion. Durable
              // tombstones are reaped again so such late objects cannot become
              // permanent orphans; the row is dropped once the last grant that
              // could recreate the key is long gone (`cleanupTombstoneMs`).
              // Active pointers are always rechecked.
              notBefore: new Date(now().getTime() + limits.cleanupResweepMs),
            })
            .where(eq(rotationCleanup.id, task.id));
          if (!task.completedAt && task.reservedBytes)
            await db
              .update(encryptionRotations)
              .set({ reservedFileBytes: Math.max(0, op.reservedFileBytes - task.reservedBytes) })
              .where(eq(encryptionRotations.id, op.id));
          removed++;
        } catch {
          await db
            .update(rotationCleanup)
            .set({
              attempts: task.attempts + 1,
              lastError: 'OBJECT_DELETE_FAILED',
              notBefore: new Date(now().getTime() + Math.min(3600_000, 1000 * 2 ** Math.min(task.attempts, 12))),
            })
            .where(eq(rotationCleanup.id, task.id));
        }
      });
    return removed;
  }
  async function expire() {
    const due = await getDb()
      .select({ id: encryptionRotations.id, userId: encryptionRotations.userId })
      .from(encryptionRotations)
      .where(
        and(
          inArray(encryptionRotations.phase, ['preparing', 'migrating', 'ready']),
          lte(encryptionRotations.expiresAt, now()),
        ),
      )
      .limit(100);
    let expired = 0;
    for (const candidate of due)
      await withAccountLock(candidate.userId, async (db) => {
        const op = await owned(db, { userId: candidate.userId, sid: '' }, candidate.id);
        if (!terminal(op) && op.expiresAt <= now()) {
          await abort(db, op);
          expired++;
        }
      });
    return expired;
  }
  async function cleanup(limit = limits.cleanupBatch) {
    await expire();
    // Retire tombstones whose re-check window has closed. Without this the
    // `due` query returns every object this deployment has ever deleted, one
    // rotation's worth of them is enough to consume a whole sweep's budget
    // from then on, and real deletes — which are what release an account's
    // temporary-storage reservation — stop happening.
    //
    // The window closing is not on its own enough: age is measured from the
    // first delete, but what makes retirement safe is a *sweep* that found
    // the key gone after the last grant that could recreate it had expired.
    // If the schedule skips the whole window — a paused cron, a deployment
    // gap — a late PUT that landed after the first delete is still there,
    // and dropping the row here would leak it with nothing left pointing at
    // it. So retire only what `last_swept_at` says was re-checked at or past
    // the end of the window; anything else stays until a sweep confirms it,
    // which the drain below does.
    await getDb()
      .delete(rotationCleanup)
      .where(
        and(
          lte(rotationCleanup.completedAt, new Date(now().getTime() - limits.cleanupTombstoneMs)),
          // NULL `last_swept_at` (a row written before the column existed)
          // fails this comparison, so it is re-checked once rather than dropped.
          sql`${rotationCleanup.lastSweptAt} >= ${rotationCleanup.completedAt} + make_interval(secs => ${limits.cleanupTombstoneMs / 1000})`,
        ),
      );
    const removed = await drainCleanup({ limit });
    const finished = await getDb()
      .select()
      .from(encryptionRotations)
      .where(
        and(
          eq(encryptionRotations.phase, 'committed'),
          sql`not exists (select 1 from ${rotationCleanup} where ${rotationCleanup.operationId} = ${encryptionRotations.id} and ${rotationCleanup.completedAt} is null)`,
        ),
      )
      .limit(100);
    for (const candidate of finished)
      await withAccountLock(candidate.userId, async (db) => {
        const op = await owned(db, { userId: candidate.userId, sid: '' }, candidate.id);
        if (!terminal(op)) return;
        const pending = await db
          .select({ id: rotationCleanup.id })
          .from(rotationCleanup)
          .where(and(eq(rotationCleanup.operationId, op.id), isNull(rotationCleanup.completedAt)))
          .limit(1);
        if (!pending.length) {
          await db.delete(rotationItems).where(eq(rotationItems.operationId, op.id));
          if (op.phase === 'committed')
            await db.update(encryptionRotations).set({ phase: 'cleaned' }).where(eq(encryptionRotations.id, op.id));
        }
      });
    // An erased account leaves its drained operations behind: `eraseAccount`
    // drops the staged ciphertext immediately but cannot delete an operation
    // whose objects are still queued, because `rotation_cleanup` cascades from
    // it. Retire those rows once the queue is empty, so erasure completes on
    // its own instead of leaving a permanent metadata trail.
    await getDb()
      .delete(encryptionRotations)
      .where(
        and(
          inArray(encryptionRotations.phase, ['committed', 'cleaned', 'aborted']),
          sql`not exists (select 1 from ${rotationCleanup} where ${rotationCleanup.operationId} = ${encryptionRotations.id})`,
          sql`not exists (select 1 from ${users} where ${users.id} = ${encryptionRotations.userId})`,
        ),
      );
    return { removed };
  }
  return { drainCleanup, expire, cleanup };
}
