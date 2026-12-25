import { eq, sql } from 'drizzle-orm';

import { withAccountLock } from '@/db/encryptionState';
import { encryptionRotations, rotationItems } from '@/db/schema';
import { digest, RotationError, type Actor, type FileKind, type Worker } from './contracts';
import { fileValue, itemWhere, type RotationContext, type RotationOperations } from './operation';

/** Re-encrypted attachments: the browser uploads each one straight to the object store, then has it verified. */
export function createRotationFiles({ storage, limits, now }: RotationContext, operations: RotationOperations) {
  const { budget, worker, getItem, touch, queue, stageValue } = operations;
  /** Drop a reservation whose stored object cannot be accepted, so the next
   * `reserveFile` allocates a new key for the same content.
   *
   * The object is queued rather than deleted: an upload grant for it may still
   * be in flight, and deleting now would let that delayed PUT recreate an
   * object nothing tracks. Quota therefore stays charged until grant-safe
   * cleanup succeeds, exactly as it does for a cancelled reservation.
   */
  async function retireGrant(actor: Actor, token: Worker, ref: { kind: FileKind; resourceId: string }, key: string) {
    try {
      await withAccountLock(actor.userId, async (db, state) => {
        const op = await worker(db, actor, token, state);
        const item = await getItem(db, op.id, ref);
        // A concurrent attempt may already have retired or superseded this
        // grant, and a staged item's object was accepted and must be kept.
        if (!item.fileGrant || item.fileGrant.key !== key || item.replacementDigest !== null) return;
        await queue(db, op, item.fileGrant.key, item.grantExpiresAt ?? now(), item.fileGrant.bytes);
        await db.update(rotationItems).set({ fileGrant: null, grantExpiresAt: null }).where(itemWhere(op.id, ref));
      });
    } catch {
      // Never mask the verification failure that brought us here. `abort` still
      // queues the grant, and the next finalize attempt retries this retirement.
    }
  }

  return {
    async sourceFile(actor: Actor, token: Worker, resourceId: string, kind: FileKind = 'file') {
      return withAccountLock(actor.userId, async (db, state) => {
        const op = await worker(db, actor, token, state);
        const source = fileValue((await getItem(db, op.id, { kind, resourceId })).source);
        return {
          url: await storage.sourceReadGrant(source.key, limits.grantSeconds),
          bytes: source.bytes,
          iv: source.iv,
        };
      });
    },
    async reserveFile(
      actor: Actor,
      token: Worker,
      resourceId: string,
      input: { iv: string; bytes: number; checksum: string },
      kind: FileKind = 'file',
    ) {
      budget(input);
      return withAccountLock(actor.userId, async (db, state) => {
        const op = await worker(db, actor, token, state);
        const ref = { kind, resourceId };
        const item = await getItem(db, op.id, ref);
        // Re-keyed under the Seal's new note key, which is the staged wrapper.
        // Nothing may be uploaded against a key that does not exist yet.
        if (item.kind === 'seal-file') {
          const wrapper = await getItem(db, op.id, { kind: 'seal-wrapper', resourceId: item.parentId! });
          if (!wrapper.replacementDigest || wrapper.replacement === null) throw new RotationError('INCOMPLETE');
        }
        const source = fileValue(item.source);
        if (
          input.bytes !== source.bytes ||
          Buffer.from(input.iv, 'base64').length !== 12 ||
          Buffer.from(input.iv, 'base64').toString('base64') !== input.iv ||
          input.iv === source.iv
        )
          throw new RotationError('INVALID_INPUT');
        if (item.replacementDigest) throw new RotationError('CONFLICT');
        let grant = item.fileGrant;
        if (!grant || grant.iv !== input.iv || grant.bytes !== input.bytes || grant.checksum !== input.checksum) {
          // Cancel/restart cannot reset the account's temporary storage quota.
          // Reservations remain charged until grant-safe cleanup succeeds.
          const [usage] = await db
            .select({ bytes: sql<number>`coalesce(sum(${encryptionRotations.reservedFileBytes}), 0)::bigint` })
            .from(encryptionRotations)
            .where(eq(encryptionRotations.userId, actor.userId));
          if (Number(usage.bytes) + input.bytes > limits.maxTemporaryFileBytes) throw new RotationError('LIMIT');
          if (grant) await queue(db, op, grant.key, item.grantExpiresAt ?? now(), grant.bytes);
          grant = { ...storage.allocate(op.id, input.bytes, input.checksum), iv: input.iv };
          await touch(db, op, { reservedFileBytes: op.reservedFileBytes + input.bytes });
        }
        // A buffer beyond URL expiry covers signing/clock precision and prevents
        // queued garbage from being deleted while an old grant can recreate it.
        const expires = new Date(now().getTime() + (limits.grantSeconds + 60) * 1000);
        await db.update(rotationItems).set({ fileGrant: grant, grantExpiresAt: expires }).where(itemWhere(op.id, ref));
        return { object: grant, grant: await storage.uploadGrant(grant, limits.grantSeconds), expiresAt: expires };
      });
    },
    async finalizeFile(
      actor: Actor,
      token: Worker,
      resourceId: string,
      key: string,
      stageKey: string,
      kind: FileKind = 'file',
    ) {
      // No storage I/O in the account's activation transaction. Verification is
      // followed by a new locked generation/fence/reference check.
      const inspected = await withAccountLock(actor.userId, async (db, state) => {
        const op = await worker(db, actor, token, state);
        const item = await getItem(db, op.id, { kind, resourceId });
        if (!item.fileGrant || item.fileGrant.key !== key) throw new RotationError('CONFLICT');
        return { grant: item.fileGrant, source: fileValue(item.source) };
      });
      const sourceInfo = await storage.inspectSource(inspected.source.key);
      if (sourceInfo.bytes !== inspected.source.bytes) throw new RotationError('SOURCE_CORRUPT');
      let verified: { etag: string };
      try {
        verified = await storage.verify(inspected.grant);
      } catch (error) {
        // The bytes at this key are not the bytes we asked for, and conditional
        // create means they can never be replaced — so a retry that reused this
        // reservation would fail forever on a 412. Retire the key instead, and
        // let the next `reserveFile` allocate a fresh one for the same content.
        await retireGrant(actor, token, { kind, resourceId }, key);
        throw error;
      }
      return withAccountLock(actor.userId, async (db, state) => {
        const op = await worker(db, actor, token, state);
        const item = await getItem(db, op.id, { kind, resourceId });
        if (!item.fileGrant || digest(item.fileGrant) !== digest(inspected.grant)) throw new RotationError('CONFLICT');
        const staged = await stageValue(db, op, item, { ...item.fileGrant, etag: verified.etag }, stageKey);
        await db.update(rotationItems).set({ fileVerified: true }).where(itemWhere(op.id, item));
        return { ...staged, fileVerified: true };
      });
    },
    async stagedFile(actor: Actor, token: Worker, resourceId: string, kind: FileKind = 'file') {
      return withAccountLock(actor.userId, async (db, state) => {
        const op = await worker(db, actor, token, state);
        const item = await getItem(db, op.id, { kind, resourceId });
        if (!item.fileVerified || !item.replacementDigest) throw new RotationError('INCOMPLETE');
        const file = fileValue(item.replacement);
        return {
          url: await storage.readGrant(file, limits.grantSeconds),
          iv: file.iv,
          bytes: file.bytes,
          replacementDigest: item.replacementDigest,
        };
      });
    },
  };
}
