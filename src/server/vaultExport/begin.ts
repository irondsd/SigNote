import { eq } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import { getDb, type Db } from '@/db/client';
import { withVaultRead } from '@/db/encryptionState';
import {
  encryptionProfiles,
  vaultExportItems,
  vaultExports,
  type VaultExportCounts,
  type VaultExportSelection,
} from '@/db/schema';
import { ARCHIVE_PATH, CATEGORY_KIND } from '@/lib/vaultBackup/categories';
import {
  VAULT_EXPORT_CATEGORIES,
  VAULT_EXPORT_FORMAT_VERSION,
  VAULT_EXPORT_MIN_READER_VERSION,
  type VaultExportBeginResult,
  type VaultExportEntryPlan,
  type VaultExportManifestBase,
} from '@/lib/vaultBackup/exportTypes';
import { VAULT_IMPORT_LIMITS } from '@/lib/vaultBackup/importSchemas';
import { digest } from '@/server/rotation/contracts';
import { chunks } from '@/utils/collections';
import { captureTags, type AttachmentSource } from './capture';
import { VaultExportError } from './errors';
import { cleanupVaultExports, selectsEncrypted } from './operation';
import { byteLength, jsonDocument, jsonLine, profileDocument, renderCategory } from './render';

const EXPORT_LIFETIME_MS = 30 * 60 * 1000;
const MAX_EXPORT_ITEMS = 100_000;

type ExportItem = Omit<typeof vaultExportItems.$inferInsert, 'exportId'>;

type Inventory = {
  /** One fenced digest per record, tag and attachment, in archive order. */
  items: ExportItem[];
  counts: VaultExportCounts;
  categoryBytes: VaultExportManifestBase['categoryBytes'];
  /** Every archive entry's exact size, by path. */
  entrySizes: Record<string, number>;
  tagCount: number;
  attachments: AttachmentSource[];
};

/** Renders the whole selection once, to fix what the archive will hold and its exact sizes. */
async function takeInventory(db: Db, userId: string, selection: VaultExportSelection): Promise<Inventory> {
  const items: ExportItem[] = [];
  const counts: VaultExportCounts = { notes: 0, secrets: 0, seals: 0, authenticators: 0, attachments: 0 };
  const categoryBytes = { notes: 0, secrets: 0, seals: 0, authenticators: 0 };
  const entrySizes: Record<string, number> = {};
  const attachments: AttachmentSource[] = [];
  const tagIds = new Set<string>();
  const addItem = (item: Omit<ExportItem, 'ordinal'>) => items.push({ ...item, ordinal: items.length });

  for (const category of VAULT_EXPORT_CATEGORIES) {
    if (!selection[category]) continue;
    const rendered = await renderCategory(db, userId, category);
    const recordBytes = byteLength(rendered.records.map((record) => record.line));
    counts[category] = rendered.records.length;
    entrySizes[ARCHIVE_PATH.records(category)] = recordBytes;
    categoryBytes[category] = rendered.attachments.reduce((total, { portable }) => total + portable.size, recordBytes);
    for (const record of rendered.records)
      addItem({
        kind: CATEGORY_KIND[category],
        resourceId: record.id,
        sourceDigest: record.sourceDigest,
        bytes: record.line.byteLength,
      });
    rendered.tagIds.forEach((id) => tagIds.add(id));
    attachments.push(...rendered.attachments);
  }

  const tags = await captureTags(db, userId, [...tagIds]);
  entrySizes[ARCHIVE_PATH.tags] = jsonDocument(tags).byteLength;
  for (const tag of tags)
    addItem({
      kind: 'tag',
      resourceId: tag.sourceId,
      sourceDigest: digest(tag),
      bytes: jsonDocument(tag).byteLength,
    });

  attachments.sort((a, b) => a.portable.id.localeCompare(b.portable.id));
  counts.attachments = attachments.length;
  entrySizes[ARCHIVE_PATH.attachmentIndex] = byteLength(attachments.map(({ portable }) => jsonLine(portable)));
  for (const { portable, internal } of attachments) {
    addItem({ kind: 'attachment', resourceId: portable.id, sourceDigest: digest(internal), bytes: portable.size });
    entrySizes[ARCHIVE_PATH.attachment(portable.id)] = portable.size;
  }
  return { items, counts, categoryBytes, entrySizes, tagCount: tags.length, attachments };
}

/** The archive's entries in the order they are written, and where to fetch each one. */
function planEntries(operationId: string, selection: VaultExportSelection, inventory: Inventory) {
  const { counts, entrySizes, tagCount, attachments } = inventory;
  const entry = (
    path: string,
    route: string,
    category: VaultExportEntryPlan['category'],
    itemCount: number,
  ): VaultExportEntryPlan => ({
    path,
    size: entrySizes[path],
    url: `/api/vault-export/${operationId}/${route}`,
    category,
    itemCount,
  });
  return [
    ...(entrySizes[ARCHIVE_PATH.profile] === undefined ? [] : [entry(ARCHIVE_PATH.profile, 'profile', 'profile', 1)]),
    ...VAULT_EXPORT_CATEGORIES.filter((category) => selection[category]).map((category) =>
      entry(ARCHIVE_PATH.records(category), category, category, counts[category]),
    ),
    entry(ARCHIVE_PATH.tags, 'tags', 'tags', tagCount),
    entry(ARCHIVE_PATH.attachmentIndex, 'attachment-index', 'attachments', attachments.length),
    ...attachments.map(({ portable: { id } }) =>
      entry(ARCHIVE_PATH.attachment(id), `attachment/${id}`, 'attachments', 1),
    ),
  ];
}

function estimatedEncryptedBytes(plainBytes: number): number {
  const tarHeaders = 512 * 12;
  const framed = plainBytes + tarHeaders;
  return 68 + framed + Math.ceil(framed / (1024 * 1024)) * 17;
}

export async function beginVaultExport(
  userId: string,
  selection: VaultExportSelection,
): Promise<VaultExportBeginResult> {
  if (!VAULT_EXPORT_CATEGORIES.some((category) => selection[category])) throw new VaultExportError('INVALID_SELECTION');
  return withVaultRead(userId, async (state) => {
    const db = getDb();
    const now = new Date();
    await cleanupVaultExports(db);
    const encrypted = selectsEncrypted(selection);
    if (encrypted && state.activeRotationId) throw new VaultExportError('ROTATION_IN_PROGRESS');
    const [profile] = await db.select().from(encryptionProfiles).where(eq(encryptionProfiles.userId, userId)).limit(1);
    if (encrypted && !profile) throw new VaultExportError('PROFILE_REQUIRED');
    if (encrypted && !profile?.vaultKeyId) throw new VaultExportError('VAULT_ID_REQUIRED');

    const inventory = await takeInventory(db, userId, selection);
    // An archive the importer would refuse is not a backup.
    if (inventory.items.length > MAX_EXPORT_ITEMS || inventory.attachments.length > VAULT_IMPORT_LIMITS.maxAttachments)
      throw new VaultExportError('LIMIT');
    const { counts, categoryBytes, entrySizes } = inventory;
    if (encrypted && profile) entrySizes[ARCHIVE_PATH.profile] = jsonDocument(profileDocument(profile)).byteLength;

    const operationId = uuidv7();
    const expiresAt = new Date(now.getTime() + EXPORT_LIFETIME_MS);
    await db.insert(vaultExports).values({
      id: operationId,
      userId,
      generation: state.generation,
      profileId: profile?.id ?? null,
      profileDigest: profile ? digest(profileDocument(profile)) : null,
      vaultKeyId: profile?.vaultKeyId ?? null,
      selection,
      counts,
      entrySizes,
      status: 'active',
      createdAt: now,
      updatedAt: now,
      expiresAt,
    });
    for (const batch of chunks(inventory.items, 1_000))
      await db.insert(vaultExportItems).values(batch.map((item) => ({ exportId: operationId, ...item })));

    const plainBytes = Object.values(entrySizes).reduce((total, size) => total + size, 0);
    return {
      operationId,
      generation: state.generation,
      filename: `signote-vault-${now.toISOString().slice(0, 10)}.snvault`,
      createdAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
      entries: planEntries(operationId, selection, inventory),
      manifest: {
        type: 'signote-vault-export',
        formatVersion: VAULT_EXPORT_FORMAT_VERSION,
        minimumReaderVersion: VAULT_EXPORT_MIN_READER_VERSION,
        exportId: operationId,
        createdAt: now.toISOString(),
        source: {
          schemaVersion: 1,
          profileId: profile?.id ?? null,
          encryptionGeneration: state.generation,
          vaultKeyId: profile?.vaultKeyId ?? null,
        },
        selection: VAULT_EXPORT_CATEGORIES.filter((category) => selection[category]),
        counts,
        categoryBytes,
        includesRetainedDeletedRecords: true,
      },
      estimatedArchiveBytes: estimatedEncryptedBytes(plainBytes),
    };
  });
}
