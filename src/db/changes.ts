import { eq, sql } from 'drizzle-orm';

import { chunks } from '@/utils/collections';
import type { Db } from './client';
import { encryptionStates, syncTombstones, type GoneReason, type SyncKind } from './schema';

/**
 * Change numbers. Whatever a device shows has to be written with a new `rev`,
 * and whatever is physically removed has to leave a tombstone or raise the
 * floor; otherwise other devices never hear of it. `sync.test.ts` and
 * `sync.random.test.ts` hold every way of changing notes to that.
 *
 * Attachment bookkeeping (`file_ids`) is not something a device shows, and does
 * not count.
 */

const raise = async (db: Db, userId: string, floor: boolean): Promise<number> => {
  const next = sql`${encryptionStates.changeSeq} + 1`;
  const [state] = await db
    .update(encryptionStates)
    .set({ changeSeq: next, ...(floor && { syncFloor: next }) })
    .where(eq(encryptionStates.userId, userId))
    .returning({ rev: encryptionStates.changeSeq });
  // Taking the account's lock creates the row, so this is a write without the lock.
  if (!state) throw new Error('A change number was asked for outside the account lock');
  return state.rev;
};

/** The number for a change being written now, in the caller's transaction. */
export const nextRev = (db: Db, userId: string): Promise<number> => raise(db, userId, false);

/**
 * For changes that go through a whole account, such as erasing a tier or
 * replacing its keys: every device downloads everything again.
 */
export async function raiseSyncFloor(db: Db, userId: string): Promise<void> {
  await raise(db, userId, true);
}

// Rows per INSERT, well below Postgres's limit of parameters.
const ROW_BATCH = 1_000;

/** Remembers that rows are gone, under the number of the change that removed them. */
export async function leaveTombstones(
  db: Db,
  userId: string,
  kind: SyncKind,
  gone: { id: string; reason: GoneReason }[],
  rev: number,
): Promise<void> {
  for (const rows of chunks(gone, ROW_BATCH)) {
    await db
      .insert(syncTombstones)
      .values(rows.map((row) => ({ userId, kind, rev, ...row })))
      // An id that was brought back can go a second time.
      .onConflictDoUpdate({
        target: [syncTombstones.userId, syncTombstones.kind, syncTombstones.id],
        set: { rev, reason: sql`excluded.reason`, createdAt: new Date() },
      });
  }
}
