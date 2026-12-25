import type { Db } from '@/db/client';
import type { encryptionProfiles, VaultExportCategory } from '@/db/schema';
import { CATEGORY_KIND } from '@/lib/vaultBackup/categories';
import { digest } from '@/server/rotation/contracts';
import { groupBy } from '@/utils/collections';
import { captureAuthenticators, captureTier, type AttachmentSource } from './capture';

/** The exact bytes that go into an archive, and the digests that fence them. */

const encoder = new TextEncoder();
export const jsonDocument = (value: unknown) => encoder.encode(JSON.stringify(value));
export const jsonLine = (value: unknown) => encoder.encode(`${JSON.stringify(value)}\n`);
export const byteLength = (values: Uint8Array[]) => values.reduce((total, value) => total + value.byteLength, 0);

/** `sourceDigest` covers the record and everything that travels with it. */
export type RenderedRecord = { id: string; line: Uint8Array; sourceDigest: string };

/** A category's records as archive lines. All of them unless `ids` are given. */
export async function renderCategory(
  db: Db,
  userId: string,
  category: VaultExportCategory,
  ids?: string[],
): Promise<{ records: RenderedRecord[]; tagIds: string[]; attachments: AttachmentSource[] }> {
  if (category === 'authenticators') {
    const records = await captureAuthenticators(db, userId, ids);
    return {
      records: records.map((record) => ({ id: record.id, line: jsonLine(record), sourceDigest: digest(record) })),
      tagIds: [],
      attachments: [],
    };
  }
  const { records, attachments } = await captureTier(db, userId, CATEGORY_KIND[category], ids);
  const byOwner = groupBy(attachments, ({ portable }) => portable.owner.recordId);
  return {
    records: records.map((record) => ({
      id: record.id,
      line: jsonLine(record),
      sourceDigest: digest({ record, attachments: (byOwner.get(record.id) ?? []).map(({ portable }) => portable) }),
    })),
    tagIds: records.flatMap((record) => record.tagRefs),
    attachments,
  };
}

export function profileDocument(profile: typeof encryptionProfiles.$inferSelect) {
  return {
    type: 'signote-encryption-profile',
    formatVersion: 1,
    version: profile.version,
    serverShare: profile.serverShare,
    salt: profile.salt,
    kdf: profile.kdf,
    keyCheck: profile.keyCheck,
    vaultKeyId: profile.vaultKeyId,
  };
}
