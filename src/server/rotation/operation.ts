import { and, asc, eq, gt, isNull, sql } from 'drizzle-orm';

import type { Db } from '@/db/client';
import type { EncryptionState } from '@/db/encryptionState';
import {
  authSessions,
  encryptionRotations,
  encryptionStates,
  rotationCleanup,
  rotationItems,
  type RotationCipherValue,
  type RotationKind,
} from '@/db/schema';
import { digest, jsonBytes, RotationError, type Actor, type RotationLimits, type Worker } from './contracts';
import type { createRotationObjectStore } from './objectStore';

export type Operation = typeof encryptionRotations.$inferSelect;
export type Item = typeof rotationItems.$inferSelect;
export type Ref = { kind: RotationKind; resourceId: string };
type FileValue = { key: string; iv: string; bytes: number; checksum: string; etag?: string };
export type Storage = ReturnType<typeof createRotationObjectStore>;
export const terminal = (op: Operation) => ['committed', 'cleaned', 'aborted'].includes(op.phase);
export const committed = (op: Operation) => op.phase === 'committed' || op.phase === 'cleaned';
export const fileValue = (value: RotationCipherValue): FileValue => {
  if (!value || !('key' in value)) throw new RotationError('SOURCE_CORRUPT');
  return value;
};
/** A staged replacement whose bytes `finalizeFile` read back, so commit can
 * re-identify the object by the entity tag recorded then. A replacement without
 * one was written by an older build and cannot be re-identified; it must be
 * staged again rather than activated on length alone. */
export const verifiedFileValue = (value: RotationCipherValue): FileValue & { etag: string } => {
  const file = fileValue(value);
  if (!file.etag) throw new RotationError('INCOMPLETE');
  return { ...file, etag: file.etag };
};
export const itemWhere = (operationId: string, ref: Ref) =>
  and(
    eq(rotationItems.operationId, operationId),
    eq(rotationItems.kind, ref.kind),
    eq(rotationItems.resourceId, ref.resourceId),
  );

/** What every part of the rotation service is built from. */
export type RotationContext = {
  storage: Storage;
  limits: RotationLimits;
  now: () => Date;
  commitCheckpoint?: (step: string) => void | Promise<void>;
};
export type RotationOperations = ReturnType<typeof createRotationOperations>;

/**
 * Reading, fencing and advancing one rotation. Every function that takes a `db`
 * expects the account lock to be held.
 */
export function createRotationOperations({ limits, now }: RotationContext) {
  const budget = (value: unknown) => {
    if (jsonBytes(value) > limits.maxRequestBytes - 4096) throw new RotationError('LIMIT');
  };
  const statusValue = (op: Operation) => ({
    operationId: op.id,
    phase: op.phase,
    paused: op.paused,
    ownerSid: op.ownerSid,
    workerFence: op.workerFence,
    profileId: op.profileId,
    sourceGeneration: op.sourceGeneration,
    targetGeneration: op.targetGeneration,
    itemCount: op.itemCount,
    sourceBytes: op.sourceBytes,
    fileBytes: op.fileBytes,
    stagedBytes: op.stagedBytes,
    inventoryDigest: op.inventoryDigest,
    recoveryReady: op.recoveryDigest !== null,
    expiresAt: op.expiresAt,
    committedAt: op.committedAt,
    limits,
    // After activation only active material should be used. Do not provide a
    // stale pending-material path from terminal operation status.
    pendingMaterial: terminal(op) ? null : op.pendingMaterial,
  });
  async function owned(db: Db, actor: Actor, id: string) {
    const [op] = await db
      .select()
      .from(encryptionRotations)
      .where(and(eq(encryptionRotations.id, id), eq(encryptionRotations.userId, actor.userId)));
    if (!op) throw new RotationError('NOT_FOUND');
    return op;
  }
  async function sessions(db: Db, actor: Actor, state: EncryptionState) {
    if (
      !actor.sid ||
      state.sessionEpoch === 0 ||
      state.survivingSid !== actor.sid ||
      state.rotationSessionSid !== actor.sid
    )
      throw new RotationError('SESSION_PREREQUISITE');
    const rows = await db
      .select({ id: authSessions.id })
      .from(authSessions)
      .where(
        and(eq(authSessions.userId, actor.userId), isNull(authSessions.revokedAt), gt(authSessions.expiresAt, now())),
      )
      .limit(2);
    if (rows.length !== 1 || rows[0].id !== actor.sid) throw new RotationError('SESSION_PREREQUISITE');
  }
  async function worker(db: Db, actor: Actor, token: Worker, state: EncryptionState, allowPaused = false) {
    const op = await owned(db, actor, token.operationId);
    if (
      terminal(op) ||
      op.ownerSid !== actor.sid ||
      op.workerFence !== token.workerFence ||
      op.sourceGeneration !== token.generation ||
      state.generation !== op.sourceGeneration ||
      state.activeRotationId !== op.id ||
      (op.paused && !allowPaused)
    )
      throw new RotationError('CONFLICT');
    if (op.expiresAt <= now()) throw new RotationError('EXPIRED');
    await sessions(db, actor, state);
    return op;
  }
  async function allItems(db: Db, operationId: string) {
    return db
      .select()
      .from(rotationItems)
      .where(eq(rotationItems.operationId, operationId))
      .orderBy(asc(rotationItems.kind), asc(rotationItems.resourceId));
  }
  async function getItem(db: Db, operationId: string, ref: Ref) {
    const [item] = await db.select().from(rotationItems).where(itemWhere(operationId, ref));
    if (!item) throw new RotationError('NOT_FOUND');
    return item;
  }
  async function touch(db: Db, op: Operation, patch: Partial<typeof encryptionRotations.$inferInsert> = {}) {
    const [next] = await db
      .update(encryptionRotations)
      .set({ ...patch, updatedAt: now(), expiresAt: new Date(now().getTime() + limits.retentionMs) })
      .where(eq(encryptionRotations.id, op.id))
      .returning();
    return next;
  }
  async function queue(db: Db, op: Operation, key: string, notBefore: Date, reservedBytes = 0) {
    await db
      .insert(rotationCleanup)
      .values({ operationId: op.id, userId: op.userId, objectKey: key, notBefore, reservedBytes })
      .onConflictDoNothing({ target: rotationCleanup.objectKey });
  }
  async function abort(db: Db, op: Operation) {
    if (committed(op)) throw new RotationError('CONFLICT');
    if (op.phase === 'aborted') return op;
    for (const item of await allItems(db, op.id))
      if (item.fileGrant) await queue(db, op, item.fileGrant.key, item.grantExpiresAt ?? now(), item.fileGrant.bytes);
    const [result] = await db
      .update(encryptionRotations)
      .set({ phase: 'aborted', pendingMaterial: null, paused: false, updatedAt: now() })
      .where(eq(encryptionRotations.id, op.id))
      .returning();
    await db
      .update(encryptionStates)
      .set({ activeRotationId: null })
      .where(and(eq(encryptionStates.userId, op.userId), eq(encryptionStates.activeRotationId, op.id)));
    await db.delete(rotationItems).where(eq(rotationItems.operationId, op.id));
    return result;
  }
  async function ready(db: Db, op: Operation) {
    const [counts] = await db
      .select({
        total: sql<number>`count(*)::int`,
        incomplete: sql<number>`count(*) filter (where ${rotationItems.replacementDigest} is null or ${rotationItems.verifiedDigest} is distinct from ${rotationItems.replacementDigest} or (${rotationItems.kind} in ('file', 'seal-file') and not ${rotationItems.fileVerified}))::int`,
      })
      .from(rotationItems)
      .where(eq(rotationItems.operationId, op.id));
    const complete = counts.total === op.itemCount && counts.incomplete === 0;
    return touch(db, op, { phase: complete && op.recoveryDigest ? 'ready' : 'migrating' });
  }
  async function stageValue(db: Db, op: Operation, item: Item, value: RotationCipherValue, stageKey: string) {
    if (!stageKey || stageKey.length > 128) throw new RotationError('INVALID_INPUT');
    const hash = digest(value);
    if (item.replacementDigest !== null) {
      if (item.replacementDigest !== hash || item.stageKey !== stageKey) throw new RotationError('CONFLICT');
      return item;
    }
    const bytes = jsonBytes(value);
    if (op.stagedBytes + bytes > limits.maxStagedBytes) throw new RotationError('LIMIT');
    const [result] = await db
      .update(rotationItems)
      .set({ replacement: value, replacementDigest: hash, stageKey, stagedBytes: bytes })
      .where(itemWhere(op.id, item))
      .returning();
    await touch(db, op, { stagedBytes: op.stagedBytes + bytes });
    return result;
  }

  return { budget, statusValue, owned, sessions, worker, allItems, getItem, touch, queue, abort, ready, stageValue };
}
