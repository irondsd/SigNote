import { and, eq, isNull, sql } from 'drizzle-orm';

import { raiseSyncFloor } from '@/db/changes';
import { withAccountLock } from '@/db/encryptionState';
import {
  encryptionProfiles,
  encryptionRotations,
  encryptionStates,
  fileAttachments,
  otpRecords,
  sealNotes,
  sealNoteVersions,
  secretNotes,
  secretNoteVersions,
} from '@/db/schema';
import { digest, isFileKind, RotationError, type Actor, type Worker } from './contracts';
import { captureInventory } from './inventory';
import {
  committed,
  fileValue,
  verifiedFileValue,
  type Item,
  type RotationContext,
  type RotationOperations,
} from './operation';

/**
 * Activation: every staged replacement, the new key material and the new
 * generation become current in one transaction, or none of them do.
 */
export function createRotationCommit(
  { storage, limits, now, commitCheckpoint }: RotationContext,
  { owned, worker, allItems, queue, statusValue }: RotationOperations,
) {
  return {
    async commit(actor: Actor, token: Worker) {
      // Resolve retries before origin I/O: a committed receipt needs no old keys
      // or objects, even after all obsolete data has been cleaned.
      const preparation = await withAccountLock(actor.userId, async (db, state) => {
        const op = await owned(db, actor, token.operationId);
        if (committed(op)) return { receipt: statusValue(op), files: [] as Item[] };
        await worker(db, actor, token, state);
        if (op.phase !== 'ready') throw new RotationError(op.recoveryDigest ? 'INCOMPLETE' : 'RECOVERY_REQUIRED');
        return { receipt: null, files: (await allItems(db, op.id)).filter((item) => isFileKind(item.kind)) };
      });
      if (preparation.receipt) return preparation.receipt;
      for (const item of preparation.files) {
        const source = fileValue(item.source);
        const replacement = verifiedFileValue(item.replacement);
        if ((await storage.inspectSource(source.key)).bytes !== source.bytes) throw new RotationError('SOURCE_CORRUPT');
        // Length and entity tag only. `finalizeFile` already re-hashed these
        // bytes end to end, and conditional create means the object cannot have
        // changed since — so a second full read would add up to 100 MiB of
        // transfer to the one request that must not time out, four times over if
        // `commit` retries.
        await storage.verifyMetadata(replacement);
      }
      return withAccountLock(actor.userId, async (db, state) => {
        const before = await owned(db, actor, token.operationId);
        if (committed(before)) return statusValue(before);
        const op = await worker(db, actor, token, state);
        if (op.phase !== 'ready' || !op.recoveryDigest || !op.pendingMaterial?.vaultKeyId)
          throw new RotationError('INCOMPLETE');
        const [profile] = await db.select().from(encryptionProfiles).where(eq(encryptionProfiles.userId, actor.userId));
        if (!profile || digest(profile) !== op.profileDigest) throw new RotationError('SOURCE_CHANGED');
        const source = await captureInventory(db, actor.userId, limits);
        if (source.inventoryDigest !== op.inventoryDigest || source.entries.length !== op.itemCount)
          throw new RotationError('SOURCE_CHANGED');
        const items = await allItems(db, op.id);
        if (items.length !== source.entries.length) throw new RotationError('INCOMPLETE');
        const sourceMap = new Map(source.entries.map((item) => [`${item.kind}:${item.resourceId}`, item.sourceDigest]));
        for (const item of items) {
          if (
            sourceMap.get(`${item.kind}:${item.resourceId}`) !== item.sourceDigest ||
            !item.replacementDigest ||
            item.verifiedDigest !== item.replacementDigest ||
            digest(item.replacement) !== item.replacementDigest ||
            (isFileKind(item.kind) && !item.fileVerified)
          )
            throw new RotationError('INCOMPLETE');
        }
        for (const file of preparation.files) {
          const current = items.find((item) => item.kind === file.kind && item.resourceId === file.resourceId);
          if (!current || current.replacementDigest !== file.replacementDigest) throw new RotationError('CONFLICT');
        }
        const tables = [
          ['secret', secretNotes, 'encrypted_body'],
          ['secret-version', secretNoteVersions, 'encrypted_body'],
          ['seal', sealNotes, 'encrypted_body'],
          ['seal-version', sealNoteVersions, 'encrypted_body'],
          ['seal-wrapper', sealNotes, 'wrapped_note_key'],
          ['auth', otpRecords, 'payload'],
        ] as const;
        for (const [kind, table, column] of tables) {
          const values = items
            .filter((item) => item.kind === kind)
            .map((item) => ({ id: item.resourceId, value: item.replacement }));
          if (values.length)
            await db.execute(
              sql`update ${table} as target set ${sql.identifier(column)} = replacement.value ${kind === 'auth' ? sql`, revision = target.revision + 1` : sql``} from jsonb_to_recordset(${JSON.stringify(values)}::jsonb) as replacement(id text, value jsonb) where target.user_id = ${actor.userId} and target.id = replacement.id`,
            );
          await commitCheckpoint?.(kind);
        }
        // A `seal-file` now sits under its Seal's key whatever it started on, so
        // its scope and owner are written with the pointer, in the same step.
        const fileValues = items
          .filter((item) => isFileKind(item.kind))
          .map((item) => ({
            id: item.resourceId,
            ...fileValue(item.replacement),
            scope: item.kind === 'seal-file' ? 'seal' : 'vault',
            note: item.kind === 'seal-file' ? item.parentId : null,
          }));
        if (fileValues.length)
          await db.execute(
            sql`update ${fileAttachments} as target set s3_key = replacement.key, encryption_iv = replacement.iv, key_scope = replacement.scope, key_note_id = replacement.note from jsonb_to_recordset(${JSON.stringify(fileValues)}::jsonb) as replacement(id text, key text, iv text, scope text, note text) where target.user_id = ${actor.userId} and target.id = replacement.id`,
          );
        // Seal-keyed uploads never saved into their Seal were left out of the
        // inventory: their key lived only in a local draft under the old MEK.
        // Retired, ordinary soft-delete cleanup removes the objects.
        await db
          .update(fileAttachments)
          .set({ deletedAt: now() })
          .where(
            and(
              eq(fileAttachments.userId, actor.userId),
              eq(fileAttachments.keyScope, 'seal'),
              isNull(fileAttachments.noteId),
              isNull(fileAttachments.deletedAt),
            ),
          );
        await commitCheckpoint?.('files');
        await db
          .update(encryptionProfiles)
          .set({ ...op.pendingMaterial, updatedAt: now() })
          .where(eq(encryptionProfiles.id, op.profileId));
        await commitCheckpoint?.('profile');
        await db
          .update(encryptionStates)
          .set({ generation: op.targetGeneration, activeRotationId: null })
          .where(eq(encryptionStates.userId, actor.userId));
        // The texts are the same, so no `contentRev` moves: an edit waiting on a
        // device is still based on what is there.
        await raiseSyncFloor(db, actor.userId);
        for (const item of items.filter((item) => isFileKind(item.kind)))
          await queue(db, op, fileValue(item.source).key, now(), fileValue(item.source).bytes);
        await commitCheckpoint?.('cleanup');
        const [result] = await db
          .update(encryptionRotations)
          .set({ phase: 'committed', paused: false, committedAt: now(), updatedAt: now(), pendingMaterial: null })
          .where(eq(encryptionRotations.id, op.id))
          .returning();
        await commitCheckpoint?.('receipt');
        return statusValue(result);
      });
    },
  };
}
