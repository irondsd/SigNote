import { and, eq, inArray, isNotNull, lt, or } from 'drizzle-orm';

import { OTP_TOMBSTONE_RETENTION_MS, SYNC_HISTORY_RETENTION_MS } from '@/config/constants';
import { leaveTombstones, nextRev } from '@/db/changes';
import { getDb } from '@/db/client';
import { sweepByOwner } from '@/db/maintenance';
import {
  authNonces,
  authSessions,
  desktopAuthAttempts,
  emailSignInCodes,
  fileAttachments,
  otpRecords,
  passkeyChallenges,
  type NoteTier,
} from '@/db/schema';
import { TIER_TABLES } from '@/db/tierTables';
import { SESSION_LIFETIME_MS } from './authSessions';
import { purgeOtpTombstones } from './otpRecords';
import { purgeSyncHistory } from './sync';

const GRACE_MS = 3600_000;

const ids = (rows: { id: string }[]) => rows.map((row) => row.id);
const sum = (counts: number[]) => counts.reduce((total, count) => total + count, 0);

/**
 * Notes soft-deleted or self-destructed before `cutoff`. Deleting the head
 * cascades to its versions and tag links; that it existed stays known for a
 * while, for devices that were away.
 */
async function purgeNotes(tier: NoteTier, cutoff: Date): Promise<number> {
  const { heads } = TIER_TABLES[tier];
  const due = or(lt(heads.deletedAt, cutoff), lt(heads.expiresAt, cutoff));
  const candidates = await getDb().select({ id: heads.id, userId: heads.userId }).from(heads).where(due);

  // `due` is repeated under the account fence. Rows that became eligible after
  // the scan are safe to leave for the next pass; rows that are part of a newly
  // active rotation are never deleted here.
  const removed = await sweepByOwner(candidates, async (userId, rows) => {
    const db = getDb();
    const deleted = await db
      .delete(heads)
      .where(and(eq(heads.userId, userId), inArray(heads.id, ids(rows)), due))
      .returning({ id: heads.id, expiresAt: heads.expiresAt });
    if (deleted.length > 0) {
      // Whatever else happened to it, a note whose time was up must not come back.
      const now = new Date();
      const gone = deleted.map(({ id, expiresAt }) => ({
        id,
        reason: expiresAt && expiresAt <= now ? ('expired' as const) : ('deleted' as const),
      }));
      await leaveTombstones(db, userId, tier, gone, await nextRev(db, userId));
    }
    return deleted.length;
  });
  return sum(removed);
}

/**
 * Authenticator tombstones, on their own 30-day clock rather than the note
 * sweep's one hour: a tombstone is what tells a device that has been offline
 * that a credential was deleted, so purging one early lets that device
 * resurrect it from its local cache on the next full-snapshot sync.
 */
async function purgeAuthenticators(cutoff: Date): Promise<number> {
  const owners = await getDb()
    .selectDistinct({ userId: otpRecords.userId })
    .from(otpRecords)
    .where(lt(otpRecords.deletedAt, cutoff));
  return sum(await sweepByOwner(owners, (userId) => purgeOtpTombstones(cutoff, userId)));
}

/** Attachment rows whose S3 object was removed before `cutoff`. */
async function purgeFileRows(cutoff: Date): Promise<number> {
  const due = and(isNotNull(fileAttachments.storageDeletedAt), lt(fileAttachments.storageDeletedAt, cutoff));
  const candidates = await getDb()
    .select({ id: fileAttachments.id, userId: fileAttachments.userId })
    .from(fileAttachments)
    .where(due);
  const removed = await sweepByOwner(candidates, async (userId, rows) => {
    const deleted = await getDb()
      .delete(fileAttachments)
      .where(and(eq(fileAttachments.userId, userId), inArray(fileAttachments.id, ids(rows)), due))
      .returning({ id: fileAttachments.id });
    return deleted.length;
  });
  return sum(removed);
}

/**
 * Row expiry sweep — Postgres has no TTL index, so this stands in for one.
 * Returns how many rows went from each table.
 *
 * Nothing here is load-bearing for correctness — every read path already
 * filters on `deletedAt` / `expiresAt` / `revokedAt`, so an expired row is
 * invisible whether or not it has been reaped. Attachments don't wait for it
 * either: a deleted or expired note no longer counts as mentioning them.
 */
export async function cleanupExpiredRows() {
  const db = getDb();
  const now = new Date();
  const ago = (ms: number) => new Date(now.getTime() - ms);
  const cutoff = ago(GRACE_MS);

  return {
    notes: await purgeNotes('note', cutoff),
    secretNotes: await purgeNotes('secret', cutoff),
    sealNotes: await purgeNotes('seal', cutoff),

    // Auth rows expire with no grace.
    authNonces: (
      await db.delete(authNonces).where(lt(authNonces.expiresAt, now)).returning({ nonce: authNonces.nonce })
    ).length,
    // …except auth sessions, which are also the tombstone that makes a revocation
    // stick. `authenticateRequest` lazily creates a row for any sid it has never
    // seen, so deleting a revoked row the moment it expires hands the still-held
    // JWT a brand-new, un-revoked session. One JWT lifetime of grace outlives
    // every token that could still name the row.
    authSessions: (
      await db
        .delete(authSessions)
        .where(lt(authSessions.expiresAt, ago(SESSION_LIFETIME_MS)))
        .returning({ id: authSessions.id })
    ).length,
    emailSignInCodes: (
      await db
        .delete(emailSignInCodes)
        .where(lt(emailSignInCodes.expiresAt, now))
        .returning({ id: emailSignInCodes.id })
    ).length,
    passkeyChallenges: (
      await db
        .delete(passkeyChallenges)
        .where(lt(passkeyChallenges.expiresAt, now))
        .returning({ challenge: passkeyChallenges.challenge })
    ).length,
    desktopAuthAttempts: (
      await db
        .delete(desktopAuthAttempts)
        .where(lt(desktopAuthAttempts.expiresAt, now))
        .returning({ id: desktopAuthAttempts.attemptId })
    ).length,

    otpRecords: await purgeAuthenticators(ago(OTP_TOMBSTONE_RETENTION_MS)),
    fileAttachments: await purgeFileRows(cutoff),
    ...(await purgeSyncHistory(ago(SYNC_HISTORY_RETENTION_MS))),
  };
}
