import { eq } from 'drizzle-orm';

import { ALLOWED_MIME_TYPES } from '@/config/fileConstants';
import { withAccountLock } from '@/db/encryptionState';
import { vaultImportItems, vaultImports } from '@/db/schema';
import { VAULT_IMPORT_LIMITS, portableAttachmentSchema } from '@/lib/vaultBackup/importSchemas';
import { VaultImportError } from './errors';
import type { VaultImportObjectStore } from './objectStore';
import { findItem, itemIs, markReadyIfComplete, owned, type Actor } from './operation';

/**
 * Attachments go from the browser straight to the object store. The account
 * lock is never held while talking to the store: each step reads under the
 * lock, does its transfer, and re-checks what it read before recording it.
 */
export const createAttachmentStaging = (storage: VaultImportObjectStore) => ({
  async attachmentGrant(actor: Actor, operationId: string, attachmentId: string) {
    const object = await withAccountLock(actor.userId, async (db, state) => {
      const operation = await owned(db, actor, operationId, ['staging']);
      if (state.generation !== operation.generation) throw new VaultImportError('DESTINATION_CHANGED');
      const item = await findItem(db, operationId, 'attachment', attachmentId);
      if (!item || !item.checksum || item.fileVerified) throw new VaultImportError('CONFLICT');
      const allocated = item.stageKey
        ? { key: item.stageKey, bytes: item.bytes, checksum: item.checksum }
        : storage.allocate(operationId, item.bytes, item.checksum);
      const grantExpiresAt = new Date(
        Date.now() + VAULT_IMPORT_LIMITS.grantSeconds * 1000 + VAULT_IMPORT_LIMITS.cleanupGraceMs,
      );
      await db
        .update(vaultImportItems)
        .set({ stageKey: allocated.key, grantExpiresAt })
        .where(itemIs(operationId, 'attachment', attachmentId));
      // Plaintext files are served with their stored Content-Type, so the
      // object gets the recorded one — when it is a type an upload could have.
      const { encrypted, mimeType } = portableAttachmentSchema.parse(item.payload);
      const contentType = !encrypted && ALLOWED_MIME_TYPES.has(mimeType) ? mimeType : 'application/octet-stream';
      return { ...allocated, contentType };
    });
    return {
      ...(await storage.uploadGrant(object, VAULT_IMPORT_LIMITS.grantSeconds)),
      expiresIn: VAULT_IMPORT_LIMITS.grantSeconds,
    };
  },

  async verifyAttachment(actor: Actor, operationId: string, attachmentId: string) {
    const { stageKey, checksum, bytes } = await withAccountLock(actor.userId, async (db) => {
      await owned(db, actor, operationId, ['staging']);
      const item = await findItem(db, operationId, 'attachment', attachmentId);
      if (!item?.stageKey || !item.checksum) throw new VaultImportError('CONFLICT');
      return { stageKey: item.stageKey, checksum: item.checksum, bytes: item.bytes };
    });
    const { etag } = await storage.verify({ key: stageKey, bytes, checksum }).catch(() => {
      throw new VaultImportError('STORAGE_MISMATCH');
    });
    return withAccountLock(actor.userId, async (db) => {
      const operation = await owned(db, actor, operationId, ['staging']);
      const item = await findItem(db, operationId, 'attachment', attachmentId);
      if (!item || item.stageKey !== stageKey || item.checksum !== checksum) throw new VaultImportError('CONFLICT');
      if (!item.fileVerified) {
        const attachments = operation.stagedCounts.attachments + 1;
        if (attachments > (operation.expectedCounts?.attachments ?? 0)) throw new VaultImportError('INVALID_ARCHIVE');
        await db
          .update(vaultImportItems)
          .set({ fileVerified: true, etag })
          .where(itemIs(operationId, 'attachment', attachmentId));
        await db
          .update(vaultImports)
          .set({
            verifiedAttachmentBytes: operation.verifiedAttachmentBytes + item.bytes,
            stagedCounts: { ...operation.stagedCounts, attachments },
            updatedAt: new Date(),
          })
          .where(eq(vaultImports.id, operationId));
      }
      await markReadyIfComplete(db, operationId);
      return { verified: true as const };
    });
  },
});
