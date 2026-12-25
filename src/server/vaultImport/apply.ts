import { and, eq, inArray } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import { autoTagColor } from '@/config/noteStyles';
import { nextRev } from '@/db/changes';
import type { Db } from '@/db/client';
import { encryptionProfiles, fileAttachments, otpRecords, tags, type VaultImportTagPolicy } from '@/db/schema';
import { TIER_TABLES } from '@/db/tierTables';
import { TIERS, type Tier } from '@/lib/tiers';
import { reconcileFiles } from '@/controllers/fileMentions';
import { extractFileIds, replaceFileIds } from '@/lib/fileIds';
import { attachmentAggregate } from '@/lib/vaultBackup/aggregate';
import { CATEGORY_KIND } from '@/lib/vaultBackup/categories';
import type { PortableTag, PortableTierRecord, VaultImportStagedRecord } from '@/lib/vaultBackup/importTypes';
import { chunks } from '@/utils/collections';
import {
  aggregateDigest,
  destinationAttachments,
  destinationAuthenticators,
  destinationProfile,
  destinationTagNames,
  destinationTier,
} from './destination';
import { VaultImportError } from './errors';
import type { ImportOperation } from './operation';
import type { Plan } from './plan';

/**
 * Writes a validated plan into the vault. The caller holds the account fence
 * and one transaction around all of it, so any refusal here undoes everything.
 */

// Rows per INSERT, and ids per write. Records carry whole bodies, so fewer at once.
const RECORD_BATCH = 200;
const ROW_BATCH = 500;

type StagedTierRecord = VaultImportStagedRecord<PortableTierRecord>;
/** Keep-both copies by `${category}:${archived id}`: the new record id, and
 * archived attachment id → the id its copy is stored under. */
type Copies = Map<string, { id: string; files: Map<string, string> }>;

const dateOrNull = (value: string | null | undefined) => (value ? new Date(value) : null);

export async function applyPlan(db: Db, userId: string, operation: ImportOperation, plan: Plan) {
  if (operation.profile) {
    if (await destinationProfile(db, userId)) throw new VaultImportError('DESTINATION_CHANGED');
    await db.insert(encryptionProfiles).values({ userId, ...operation.profile });
  }
  const rev = await nextRev(db, userId);
  const tagIds = await resolveTags(db, userId, operation.tagPolicy ?? 'drop', plan.tags, rev);
  const copies: Copies = new Map();
  for (const category of TIERS) await applyTier(db, userId, category, plan, tagIds, copies, rev);
  await applyAuthenticators(db, userId, plan);
  await insertAttachments(db, userId, plan, copies);
  // The archive says which record each attachment came with. Which notes use it
  // is up to their text, as everywhere else.
  await reconcileFiles(userId);
}

async function applyTier(
  db: Db,
  userId: string,
  category: Tier,
  plan: Plan,
  tagIds: Map<string, string>,
  copies: Copies,
  rev: number,
) {
  const staged = plan.tiers[category];
  if (!staged.length) return;
  const current = await destinationTier(
    db,
    userId,
    category,
    staged.filter((entry) => entry.action !== 'copy').map((entry) => entry.record.id),
  );

  const records: PortableTierRecord[] = [];
  const replacedIds: string[] = [];
  const retiredFileIds: string[] = [];
  for (const { action, expected, record } of staged) {
    if (action === 'copy') {
      records.push(copyOf(category, record, plan, copies));
      continue;
    }
    const existing = current.get(record.id);
    if (action === 'insert') {
      // Created since the review: the user never saw this conflict.
      if (existing) throw new VaultImportError('DESTINATION_CHANGED');
    } else {
      if (!existing || existing.digest !== expected) throw new VaultImportError('DESTINATION_CHANGED');
      const kept = new Set(record.attachmentRefs.filter((id) => !plan.uploaded.has(id)));
      retiredFileIds.push(...existing.attachmentIds.filter((id) => !kept.has(id)));
      replacedIds.push(record.id);
    }
    records.push(record);
  }
  await assertReusedFiles(db, userId, category, staged, plan);

  // Attachments the replaced record drops are soft-deleted; the regular
  // storage sweep removes their objects.
  if (retiredFileIds.length)
    await db
      .update(fileAttachments)
      .set({ deletedAt: new Date() })
      .where(and(eq(fileAttachments.userId, userId), inArray(fileAttachments.id, retiredFileIds)));
  // A replace swaps the whole aggregate: history and tag links go with the
  // old head (ON DELETE CASCADE) and come back from the archive.
  const { heads } = TIER_TABLES[CATEGORY_KIND[category]];
  for (const ids of chunks(replacedIds, ROW_BATCH))
    await db.delete(heads).where(and(eq(heads.userId, userId), inArray(heads.id, ids)));
  await insertTier(db, userId, category, records, tagIds, rev);
}

/**
 * Keep both. The copy is a new record: a new id, and saved "now", so it sorts
 * and reads as the newest item — while its history keeps its own timestamps.
 *
 * A Note's attachments get new ids too, rewritten into its plaintext body. A
 * Secret's body is ciphertext that names its attachments by id, so the copy
 * keeps them; the review only offers Keep both when none of those ids exist
 * here already.
 */
function copyOf(category: Tier, record: PortableTierRecord, plan: Plan, copies: Copies): PortableTierRecord {
  const id = uuidv7();
  const files = new Map<string, string>();
  for (const attachmentId of record.attachmentRefs) {
    if (!plan.uploaded.has(attachmentId)) throw new VaultImportError('INCOMPLETE');
    files.set(attachmentId, category === 'notes' ? uuidv7() : attachmentId);
  }
  copies.set(`${category}:${record.id}`, { id, files });
  const rewrite = (html = '') => replaceFileIds(html, files);
  const now = new Date().toISOString();
  return {
    ...record,
    id,
    createdAt: now,
    updatedAt: now,
    ...(category === 'notes'
      ? {
          content: rewrite(record.content),
          history: record.history.map((version) => ({ ...version, content: rewrite(version.content) })),
        }
      : {}),
    attachmentRefs: [...files.values()],
  };
}

/** An attachment a replaced record keeps without uploading must be the very
 * row the review compared: same id, same metadata, same owner. */
async function assertReusedFiles(db: Db, userId: string, category: Tier, staged: StagedTierRecord[], plan: Plan) {
  const reused = staged.flatMap((entry) =>
    entry.record.attachmentRefs.filter((id) => !plan.uploaded.has(id)).map((id) => ({ id, entry })),
  );
  const found = await destinationAttachments(
    db,
    userId,
    reused.map(({ id }) => id),
  );
  for (const { id, entry } of reused) {
    if (entry.action !== 'replace') throw new VaultImportError('INCOMPLETE');
    const archived = plan.attachments.get(id)!.value;
    const current = found.get(id);
    if (!current?.digest || current.digest !== aggregateDigest(attachmentAggregate(archived)))
      throw new VaultImportError('DESTINATION_CHANGED');
    if (current.owner?.category !== category || current.owner.recordId !== entry.record.id)
      throw new VaultImportError('DESTINATION_CHANGED');
  }
}

/** Source tag id → destination tag id. Tag identity is the normalized name; an
 * existing tag is reused as it is — its color is never touched. */
async function resolveTags(
  db: Db,
  userId: string,
  policy: VaultImportTagPolicy,
  archived: PortableTag[],
  rev: number,
): Promise<Map<string, string>> {
  const resolved = new Map<string, string>();
  if (policy === 'drop' || !archived.length) return resolved;
  const existing = await destinationTagNames(db, userId);
  const missing: Array<typeof tags.$inferInsert> = [];
  for (const tag of archived) {
    const found = existing.get(tag.normalizedName);
    if (found) resolved.set(tag.sourceId, found);
    else if (policy === 'create') {
      const id = uuidv7();
      resolved.set(tag.sourceId, id);
      missing.push({ id, userId, name: tag.normalizedName, color: autoTagColor(tag.normalizedName), rev });
    }
  }
  for (const rows of chunks(missing, ROW_BATCH)) await db.insert(tags).values(rows);
  return resolved;
}

async function insertTier(
  db: Db,
  userId: string,
  category: Tier,
  records: PortableTierRecord[],
  tagIds: Map<string, string>,
  rev: number,
) {
  const tables = TIER_TABLES[CATEGORY_KIND[category]];
  // The shared table views leave the content columns out of the types, not out
  // of the tables: given here, they are written.
  // For ciphertext the attachments mentioned stay unknown until the browser
  // reports them; until then a record keeps the ones it came with.
  const body = (row: Pick<PortableTierRecord, 'content' | 'encryptedBody'>) =>
    category === 'notes'
      ? { content: row.content, fileIds: extractFileIds(row.content ?? '') }
      : { encryptedBody: row.encryptedBody, fileIds: row.encryptedBody ? null : [] };

  const heads = records.map((row) => ({
    id: row.id,
    userId,
    title: row.title,
    ...body(row),
    ...(category === 'seals' ? { wrappedNoteKey: row.wrappedNoteKey } : {}),
    position: row.position,
    createdAt: new Date(row.createdAt),
    updatedAt: new Date(row.updatedAt),
    deletedAt: dateOrNull(row.deletedAt),
    archived: row.archived,
    color: row.color,
    pattern: row.pattern,
    pinned: row.pinned,
    expiresAt: dateOrNull(row.expiresAt),
    burnAfterReading: row.burnAfterReading,
    // Only meaningful on an archived row; see `snoozedUntil` in schema.ts.
    snoozedUntil: row.archived ? dateOrNull(row.snoozedUntil) : null,
    rev,
    contentRev: rev,
  }));
  for (const rows of chunks(heads, RECORD_BATCH)) await db.insert(tables.heads).values(rows);

  // In archived order, so the generated `seq` reproduces the history order.
  const versions = records.flatMap((row) =>
    row.history.map((version) => ({
      userId,
      noteId: row.id,
      title: version.title,
      ...body(version),
      createdAt: new Date(version.createdAt),
    })),
  );
  for (const rows of chunks(versions, ROW_BATCH)) await db.insert(tables.versions).values(rows);

  // A dropped tag leaves no gap: the remaining ones keep their relative order.
  const tagLinks = records.flatMap((row) =>
    row.tagRefs
      .flatMap((sourceId) => tagIds.get(sourceId) ?? [])
      .map((tagId, sortOrder) => ({ userId, noteId: row.id, tagId, sortOrder })),
  );
  for (const rows of chunks(tagLinks, ROW_BATCH)) await db.insert(tables.tags).values(rows);
}

async function applyAuthenticators(db: Db, userId: string, plan: Plan) {
  const current = await destinationAuthenticators(
    db,
    userId,
    plan.authenticators.map((entry) => entry.record.id),
  );
  for (const { action, expected, record } of plan.authenticators) {
    const existing = current.get(record.id);
    const values = {
      payload: record.payload,
      payloadVersion: record.payloadVersion,
      position: record.position,
      archived: record.archived,
      color: record.color,
      pattern: record.pattern,
      createdAt: new Date(record.createdAt),
      updatedAt: new Date(record.updatedAt),
      deletedAt: dateOrNull(record.deletedAt),
    };
    if (action === 'insert') {
      if (existing) throw new VaultImportError('DESTINATION_CHANGED');
      await db.insert(otpRecords).values({ id: record.id, userId, revision: record.revision, ...values });
    } else {
      if (!existing || existing.digest !== expected) throw new VaultImportError('DESTINATION_CHANGED');
      // `revision` is what every device syncs on, so it must move past both
      // histories — or a device holding the old row keeps it.
      await db
        .update(otpRecords)
        .set({ ...values, revision: Math.max(existing.record.revision, record.revision) + 1 })
        .where(and(eq(otpRecords.userId, userId), eq(otpRecords.id, record.id)));
    }
  }
}

/** Staged objects become attachments, under the owner (and, for a copied
 * Note, the id) the plan settled on. */
async function insertAttachments(db: Db, userId: string, plan: Plan, copies: Copies) {
  const files = [...plan.uploaded].map((id) => {
    const { value, item } = plan.attachments.get(id)!;
    const copy = copies.get(`${value.owner.category}:${value.owner.recordId}`);
    return {
      id: copy?.files.get(id) ?? value.id,
      userId,
      noteId: copy?.id ?? value.owner.recordId,
      noteTier: CATEGORY_KIND[value.owner.category],
      s3Key: item.stageKey!,
      filename: value.filename,
      size: value.size,
      mimeType: value.mimeType,
      encrypted: value.encrypted,
      encryptionIv: value.encryptionIv,
      keyScope: value.keyScope,
      keyNoteId: value.keyNoteId,
      createdAt: new Date(value.createdAt),
    };
  });
  const taken = await destinationAttachments(
    db,
    userId,
    files.map((file) => file.id),
  );
  if (taken.size) throw new VaultImportError('DESTINATION_CHANGED');
  for (const rows of chunks(files, ROW_BATCH)) await db.insert(fileAttachments).values(rows);
}
