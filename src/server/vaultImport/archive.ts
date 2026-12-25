import { createHash } from 'node:crypto';

import { MAX_USER_STORAGE } from '@/config/fileConstants';
import { ARCHIVE_PATH } from '@/lib/vaultBackup/categories';
import { VAULT_IMPORT_LIMITS } from '@/lib/vaultBackup/importSchemas';
import type { VaultImportAnalysis } from '@/lib/vaultBackup/importTypes';
import { vaultExportManifestBase, vaultExportManifestWithoutDigest } from '@/lib/vaultBackup/manifest';
import { VaultImportError } from './errors';

function assertArchive(valid: boolean): asserts valid {
  if (!valid) throw new VaultImportError('INVALID_ARCHIVE');
}

const allDistinct = (values: string[]) => new Set(values).size === values.length;

/**
 * Checks what the schemas cannot: that the manifest is the one its digest names,
 * and that it, the tags and the attachments all describe the same archive.
 */
export function assertArchiveStructure({ manifest, profile, tags, attachments }: VaultImportAnalysis) {
  const digest = createHash('sha256')
    .update(JSON.stringify(vaultExportManifestWithoutDigest(vaultExportManifestBase(manifest), manifest.entries)))
    .digest('hex');
  assertArchive(digest === manifest.digest);
  assertArchive(allDistinct(manifest.selection));

  const { counts } = manifest;
  const recordCount = counts.notes + counts.secrets + counts.seals + counts.authenticators;
  if (recordCount > VAULT_IMPORT_LIMITS.maxRecords || counts.attachments > VAULT_IMPORT_LIMITS.maxAttachments)
    throw new VaultImportError('LIMIT');
  assertArchive(counts.attachments === attachments.length);
  if (manifest.totals.attachmentBytes > MAX_USER_STORAGE) throw new VaultImportError('LIMIT');

  const encrypted = manifest.selection.some((category) => category !== 'notes');
  assertArchive(!encrypted || profile !== null);
  assertArchive(!profile || manifest.source.vaultKeyId === profile.vaultKeyId);

  const expectedPaths = new Set<string>([
    ARCHIVE_PATH.tags,
    ARCHIVE_PATH.attachmentIndex,
    ...(profile ? [ARCHIVE_PATH.profile] : []),
    ...manifest.selection.map(ARCHIVE_PATH.records),
    ...attachments.map((attachment) => ARCHIVE_PATH.attachment(attachment.id)),
  ]);
  const entryByPath = new Map(manifest.entries.map((entry) => [entry.path, entry]));
  assertArchive(manifest.entries.length === expectedPaths.size);
  assertArchive([...expectedPaths].every((path) => entryByPath.has(path)));

  assertArchive(allDistinct(tags.map((tag) => tag.sourceId)));
  assertArchive(allDistinct(tags.map((tag) => tag.normalizedName)));
  assertArchive(allDistinct(attachments.map((attachment) => attachment.id)));

  let attachmentBytes = 0;
  for (const attachment of attachments) {
    const entry = entryByPath.get(ARCHIVE_PATH.attachment(attachment.id));
    assertArchive(entry?.bytes === attachment.size && entry.sha256 === attachment.checksum);
    attachmentBytes += attachment.size;
  }
  assertArchive(attachmentBytes === manifest.totals.attachmentBytes);
}
