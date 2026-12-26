import { and, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';

import { raiseSyncFloor } from '@/db/changes';
import { getDb } from '@/db/client';
import { withVaultWrite } from '@/db/encryptionState';
import {
  authIdentities,
  encryptionProfiles,
  encryptionRotations,
  fileAttachments,
  notes,
  notificationPreferences,
  otpRecords,
  passkeyCredentials,
  rotationCleanup,
  rotationItems,
  sealNotes,
  secretNotes,
  securityPreferences,
  syncReceipts,
  syncTombstones,
  users,
  tags,
  vaultExports,
  vaultImportItems,
  vaultImports,
} from '@/db/schema';
import { reconcileFiles } from './fileMentions';
import { revokeAllOtherSessions } from './authSessions';

// Version and tag-join rows go with their parents via ON DELETE CASCADE, and the
// files only they mentioned are queued for deletion.

const eraseTier = (userId: string, table: typeof notes | typeof secretNotes | typeof sealNotes) =>
  withVaultWrite(userId, async () => {
    const db = getDb();
    await db.delete(table).where(eq(table.userId, userId));
    await raiseSyncFloor(db, userId);
    await reconcileFiles(userId);
  });

export const eraseSeals = (userId: string) => eraseTier(userId, sealNotes);
export const eraseSecrets = (userId: string) => eraseTier(userId, secretNotes);
export const eraseNotes = (userId: string) => eraseTier(userId, notes);

/** Authenticator rows are keyed only by `userId`; nothing cascades from `users`
 *  today, so without this step a wipe would leave orphaned ciphertext behind. */
export const eraseOtp = (userId: string) =>
  withVaultWrite(userId, async () => getDb().delete(otpRecords).where(eq(otpRecords.userId, userId)));

export const eraseEncryptionProfile = (userId: string) =>
  withVaultWrite(userId, async () => {
    const db = getDb();
    await db.delete(encryptionProfiles).where(eq(encryptionProfiles.userId, userId));
    // Encrypted uploads still waiting for their note have lost their key with the profile.
    await db
      .update(fileAttachments)
      .set({ deletedAt: new Date() })
      .where(
        and(
          eq(fileAttachments.userId, userId),
          eq(fileAttachments.encrypted, true),
          isNull(fileAttachments.noteId),
          isNull(fileAttachments.deletedAt),
        ),
      );
  });

/**
 * Rotation staging outlives its operation. A committed rotation keeps its
 * `rotation_items` — a complete copy of every re-encrypted Secret, Seal, Seal
 * version and Authenticator payload — until the object sweep has reclaimed the
 * obsolete objects and flips the phase to `cleaned`. Erasure must not wait on a
 * cron: drop the staged ciphertext here.
 *
 * The operation rows themselves hold only digests and counts, and they are what
 * `rotation_cleanup` cascades from, so an operation with objects still queued is
 * kept until that queue drains (`cleanup()` retires the drained, user-less rows).
 * `withVaultWrite` has already established that none of them is active.
 */
async function eraseRotationStaging(db: ReturnType<typeof getDb>, userId: string) {
  const rotations = await db
    .select({ id: encryptionRotations.id })
    .from(encryptionRotations)
    .where(eq(encryptionRotations.userId, userId));
  if (!rotations.length) return;
  const ids = rotations.map((row) => row.id);
  await db.delete(rotationItems).where(inArray(rotationItems.operationId, ids));
  await db.update(encryptionRotations).set({ pendingMaterial: null }).where(inArray(encryptionRotations.id, ids));
  await db
    .delete(encryptionRotations)
    .where(
      and(
        inArray(encryptionRotations.id, ids),
        sql`not exists (select 1 from ${rotationCleanup} where ${rotationCleanup.operationId} = ${encryptionRotations.id})`,
      ),
    );
}

/**
 * An import holds what it read from the archive — whole Notes, tag names, file
 * names, the encryption profile — until the daily sweep, committed or not. Only
 * what the sweep needs to delete the objects that nothing else answers for is
 * left to it; the objects of a committed import belong to `file_attachments`.
 */
async function eraseVaultImports(db: ReturnType<typeof getDb>, userId: string) {
  const imports = await db
    .select({ id: vaultImports.id, phase: vaultImports.phase })
    .from(vaultImports)
    .where(eq(vaultImports.userId, userId));
  if (!imports.length) return;
  const ids = imports.map((row) => row.id);
  const committed = imports.filter((row) => row.phase === 'committed').map((row) => row.id);
  await db
    .delete(vaultImportItems)
    .where(
      and(
        inArray(vaultImportItems.importId, ids),
        or(
          isNull(vaultImportItems.stageKey),
          and(inArray(vaultImportItems.importId, committed), eq(vaultImportItems.fileVerified, true)),
        ),
      ),
    );
  await db.update(vaultImportItems).set({ payload: null }).where(inArray(vaultImportItems.importId, ids));
  await db.update(vaultImports).set({ profile: null }).where(inArray(vaultImports.id, ids));
  await db
    .update(vaultImports)
    .set({ phase: 'aborted' })
    .where(and(inArray(vaultImports.id, ids), ne(vaultImports.phase, 'committed')));
  await db
    .delete(vaultImports)
    .where(
      and(
        inArray(vaultImports.id, ids),
        sql`not exists (select 1 from ${vaultImportItems} where ${vaultImportItems.importId} = ${vaultImports.id})`,
      ),
    );
}

export const eraseAccount = async (userId: string) => {
  await withVaultWrite(userId, async () => {
    const db = getDb();
    // Keep the database side of account erasure in one fenced transaction.
    // File rows remain as soft-deleted storage work until the object-store
    // cleanup pass can remove their objects safely.
    await db
      .update(fileAttachments)
      .set({ deletedAt: new Date() })
      .where(and(eq(fileAttachments.userId, userId), isNull(fileAttachments.deletedAt)));
    await db.delete(sealNotes).where(eq(sealNotes.userId, userId));
    await db.delete(secretNotes).where(eq(secretNotes.userId, userId));
    await db.delete(notes).where(eq(notes.userId, userId));
    await db.delete(syncTombstones).where(eq(syncTombstones.userId, userId));
    await db.delete(syncReceipts).where(eq(syncReceipts.userId, userId));
    await raiseSyncFloor(db, userId);
    await db.delete(otpRecords).where(eq(otpRecords.userId, userId));
    await eraseRotationStaging(db, userId);
    await db.delete(encryptionProfiles).where(eq(encryptionProfiles.userId, userId));
    await db.delete(authIdentities).where(eq(authIdentities.userId, userId));
    await db.delete(notificationPreferences).where(eq(notificationPreferences.userId, userId));
    await db.delete(securityPreferences).where(eq(securityPreferences.userId, userId));
    await db.delete(passkeyCredentials).where(eq(passkeyCredentials.userId, userId));
    await db.delete(tags).where(eq(tags.userId, userId));
    await db.delete(vaultExports).where(eq(vaultExports.userId, userId));
    await eraseVaultImports(db, userId);
    // Retain the epoch tombstone: deleting it would make old epoch-zero tokens
    // valid again while their signed JWTs are still within their lifetime.
    await revokeAllOtherSessions(userId, '');
    await db.delete(users).where(eq(users.id, userId));
  });
};
