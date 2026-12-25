import { and, eq, isNull, sql, type SQLWrapper } from 'drizzle-orm';

import { getDb, type Db } from '@/db/client';
import { withVaultRead, type EncryptionState } from '@/db/encryptionState';
import {
  encryptionProfiles,
  fileAttachments,
  notes,
  noteVersions,
  otpRecords,
  sealNotes,
  sealNoteVersions,
  secretNotes,
  secretNoteVersions,
  type NoteTier,
} from '@/db/schema';
import { TIER_TABLES } from '@/db/tierTables';
import type { VaultExportAvailability, VaultExportSummary } from '@/lib/vaultBackup/exportTypes';

// Rough JSON overhead per record and per history version on top of the
// measured text: keys, timestamps, flags, refs. The summary is an estimate.
const RECORD_OVERHEAD = 400;
const VERSION_OVERHEAD = 80;

const textBytes = (column: SQLWrapper) => sql`octet_length(${column})`;
const jsonBytes = (column: SQLWrapper) => sql`coalesce(octet_length(${column}::text), 0)`;
/** A row count and the total of `bytes` over those rows. */
const measure = (bytes: SQLWrapper) => ({
  count: sql<number>`count(*)::int`,
  bytes: sql<number>`coalesce(sum(${bytes}), 0)::bigint`,
});

const CONTENT_BYTES = {
  note: { head: textBytes(notes.content), version: textBytes(noteVersions.content) },
  secret: { head: jsonBytes(secretNotes.encryptedBody), version: jsonBytes(secretNoteVersions.encryptedBody) },
  seal: {
    head: sql`${jsonBytes(sealNotes.encryptedBody)} + ${jsonBytes(sealNotes.wrappedNoteKey)}`,
    version: jsonBytes(sealNoteVersions.encryptedBody),
  },
} satisfies Record<NoteTier, unknown>;

/**
 * Counts and estimated sizes, from aggregates. Rendering every record (as
 * `beginVaultExport` must) would read the whole vault, history included, on
 * every visit to the export page just to print a few numbers.
 */
async function summarizeTier(db: Db, userId: string, kind: NoteTier) {
  const { heads, versions } = TIER_TABLES[kind];
  const content = CONTENT_BYTES[kind];
  const [records] = await db
    .select(measure(sql`${textBytes(heads.title)} + ${content.head}`))
    .from(heads)
    .where(eq(heads.userId, userId));
  const [history] = await db
    .select(measure(sql`${textBytes(versions.title)} + ${content.version}`))
    .from(versions)
    .where(eq(versions.userId, userId));
  const [files] = await db
    .select(measure(fileAttachments.size))
    .from(fileAttachments)
    .where(
      and(
        eq(fileAttachments.userId, userId),
        eq(fileAttachments.noteTier, kind),
        isNull(fileAttachments.deletedAt),
        isNull(fileAttachments.storageDeletedAt),
      ),
    );
  return {
    count: records.count,
    attachmentCount: files.count,
    estimatedBytes:
      Number(records.bytes) +
      records.count * RECORD_OVERHEAD +
      Number(history.bytes) +
      history.count * VERSION_OVERHEAD +
      Number(files.bytes),
  };
}

async function summarizeAuthenticators(db: Db, userId: string) {
  const [records] = await db
    .select(measure(jsonBytes(otpRecords.payload)))
    .from(otpRecords)
    .where(eq(otpRecords.userId, userId));
  return {
    count: records.count,
    attachmentCount: 0,
    estimatedBytes: Number(records.bytes) + records.count * RECORD_OVERHEAD,
  };
}

/** Whether this vault can be exported right now, and what stands in the way. */
async function availabilityOf(db: Db, state: EncryptionState, available: boolean): Promise<VaultExportAvailability> {
  const [profile] = await db
    .select({ vaultKeyId: encryptionProfiles.vaultKeyId })
    .from(encryptionProfiles)
    .where(eq(encryptionProfiles.userId, state.userId))
    .limit(1);
  return {
    available,
    profileExists: !!profile,
    vaultKeyId: profile?.vaultKeyId ?? null,
    rotationInProgress: state.activeRotationId !== null,
  };
}

export const getVaultExportAvailability = (userId: string, available: boolean): Promise<VaultExportAvailability> =>
  withVaultRead(userId, (state) => availabilityOf(getDb(), state, available));

export const getVaultExportSummary = (userId: string, available: boolean): Promise<VaultExportSummary> =>
  withVaultRead(userId, async (state) => {
    const db = getDb();
    const [availability, notesSummary, secretsSummary, sealsSummary, authenticatorsSummary] = await Promise.all([
      availabilityOf(db, state, available),
      summarizeTier(db, userId, 'note'),
      summarizeTier(db, userId, 'secret'),
      summarizeTier(db, userId, 'seal'),
      summarizeAuthenticators(db, userId),
    ]);
    return {
      ...availability,
      categories: {
        notes: notesSummary,
        secrets: secretsSummary,
        seals: sealsSummary,
        authenticators: authenticatorsSummary,
      },
    };
  });
