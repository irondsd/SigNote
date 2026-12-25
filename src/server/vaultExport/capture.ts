import { and, asc, eq, inArray, isNull } from 'drizzle-orm';

import { normalizeTagName } from '@/controllers/tags';
import type { Db } from '@/db/client';
import { fileAttachments, otpRecords, tags, type NoteTier } from '@/db/schema';
import { TIER_TABLES, type TierHeadTable, type TierTagTable, type TierVersionTable } from '@/db/tierTables';
import { KIND_CATEGORY } from '@/lib/vaultBackup/categories';
import type { PortableAttachment, PortableHistory, PortableTierRecord } from '@/lib/vaultBackup/importTypes';
import type { EncryptedPayload } from '@/types/crypto';
import { chunks, groupBy } from '@/utils/collections';
import { VaultExportError } from './errors';

/**
 * Reads vault rows in their portable shape. The export writes these into an
 * archive; the import reads the destination the same way, so that both sides of
 * a merge are compared as the same thing.
 */

// Ids per `IN (…)` list: a large vault holds more record ids than Postgres
// accepts bind parameters in one statement.
const CAPTURE_CHUNK = 1_000;

/** Content columns, which the shared views of the tier tables leave out. */
type Body = { content?: string; encryptedBody?: EncryptedPayload | null };
type HeadRow = TierHeadTable['$inferSelect'] & Body & { wrappedNoteKey?: EncryptedPayload | null };
type VersionRow = TierVersionTable['$inferSelect'] & Body;

type DateField = 'createdAt' | 'updatedAt' | 'deletedAt' | 'expiresAt' | 'snoozedUntil';

/** Dates stay `Date`s until the record is serialized. */
export type CapturedTierRecord = Omit<PortableTierRecord, DateField | 'color' | 'pattern' | 'history'> &
  Pick<HeadRow, 'createdAt' | 'updatedAt' | 'deletedAt' | 'expiresAt' | 'color' | 'pattern'> & {
    snoozedUntil?: Date;
    history: Array<Omit<PortableHistory, 'createdAt'> & { createdAt: Date }>;
  };
export type CapturedAttachment = Omit<PortableAttachment, 'createdAt'> & { createdAt: Date };
/** `internal` adds the storage key: part of what is fenced, never of what is exported. */
export type AttachmentSource = { portable: CapturedAttachment; internal: CapturedAttachment & { s3Key: string } };

export function captureAttachment(row: typeof fileAttachments.$inferSelect): AttachmentSource {
  if (!row.noteId || !row.noteTier) throw new VaultExportError('VAULT_CHANGED');
  const portable: CapturedAttachment = {
    id: row.id,
    owner: { category: KIND_CATEGORY[row.noteTier], recordId: row.noteId },
    filename: row.filename,
    size: row.size,
    mimeType: row.mimeType,
    encrypted: row.encrypted,
    encryptionIv: row.encryptionIv,
    keyScope: row.keyScope,
    keyNoteId: row.keyNoteId,
    createdAt: row.createdAt,
  };
  return { portable, internal: { ...portable, s3Key: row.s3Key } };
}

/** One tier's records, sorted by id, with their attachments. All of them unless `ids` are given. */
export async function captureTier(
  db: Db,
  userId: string,
  kind: NoteTier,
  ids?: string[],
): Promise<{ records: CapturedTierRecord[]; attachments: AttachmentSource[] }> {
  if (ids?.length === 0) return { records: [], attachments: [] };
  const table = TIER_TABLES[kind];
  const heads: HeadRow[] = await db
    .select()
    .from(table.heads)
    .where(and(eq(table.heads.userId, userId), ids ? inArray(table.heads.id, ids) : undefined))
    .orderBy(asc(table.heads.id));

  // Heads are sorted by id, so concatenated chunks keep history in (note, seq) order.
  const versions: VersionRow[] = [];
  const tagLinks: Array<TierTagTable['$inferSelect']> = [];
  const fileRows: Array<typeof fileAttachments.$inferSelect> = [];
  for (const noteIds of chunks(
    heads.map((row) => row.id),
    CAPTURE_CHUNK,
  )) {
    versions.push(
      ...(await db
        .select()
        .from(table.versions)
        .where(and(eq(table.versions.userId, userId), inArray(table.versions.noteId, noteIds)))
        .orderBy(asc(table.versions.noteId), asc(table.versions.seq))),
    );
    tagLinks.push(
      ...(await db
        .select()
        .from(table.tags)
        .where(and(eq(table.tags.userId, userId), inArray(table.tags.noteId, noteIds)))
        .orderBy(asc(table.tags.noteId), asc(table.tags.sortOrder))),
    );
    fileRows.push(
      ...(await db
        .select()
        .from(fileAttachments)
        .where(
          and(
            eq(fileAttachments.userId, userId),
            eq(fileAttachments.noteTier, kind),
            inArray(fileAttachments.noteId, noteIds),
            isNull(fileAttachments.deletedAt),
            isNull(fileAttachments.storageDeletedAt),
          ),
        )),
    );
  }
  fileRows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const attachments = fileRows.map(captureAttachment);
  const versionsByNote = groupBy(versions, (version) => version.noteId);
  const tagLinksByNote = groupBy(tagLinks, (link) => link.noteId);
  const attachmentsByNote = groupBy(attachments, ({ portable }) => portable.owner.recordId);

  const body = (row: Body) => (kind === 'note' ? { content: row.content } : { encryptedBody: row.encryptedBody });
  const records = heads.map((row): CapturedTierRecord => ({
    id: row.id,
    title: row.title,
    ...body(row),
    ...(kind === 'seal' ? { wrappedNoteKey: row.wrappedNoteKey } : {}),
    position: row.position,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt,
    archived: row.archived,
    color: row.color,
    pattern: row.pattern,
    pinned: row.pinned,
    expiresAt: row.expiresAt,
    burnAfterReading: row.burnAfterReading,
    // Written only when set: the import schemas are strict, so an archive
    // with no snoozed notes stays readable by builds that predate the field.
    ...(row.snoozedUntil ? { snoozedUntil: row.snoozedUntil } : {}),
    history: (versionsByNote.get(row.id) ?? []).map((version) => ({
      title: version.title,
      ...body(version),
      createdAt: version.createdAt,
    })),
    tagRefs: (tagLinksByNote.get(row.id) ?? []).map((link) => link.tagId),
    attachmentRefs: (attachmentsByNote.get(row.id) ?? []).map(({ portable }) => portable.id),
  }));
  return { records, attachments };
}

export async function captureAuthenticators(db: Db, userId: string, ids?: string[]) {
  if (ids?.length === 0) return [];
  return db
    .select({
      id: otpRecords.id,
      payload: otpRecords.payload,
      payloadVersion: otpRecords.payloadVersion,
      position: otpRecords.position,
      revision: otpRecords.revision,
      archived: otpRecords.archived,
      color: otpRecords.color,
      pattern: otpRecords.pattern,
      createdAt: otpRecords.createdAt,
      updatedAt: otpRecords.updatedAt,
      deletedAt: otpRecords.deletedAt,
    })
    .from(otpRecords)
    .where(and(eq(otpRecords.userId, userId), ids ? inArray(otpRecords.id, ids) : undefined))
    .orderBy(asc(otpRecords.id));
}

export type CapturedAuthenticator = Awaited<ReturnType<typeof captureAuthenticators>>[number];

export async function captureTags(db: Db, userId: string, ids: string[]) {
  if (!ids.length) return [];
  const rows = await db
    .select({ id: tags.id, name: tags.name })
    .from(tags)
    .where(and(eq(tags.userId, userId), inArray(tags.id, ids)))
    .orderBy(asc(tags.id));
  return rows.map((row) => ({ sourceId: row.id, normalizedName: normalizeTagName(row.name) }));
}
