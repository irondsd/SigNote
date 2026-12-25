import { createHash } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import type { AnyPgColumn, PgTable } from 'drizzle-orm/pg-core';

import { normalizeTagName } from '@/controllers/tags';
import type { Db } from '@/db/client';
import { encryptionProfiles, fileAttachments, tags } from '@/db/schema';
import type { Tier } from '@/lib/tiers';
import { attachmentAggregate, authenticatorAggregate, canonicalJson, tierAggregate } from '@/lib/vaultBackup/aggregate';
import { CATEGORY_KIND } from '@/lib/vaultBackup/categories';
import { captureAttachment, captureAuthenticators, captureTags, captureTier } from '@/server/vaultExport/capture';
import { chunks, groupBy } from '@/utils/collections';
import { VaultImportError } from './errors';
import type { ImportOperation } from './operation';

/** What the account already holds, read in the same shape as the archive. */

/** Server half of the merge comparison; the Worker digests the archived side
 * with the same canonical JSON (lib/vaultBackup/aggregate.ts). */
export const aggregateDigest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');

export async function destinationProfile(db: Db, userId: string) {
  const [row] = await db
    .select({ id: encryptionProfiles.id, vaultKeyId: encryptionProfiles.vaultKeyId })
    .from(encryptionProfiles)
    .where(eq(encryptionProfiles.userId, userId))
    .limit(1);
  return row ?? null;
}

/** The destination vault identity the plan was made against must still hold. */
export async function assertSameDestination(db: Db, userId: string, operation: ImportOperation) {
  const profile = await destinationProfile(db, userId);
  if (
    (profile?.id ?? null) !== operation.destinationProfileId ||
    (profile?.vaultKeyId ?? null) !== operation.destinationVaultKeyId
  )
    throw new VaultImportError('DESTINATION_CHANGED');
}

/** Whether the account has a row in any of `tables`. */
export async function hasRows(
  db: Db,
  userId: string,
  tables: Array<PgTable & { id: AnyPgColumn; userId: AnyPgColumn }>,
) {
  const found = await Promise.all(
    tables.map((table) => db.select({ id: table.id }).from(table).where(eq(table.userId, userId)).limit(1)),
  );
  return found.some((rows) => rows.length > 0);
}

/** Tag ids by normalized name. */
export async function destinationTagNames(db: Db, userId: string): Promise<Map<string, string>> {
  const rows = await db.select({ id: tags.id, name: tags.name }).from(tags).where(eq(tags.userId, userId));
  return new Map(rows.map((row) => [normalizeTagName(row.name), row.id]));
}

// Ids per `IN (…)` list: a commit can reach VAULT_IMPORT_LIMITS.maxRecords,
// far past Postgres's 65,535 bind parameters in a single statement.
const ID_CHUNK = 1_000;

async function byIdInChunks<T extends { id: string }>(ids: string[], load: (chunk: string[]) => Promise<T[]>) {
  const found = new Map<string, T>();
  for (const chunk of chunks(ids, ID_CHUNK)) for (const row of await load(chunk)) found.set(row.id, row);
  return found;
}

/** The account's own copies of archived records, with their digests. */
export const destinationTier = (db: Db, userId: string, category: Tier, ids: string[]) =>
  byIdInChunks(ids, async (chunk) => {
    const { records, attachments } = await captureTier(db, userId, CATEGORY_KIND[category], chunk);
    const tagIds = [...new Set(records.flatMap((record) => record.tagRefs))];
    const tagNames = new Map((await captureTags(db, userId, tagIds)).map((tag) => [tag.sourceId, tag.normalizedName]));
    const filesByOwner = groupBy(
      attachments.map((attachment) => attachment.portable),
      (file) => file.owner.recordId,
    );
    return records.map((record) => {
      const files = filesByOwner.get(record.id) ?? [];
      const names = record.tagRefs.map((tagId) => tagNames.get(tagId) ?? tagId);
      return {
        id: record.id,
        record,
        digest: aggregateDigest(tierAggregate(category, record, names, files)),
        attachmentIds: files.map((file) => file.id),
      };
    });
  });

export const destinationAuthenticators = (db: Db, userId: string, ids: string[]) =>
  byIdInChunks(ids, async (chunk) =>
    (await captureAuthenticators(db, userId, chunk)).map((record) => ({
      id: record.id,
      record,
      digest: aggregateDigest(authenticatorAggregate(record)),
    })),
  );

/** Every destination row holding an archived attachment id, deleted ones
 * included: a deleted row still owns the id, so it can be neither reused nor
 * inserted over. */
export const destinationAttachments = (db: Db, userId: string, ids: string[]) =>
  byIdInChunks(ids, async (chunk) => {
    const rows = await db
      .select()
      .from(fileAttachments)
      .where(and(eq(fileAttachments.userId, userId), inArray(fileAttachments.id, chunk)));
    return rows.map((row) => {
      const live = row.deletedAt === null && row.storageDeletedAt === null && row.noteId && row.noteTier;
      if (!live) return { id: row.id, digest: null, owner: null };
      const { portable } = captureAttachment(row);
      return { id: row.id, digest: aggregateDigest(attachmentAggregate(portable)), owner: portable.owner };
    });
  });
