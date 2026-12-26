import { and, eq, gt, gte, inArray, lt, max, sql } from 'drizzle-orm';
import { unionAll } from 'drizzle-orm/pg-core';

import { getDb, type Db } from '@/db/client';
import { withVaultRead, type EncryptionState } from '@/db/encryptionState';
import { sweepByOwner } from '@/db/maintenance';
import {
  encryptionStates,
  notes,
  sealNotes,
  secretNotes,
  syncReceipts,
  syncTombstones,
  tags,
  type GoneReason,
  type NoteTier,
  type SyncKind,
} from '@/db/schema';
import { noteTier, sealTier, secretTier } from '@/db/tiers';
import { TIER_TABLES } from '@/db/tierTables';
import { mapTag, type TagRow } from './tags';

/** The server's side of keeping devices up to date: the change feed, and what became of what they sent. */

// ---------------------------------------------------------------------------
// Operations already applied

export type Receipt = Omit<typeof syncReceipts.$inferInsert, 'userId' | 'createdAt'>;

export async function findReceipt(userId: string, opId: string): Promise<Receipt | undefined> {
  const [receipt] = await getDb()
    .select()
    .from(syncReceipts)
    .where(and(eq(syncReceipts.userId, userId), eq(syncReceipts.opId, opId)));
  return receipt;
}

/** Call it in the transaction that applied the operation. */
export async function saveReceipt(userId: string, receipt: Receipt): Promise<void> {
  await getDb()
    .insert(syncReceipts)
    .values({ userId, ...receipt });
}

/**
 * What is known about an id: a note stands there (`present`, possibly in the
 * trash), or why there is none. `unknown`: erased, forgotten, or never there.
 */
export async function fateOf(userId: string, tier: NoteTier, id: string): Promise<'present' | GoneReason | 'unknown'> {
  const db = getDb();
  const { heads } = TIER_TABLES[tier];
  const [head] = await db
    .select({ expiresAt: heads.expiresAt })
    .from(heads)
    .where(and(eq(heads.userId, userId), eq(heads.id, id)));
  if (head) return head.expiresAt && head.expiresAt <= new Date() ? 'expired' : 'present';
  const [tombstone] = await db
    .select({ reason: syncTombstones.reason })
    .from(syncTombstones)
    .where(and(eq(syncTombstones.userId, userId), eq(syncTombstones.kind, tier), eq(syncTombstones.id, id)));
  return tombstone?.reason ?? 'unknown';
}

// ---------------------------------------------------------------------------
// The change feed

type NoteOf<Repo extends { readMany: (...args: never[]) => Promise<unknown[]> }> = Awaited<
  ReturnType<Repo['readMany']>
>[number];
export type SyncChange =
  | { kind: 'note'; id: string; note: NoteOf<typeof noteTier> }
  | { kind: 'secret'; id: string; note: NoteOf<typeof secretTier> }
  | { kind: 'seal'; id: string; note: NoteOf<typeof sealTier> }
  | { kind: 'tag'; id: string; tag: TagRow }
  | { kind: SyncKind; id: string; gone: GoneReason };

export type SyncPage = {
  /** In the order they happened; a later one about the same id replaces an earlier one. */
  changes: SyncChange[];
  /** Where to go on from. Opaque to the device. */
  cursor: string;
  /** Whatever had a number up to this one has been sent by now, or has got a higher one since. */
  upTo: number;
  more: boolean;
  /**
   * This page starts a full download: what the device has and does not receive
   * until `more` is false no longer exists.
   */
  reset: boolean;
  generation: number;
};

/**
 * How far a device has got: it has everything up to `rev`, or, in the middle of
 * a page sequence, everything up to that row of `rev`. Rows can share a number,
 * and every row from before there were numbers has 0. `floor` is the account's
 * when the sequence began, so that a full download is not itself found outdated.
 */
type Cursor = { floor: number; rev: number; row?: { kind: string; id: string } };

const CURSOR = /^(\d{1,15})\.(\d{1,15})(?:\.(note|secret|seal|tag)\.(.+))?$/;

const formatCursor = ({ floor, rev, row }: Cursor) => `${floor}.${rev}${row ? `.${row.kind}.${row.id}` : ''}`;

function parseCursor(cursor: string | null): Cursor | null {
  const match = cursor === null ? null : CURSOR.exec(cursor);
  if (!match) return null;
  const [, floor, rev, kind, id] = match;
  return { floor: Number(floor), rev: Number(rev), ...(kind && { row: { kind, id } }) };
}

/** Whether something this device has not heard of may be missing from the feed. */
const isOutdated = ({ floor, rev, row }: Cursor, { syncFloor, changeSeq }: EncryptionState) =>
  // A number not given out yet: the database was put back to an earlier state.
  rev > changeSeq || (floor < syncFloor && (rev < syncFloor || (rev === syncFloor && row !== undefined)));

// A page holds whole texts, and a serverless answer is limited to 4.5 MB.
const PAGE_ROWS = 200;
const PAGE_BYTES = 2_000_000;

const stored = (column: typeof secretNotes.encryptedBody | typeof sealNotes.encryptedBody) =>
  sql`coalesce(pg_column_size(${column}), 0)`;
const BODY_BYTES = {
  note: sql`octet_length(${notes.content})`,
  secret: stored(secretNotes.encryptedBody),
  seal: stored(sealNotes.encryptedBody),
};

/** What comes after `from`, oldest change first: which rows, how large, and whether they are gone. */
async function nextRows(db: Db, userId: string, from: Cursor, limit: number) {
  const headsOf = (tier: NoteTier) => {
    const { heads } = TIER_TABLES[tier];
    return db
      .select({
        rev: heads.rev,
        kind: sql<SyncKind>`${tier}::text`.as('kind'),
        id: heads.id,
        // Trash and self-destructed notes are gone for a device, whether or not the row still exists.
        gone: sql<GoneReason | null>`case
          when ${heads.expiresAt} <= ${new Date().toISOString()}::timestamptz then 'expired'
          when ${heads.deletedAt} is not null then 'deleted'
        end`.as('gone'),
        bytes: sql<number>`${BODY_BYTES[tier]}`.as('bytes'),
      })
      .from(heads)
      .where(and(eq(heads.userId, userId), gte(heads.rev, from.rev)));
  };
  const rows = unionAll(
    headsOf('note'),
    headsOf('secret'),
    headsOf('seal'),
    db
      .select({
        rev: tags.rev,
        kind: sql<SyncKind>`'tag'::text`.as('kind'),
        id: tags.id,
        gone: sql<GoneReason | null>`null::text`.as('gone'),
        bytes: sql<number>`0`.as('bytes'),
      })
      .from(tags)
      .where(and(eq(tags.userId, userId), gte(tags.rev, from.rev))),
    db
      .select({
        rev: syncTombstones.rev,
        kind: sql<SyncKind>`${syncTombstones.kind}`.as('kind'),
        id: syncTombstones.id,
        gone: sql<GoneReason | null>`${syncTombstones.reason}`.as('gone'),
        bytes: sql<number>`0`.as('bytes'),
      })
      .from(syncTombstones)
      .where(and(eq(syncTombstones.userId, userId), gte(syncTombstones.rev, from.rev))),
  ).as('changed');

  return db
    .select()
    .from(rows)
    .where(
      from.row
        ? sql`(${rows.rev}, ${rows.kind}, ${rows.id}) > (${from.rev}::bigint, ${from.row.kind}::text, ${from.row.id}::text)`
        : gt(rows.rev, from.rev),
    )
    .orderBy(rows.rev, rows.kind, rows.id)
    .limit(limit);
}

/** The longest beginning of `rows` that fits, and at least one. */
function fitting<Row extends { bytes: number }>(rows: Row[], limits: { rows: number; bytes: number }): Row[] {
  let bytes = 0;
  const end = rows.findIndex((row, index) => {
    bytes += row.bytes;
    return index > 0 && (index >= limits.rows || bytes > limits.bytes);
  });
  return end === -1 ? rows : rows.slice(0, end);
}

/** Every note and tag that changed since `cursor`, a page at a time; everything, if there is none. */
export function pullChanges(
  userId: string,
  cursor: string | null,
  limits = { rows: PAGE_ROWS, bytes: PAGE_BYTES },
): Promise<SyncPage> {
  return withVaultRead(userId, async (state) => {
    const db = getDb();
    const asked = parseCursor(cursor);
    const reset = !asked || isOutdated(asked, state);
    const from: Cursor = reset ? { floor: state.syncFloor, rev: -1 } : asked;

    const rows = await nextRows(db, userId, from, limits.rows + 1);
    const page = fitting(rows, limits);
    const more = page.length < rows.length;

    const idsOf = (kind: SyncKind) => page.filter((row) => row.kind === kind && !row.gone).map((row) => row.id);
    const byId = <T extends { _id: string }>(items: T[]) => new Map(items.map((item) => [item._id, item]));
    const { generation } = state;
    const noteRows = byId(await noteTier.readMany(userId, idsOf('note'), generation));
    const secretRows = byId(await secretTier.readMany(userId, idsOf('secret'), generation));
    const sealRows = byId(await sealTier.readMany(userId, idsOf('seal'), generation));
    const tagIds = idsOf('tag');
    const tagRows = byId(
      tagIds.length > 0 ? (await db.select().from(tags).where(inArray(tags.id, tagIds))).map(mapTag) : [],
    );

    const changes = page.map(({ kind, id, gone }): SyncChange => {
      if (gone) return { kind, id, gone };
      // The account's lock is held, so what was listed is still there.
      if (kind === 'note') return { kind, id, note: noteRows.get(id)! };
      if (kind === 'secret') return { kind, id, note: secretRows.get(id)! };
      if (kind === 'seal') return { kind, id, note: sealRows.get(id)! };
      return { kind, id, tag: tagRows.get(id)! };
    });

    const last = page.at(-1);
    const next: Cursor =
      more && last
        ? { floor: from.floor, rev: last.rev, row: { kind: last.kind, id: last.id } }
        : { floor: state.syncFloor, rev: state.changeSeq };
    // Other rows may share the number of the last one.
    const upTo = more && last ? last.rev - 1 : state.changeSeq;
    return { changes, cursor: formatCursor(next), upTo, more, reset, generation };
  });
}

// ---------------------------------------------------------------------------
// Forgetting

/**
 * Tombstones and receipts from before `cutoff`. A device that has not heard of a
 * deletion by then cannot learn of it from the feed any more, and starts over.
 */
export async function purgeSyncHistory(cutoff: Date) {
  const db = getDb();
  const owners = await db
    .selectDistinct({ userId: syncTombstones.userId })
    .from(syncTombstones)
    .where(lt(syncTombstones.createdAt, cutoff));
  const removed = await sweepByOwner(owners, async (userId) => {
    const tx = getDb();
    const old = and(eq(syncTombstones.userId, userId), lt(syncTombstones.createdAt, cutoff));
    const [{ rev }] = await tx
      .select({ rev: max(syncTombstones.rev) })
      .from(syncTombstones)
      .where(old);
    if (rev === null) return 0;
    await tx
      .update(encryptionStates)
      .set({ syncFloor: sql`greatest(${encryptionStates.syncFloor}, ${rev}::bigint)` })
      .where(eq(encryptionStates.userId, userId));
    return (await tx.delete(syncTombstones).where(old).returning({ id: syncTombstones.id })).length;
  });
  const receipts = await db
    .delete(syncReceipts)
    .where(lt(syncReceipts.createdAt, cutoff))
    .returning({ opId: syncReceipts.opId });
  return { syncTombstones: removed.reduce((total, count) => total + count, 0), syncReceipts: receipts.length };
}
