import { eq, sql } from 'drizzle-orm';

import { withAccountLock } from '@/db/encryptionState';
import {
  encryptionProfiles,
  encryptionRotations,
  encryptionStates,
  rotationItems,
  type RotationCipherValue,
} from '@/db/schema';
import { chunks } from '@/utils/collections';
import { createRotationCleanup } from './cleanup';
import { createRotationCommit } from './commit';
import {
  beginSchema,
  digest,
  isFileKind,
  jsonBytes,
  payloadSchema,
  RotationError,
  ROTATION_LIMITS,
  type Actor,
  type BeginInput,
  type RotationLimits,
  type Worker,
} from './contracts';
import { createRotationFiles } from './files';
import { captureInventory } from './inventory';
import {
  committed,
  createRotationOperations,
  itemWhere,
  terminal,
  type Item,
  type Operation,
  type Ref,
  type RotationContext,
  type Storage,
} from './operation';

/**
 * Changing the key an account's vault is encrypted under. The browser re-encrypts
 * every item and stages it here; nothing it stages is visible until `commit`
 * activates all of it at once.
 */
export function createRotationService(options: {
  storage: Storage;
  limits?: Partial<RotationLimits>;
  now?: () => Date;
  /** Dependency injection for in-process tests only; never exposed as an RPC. */
  commitCheckpoint?: (step: string) => void | Promise<void>;
}) {
  const limits = { ...ROTATION_LIMITS, ...options.limits };
  for (const value of Object.values(limits))
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error('Invalid rotation limits');
  const now = options.now ?? (() => new Date());
  const context: RotationContext = { ...options, limits, now };
  const operations = createRotationOperations(context);
  const { budget, statusValue, owned, sessions, worker, allItems, getItem, touch, abort, ready, stageValue } =
    operations;
  const { drainCleanup, expire, cleanup } = createRotationCleanup(context, operations);

  return {
    async status(actor: Actor, operationId?: string) {
      return withAccountLock(actor.userId, async (db, state) => {
        let op: Operation | undefined;
        if (operationId) op = await owned(db, actor, operationId);
        else {
          const rows = await db
            .select()
            .from(encryptionRotations)
            .where(eq(encryptionRotations.userId, actor.userId))
            .orderBy(sql`${encryptionRotations.createdAt} desc`)
            .limit(1);
          op = rows[0];
        }
        if (op && !terminal(op) && op.expiresAt <= now()) op = await abort(db, op);
        return { generation: state.generation, operation: op ? statusValue(op) : null };
      });
    },
    async begin(actor: Actor, raw: BeginInput) {
      budget(raw);
      const parsed = beginSchema.safeParse(raw);
      if (!parsed.success) throw new RotationError('INVALID_INPUT');
      const input = parsed.data;
      // Reclaim this account's own abandoned objects before admitting a new
      // run. The scheduled sweep runs once a day, and a cancelled attempt's
      // objects hold this account's temporary-storage reservation until they
      // are deleted — so without this, retrying a rotation that failed partway
      // could be refused for the leftovers of the attempt it is replacing, and
      // stay refused until the next sweep. Deliberately outside the account
      // lock below: each task takes that lock for itself.
      try {
        await drainCleanup({ userId: actor.userId, pendingOnly: true, limit: limits.reclaimBatch });
      } catch {
        // Best effort. The reservation check in `reserveFile` is authoritative
        // either way, and a provider fault here must not fail a rotation that
        // has room without the reclaim.
      }
      return withAccountLock(actor.userId, async (db, state) => {
        const [existing] = await db
          .select()
          .from(encryptionRotations)
          .where(eq(encryptionRotations.id, input.operationId));
        if (existing) {
          if (existing.userId !== actor.userId) throw new RotationError('NOT_FOUND');
          if (existing.beginDigest !== digest(input)) throw new RotationError('CONFLICT');
          return statusValue(existing);
        }
        if (state.activeRotationId) {
          const previous = await owned(db, actor, state.activeRotationId);
          if (previous.expiresAt <= now()) await abort(db, previous);
          else throw new RotationError('CONFLICT');
        }
        if (state.generation !== input.sourceGeneration) throw new RotationError('CONFLICT');
        await sessions(db, actor, state);
        const [profile] = await db.select().from(encryptionProfiles).where(eq(encryptionProfiles.userId, actor.userId));
        if (!profile || profile.id !== input.profileId) throw new RotationError('NOT_FOUND');
        if (
          profile.salt === input.material.salt ||
          profile.serverShare === input.material.serverShare ||
          digest(profile.keyCheck) === digest(input.material.keyCheck) ||
          (profile.vaultKeyId !== null && profile.vaultKeyId === input.material.vaultKeyId)
        )
          throw new RotationError('INVALID_INPUT');
        const inventory = await captureInventory(db, actor.userId, limits);
        const [op] = await db
          .insert(encryptionRotations)
          .values({
            id: input.operationId,
            userId: actor.userId,
            ownerSid: actor.sid,
            sourceGeneration: state.generation,
            targetGeneration: state.generation + 1,
            profileId: profile.id,
            profileDigest: digest(profile),
            beginDigest: digest(input),
            phase: 'migrating',
            pendingMaterial: input.material,
            inventoryDigest: inventory.inventoryDigest,
            itemCount: inventory.entries.length,
            sourceBytes: inventory.sourceBytes,
            fileBytes: inventory.fileBytes,
            createdAt: now(),
            updatedAt: now(),
            expiresAt: new Date(now().getTime() + limits.retentionMs),
          })
          .returning();
        // Bounded chunks keep the driver's SQL parameter count and individual
        // statement payload manageable even for many small inventory records.
        for (const entries of chunks(inventory.entries, 20))
          await db.insert(rotationItems).values(entries.map((entry) => ({ operationId: op.id, ...entry })));
        await db
          .update(encryptionStates)
          .set({ activeRotationId: op.id })
          .where(eq(encryptionStates.userId, actor.userId));
        return statusValue(op);
      });
    },
    async inventory(actor: Actor, token: Worker, after?: Ref) {
      return withAccountLock(actor.userId, async (db, state) => {
        const op = await worker(db, actor, token, state);
        const items = await allItems(db, op.id);
        const index = after
          ? items.findIndex((item) => item.kind === after.kind && item.resourceId === after.resourceId)
          : -1;
        if (after && index === -1) throw new RotationError('INVALID_INPUT');
        const page: Item[] = [];
        // Budget full envelope incl. cursor and ciphertext JSON, not item count.
        for (const item of items.slice(index + 1)) {
          if (
            jsonBytes({ items: [...page, item], next: { kind: item.kind, resourceId: item.resourceId } }) >
            limits.maxResponseBytes - 4096
          ) {
            if (!page.length) throw new RotationError('LIMIT');
            break;
          }
          page.push(item);
        }
        const last = page.at(-1);
        return {
          items: page,
          next:
            last && index + 1 + page.length < items.length ? { kind: last.kind, resourceId: last.resourceId } : null,
        };
      });
    },
    async stage(actor: Actor, token: Worker, ref: Ref, value: RotationCipherValue, stageKey: string) {
      budget({ token, ref, value, stageKey });
      return withAccountLock(actor.userId, async (db, state) => {
        const op = await worker(db, actor, token, state);
        const item = await getItem(db, op.id, ref);
        if (isFileKind(item.kind) || (item.source === null ? value !== null : !payloadSchema.safeParse(value).success))
          throw new RotationError('INVALID_INPUT');
        if ((item.kind === 'seal' || item.kind === 'seal-version') && item.source !== null) {
          const wrapper = await getItem(db, op.id, { kind: 'seal-wrapper', resourceId: item.parentId! });
          if (!wrapper.replacementDigest || wrapper.replacement === null) throw new RotationError('INCOMPLETE');
        }
        if (item.source !== null && digest(item.source) === digest(value)) throw new RotationError('INVALID_INPUT');
        return stageValue(db, op, item, value, stageKey);
      });
    },
    async verify(actor: Actor, token: Worker, ref: Ref, replacementDigest: string) {
      return withAccountLock(actor.userId, async (db, state) => {
        const op = await worker(db, actor, token, state);
        const item = await getItem(db, op.id, ref);
        if (
          !item.replacementDigest ||
          item.replacementDigest !== replacementDigest ||
          (isFileKind(item.kind) && !item.fileVerified)
        )
          throw new RotationError('CONFLICT');
        await db.update(rotationItems).set({ verifiedDigest: replacementDigest }).where(itemWhere(op.id, ref));
        return statusValue(await ready(db, op));
      });
    },
    async confirmRecovery(
      actor: Actor,
      token: Worker,
      input: { profileId: string; generation: number; inventoryDigest: string; acknowledged: true },
    ) {
      return withAccountLock(actor.userId, async (db, state) => {
        const op = await worker(db, actor, token, state);
        if (
          input.acknowledged !== true ||
          input.profileId !== op.profileId ||
          input.generation !== op.targetGeneration ||
          input.inventoryDigest !== op.inventoryDigest
        )
          throw new RotationError('INVALID_INPUT');
        const next = await touch(db, op, { recoveryDigest: digest({ operationId: op.id, ...input }) });
        return statusValue(await ready(db, next));
      });
    },
    async pause(actor: Actor, token: Worker, paused: boolean) {
      return withAccountLock(actor.userId, async (db, state) => {
        const op = await worker(db, actor, token, state, true);
        return statusValue(await touch(db, op, { paused }));
      });
    },
    async claim(actor: Actor, operationId: string, expectedWorkerFence: number) {
      return withAccountLock(actor.userId, async (db, state) => {
        const op = await owned(db, actor, operationId);
        if (terminal(op) || op.expiresAt <= now() || state.activeRotationId !== op.id)
          throw new RotationError('CONFLICT');
        await sessions(db, actor, state);
        // CAS makes a lost takeover response safely resolvable via status.
        if (op.workerFence !== expectedWorkerFence) {
          if (op.ownerSid === actor.sid && op.workerFence === expectedWorkerFence + 1) return statusValue(op);
          throw new RotationError('CONFLICT');
        }
        return statusValue(
          await touch(db, op, { ownerSid: actor.sid, workerFence: op.workerFence + 1, paused: false }),
        );
      });
    },
    async cancel(actor: Actor, token: Worker) {
      return withAccountLock(actor.userId, async (db, state) => {
        const op = await owned(db, actor, token.operationId);
        if (op.phase === 'aborted') return statusValue(op);
        if (committed(op)) throw new RotationError('CONFLICT');
        // Expired staging can always be discarded by its authenticated account.
        if (op.expiresAt <= now()) return statusValue(await abort(db, op));
        await worker(db, actor, token, state, true);
        return statusValue(await abort(db, op));
      });
    },
    ...createRotationFiles(context, operations),
    ...createRotationCommit(context, operations),
    expire,
    cleanup,
  };
}
