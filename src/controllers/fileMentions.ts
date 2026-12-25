import { and, asc, eq, gt, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

import { UNSAVED_UPLOAD_MS } from '@/config/fileConstants';
import { getDb, type Db } from '@/db/client';
import { withVaultMaintenance } from '@/db/encryptionState';
import { fileAttachments, notes, noteVersions, sealNotes, users, type NoteTier } from '@/db/schema';
import { NOTE_TIERS, TIER_TABLES } from '@/db/tierTables';
import { extractFileIds } from '@/lib/fileIds';

/**
 * Which files are in use, decided in one place.
 *
 * A file is in use while a live note, or one of the versions kept for it,
 * mentions it, or while it waits for the note it was uploaded for to be saved.
 * Any other file is in the deletion queue. Nothing sets that directly: whatever
 * changes what notes mention calls `reconcileFiles` afterwards, in the same
 * transaction, and the daily sweep repeats it for every account.
 */

type FileRow = typeof fileAttachments.$inferSelect;
type NoteRef = { tier: NoteTier; id: string };
/** A note that uses a file. `hasKey`: it is a Seal that stores its own key. */
type Holder = NoteRef & { hasKey: boolean };
type Mentions = {
  byFile: Map<string, Holder[]>;
  /** Live notes with a body whose mentions are unknown; they keep every file filed under them. */
  unknown: Map<string, Holder>;
};

const keyOf = ({ tier, id }: NoteRef) => `${tier}:${id}`;

/** Which notes can open a file: a Seal-keyed one, only the Seal whose key it is under. */
const opens = (file: Pick<FileRow, 'keyScope' | 'keyNoteId'>, note: Holder) =>
  file.keyScope === 'vault' || (note.tier === 'seal' && note.id === file.keyNoteId && note.hasKey);

/**
 * Records what a Note's bodies mention where that is missing: rows older than
 * the column, or written by a build that predates it. Plaintext, so unlike the
 * other tiers it can always be read here.
 */
async function recordPlaintextMentions(db: Db, userId: string): Promise<void> {
  for (const table of [notes, noteVersions]) {
    const missing = and(eq(table.userId, userId), isNull(table.fileIds));
    await db
      .update(table)
      .set({ fileIds: [] })
      .where(and(missing, sql`${table.content} !~ '(data-file-id|fileid)="'`));
    const rows = await db.select({ id: table.id, content: table.content }).from(table).where(missing);
    for (const { id, content } of rows) {
      await db
        .update(table)
        .set({ fileIds: extractFileIds(content) })
        .where(and(missing, eq(table.id, id)));
    }
  }
}

async function readMentions(db: Db, userId: string, now: Date): Promise<Mentions> {
  const mentions: Mentions = { byFile: new Map(), unknown: new Map() };
  // Most rows mention nothing, and say so.
  const relevant = (fileIds: AnyPgColumn): SQL => sql`(${fileIds} is null or cardinality(${fileIds}) > 0)`;

  for (const tier of NOTE_TIERS) {
    const { heads, versions } = TIER_TABLES[tier];
    const live = and(
      eq(heads.userId, userId),
      isNull(heads.deletedAt),
      or(isNull(heads.expiresAt), gt(heads.expiresAt, now)),
    );
    const hasKey = tier === 'seal' ? sql<boolean>`${sealNotes.wrappedNoteKey} is not null` : sql<boolean>`false`;
    const bodies = [
      ...(await db
        .select({ id: heads.id, fileIds: heads.fileIds, hasKey })
        .from(heads)
        .where(and(live, relevant(heads.fileIds)))
        .orderBy(asc(heads.id))),
      ...(await db
        .select({ id: heads.id, fileIds: versions.fileIds, hasKey })
        .from(versions)
        .innerJoin(heads, and(eq(heads.userId, versions.userId), eq(heads.id, versions.noteId)))
        .where(and(live, relevant(versions.fileIds)))
        .orderBy(asc(heads.id))),
    ];
    for (const { id, fileIds, hasKey } of bodies) {
      const note: Holder = { tier, id, hasKey };
      if (!fileIds) mentions.unknown.set(keyOf(note), note);
      for (const fileId of fileIds ?? []) {
        const holders = mentions.byFile.get(fileId);
        if (holders) holders.push(note);
        else mentions.byFile.set(fileId, [note]);
      }
    }
  }
  return mentions;
}

function holdersOf(file: FileRow, mentions: Mentions): Holder[] {
  // Nobody can have been told the id of an upload that was never confirmed.
  if (file.uploading) return [];
  const holders = [...(mentions.byFile.get(file.id) ?? [])];
  if (file.noteId && file.noteTier) {
    const filedUnder = mentions.unknown.get(keyOf({ tier: file.noteTier, id: file.noteId }));
    if (filedUnder) holders.push(filedUnder);
  }
  return holders.filter((note) => opens(file, note));
}

/** What has to change about a file, given the notes that use it. Null when nothing does. */
function settle(file: FileRow, holders: Holder[], now: Date, accountExists: boolean): Partial<FileRow> | null {
  if (holders.length > 0) {
    const current = holders.find((note) => note.tier === file.noteTier && note.id === file.noteId);
    if (current && !file.deletedAt && !file.pendingUntil) return null;
    const { tier, id } = current ?? holders[0];
    return {
      noteId: id,
      noteTier: tier,
      pendingUntil: null,
      deletedAt: null,
      deleteAttempts: 0,
      nextDeleteAt: null,
      lastDeleteError: null,
    };
  }
  if (file.deletedAt) return null;
  // An upload can outlive its account: one that was waiting while the account was erased.
  if (accountExists) {
    if (file.pendingUntil && file.pendingUntil > now) return null;
    // From before uploads recorded how long they wait.
    if (!file.pendingUntil && !file.noteId) return { pendingUntil: new Date(now.getTime() + UNSAVED_UPLOAD_MS) };
  }
  return { deletedAt: now };
}

const storedFiles = (userId: string) =>
  and(eq(fileAttachments.userId, userId), isNull(fileAttachments.storageDeletedAt));

/** The changes that bring an account's files in line with its notes. */
async function planChanges(db: Db, userId: string) {
  const files = await db.select().from(fileAttachments).where(storedFiles(userId)).orderBy(asc(fileAttachments.id));
  if (files.length === 0) return [];
  const now = new Date();
  const [account] = await db.select({ id: users.id }).from(users).where(eq(users.id, userId)).limit(1);
  const mentions = await readMentions(db, userId, now);
  return files.flatMap((file) => {
    const change = settle(file, holdersOf(file, mentions), now, account !== undefined);
    return change ? [{ file, change }] : [];
  });
}

/**
 * Brings every file of an account in line with what its notes mention now:
 * queues the ones nothing uses, takes back the ones something uses again, and
 * files each under a note that uses it.
 *
 * The caller holds the account's fence, and calls this in the transaction that
 * changed the notes.
 */
export async function reconcileFiles(userId: string): Promise<{ queued: number; revived: number }> {
  const db = getDb();
  const counts = { queued: 0, revived: 0 };
  const [any] = await db.select({ id: fileAttachments.id }).from(fileAttachments).where(storedFiles(userId)).limit(1);
  if (!any) return counts;

  await recordPlaintextMentions(db, userId);
  for (const { file, change } of await planChanges(db, userId)) {
    await db
      .update(fileAttachments)
      .set(change)
      .where(and(eq(fileAttachments.userId, userId), eq(fileAttachments.id, file.id)));
    if (change.deletedAt) counts.queued++;
    else if (file.deletedAt) counts.revived++;
  }
  return counts;
}

/**
 * `reconcileFiles` for every account that has files, until the time is up. This
 * is what notices the things no request does: a self-destruct timer that ran
 * out, an upload that was never saved.
 */
export async function reconcileAllFiles(budgetMs = 60_000) {
  const deadline = Date.now() + budgetMs;
  // In random order, so that a run cut short does not leave out the same accounts every day.
  const owners = await getDb()
    .select({ userId: fileAttachments.userId })
    .from(fileAttachments)
    .where(isNull(fileAttachments.storageDeletedAt))
    .groupBy(fileAttachments.userId)
    .orderBy(sql`random()`);

  const total = { accounts: 0, queued: 0, revived: 0, failed: 0, left: 0 };
  for (const [index, { userId }] of owners.entries()) {
    if (Date.now() >= deadline) {
      total.left = owners.length - index;
      break;
    }
    try {
      const counts = await withVaultMaintenance(userId, () => reconcileFiles(userId));
      // Null: the account is changing its key. The next run gets to it.
      if (!counts) continue;
      total.accounts++;
      total.queued += counts.queued;
      total.revived += counts.revived;
    } catch (error) {
      console.error('[files reconcile]', { userId, error });
      total.failed++;
    }
  }
  return total;
}

/** Whether any live note uses this file. */
export async function isFileInUse(db: Db, file: FileRow): Promise<boolean> {
  return holdersOf(file, await readMentions(db, file.userId, new Date())).length > 0;
}

/** The files one note uses and can open, in its current body or in its history. */
export async function filesUsedBy(db: Db, userId: string, { tier, id }: NoteRef): Promise<FileRow[]> {
  const { heads, versions } = TIER_TABLES[tier];
  // Only a Note's body can stand in for a list that was never recorded.
  const plaintext = (column: AnyPgColumn) => (tier === 'note' ? sql<string>`${column}` : sql<null>`null`);
  const bodies = [
    ...(await db
      .select({ fileIds: heads.fileIds, content: plaintext(notes.content) })
      .from(heads)
      .where(and(eq(heads.userId, userId), eq(heads.id, id)))),
    ...(await db
      .select({ fileIds: versions.fileIds, content: plaintext(noteVersions.content) })
      .from(versions)
      .where(and(eq(versions.userId, userId), eq(versions.noteId, id)))),
  ];
  const known = bodies.map(({ fileIds, content }) => fileIds ?? (content === null ? null : extractFileIds(content)));
  const mentioned = [...new Set(known.flatMap((fileIds) => fileIds ?? []))];
  const filedHere = and(eq(fileAttachments.noteId, id), eq(fileAttachments.noteTier, tier));

  const files = await db
    .select()
    .from(fileAttachments)
    .where(
      and(
        storedFiles(userId),
        isNull(fileAttachments.deletedAt),
        eq(fileAttachments.uploading, false),
        // `false` for an empty list: a note that mentions nothing uses nothing.
        or(
          mentioned.length ? inArray(fileAttachments.id, mentioned) : sql`false`,
          known.includes(null) ? filedHere : undefined,
        ),
      ),
    )
    .orderBy(asc(fileAttachments.id));
  return files.filter((file) => opens(file, { tier, id, hasKey: true }));
}
