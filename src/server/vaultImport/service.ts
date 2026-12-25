import { and, asc, eq, inArray, lt, ne } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import { MAX_USER_STORAGE } from '@/config/fileConstants';
import { storageUsed } from '@/controllers/files';
import { getDb } from '@/db/client';
import { withAccountLock } from '@/db/encryptionState';
import {
  fileAttachments,
  notes,
  otpRecords,
  sealNotes,
  secretNotes,
  tags,
  vaultImportItems,
  vaultImports,
} from '@/db/schema';
import {
  VAULT_IMPORT_LIMITS,
  vaultImportAnalysisSchema,
  vaultImportLookupSchema,
  vaultImportPlanSchema,
} from '@/lib/vaultBackup/importSchemas';
import type {
  PortableEncryptionProfile,
  VaultImportAnalysis,
  VaultImportLookupAttachment,
  VaultImportLookupRecord,
  VaultImportReview,
} from '@/lib/vaultBackup/importTypes';
import { digest, jsonBytes } from '@/server/rotation/contracts';
import type { CapturedAuthenticator, CapturedTierRecord } from '@/server/vaultExport/capture';
import { chunks } from '@/utils/collections';
import { applyPlan } from './apply';
import { assertArchiveStructure } from './archive';
import { createAttachmentStaging } from './attachments';
import { cleanupVaultImports } from './cleanup';
import {
  assertSameDestination,
  destinationAttachments,
  destinationAuthenticators,
  destinationProfile,
  destinationTagNames,
  destinationTier,
  hasRows,
} from './destination';
import { VaultImportError } from './errors';
import type { VaultImportObjectStore } from './objectStore';
import { countKeys, ofKind, owned, UNFINISHED, zeroCounts, type Actor, type ImportOperation } from './operation';
import { validatePlan } from './plan';
import { appendHistory, stageRecords } from './staging';

/**
 * Importing a backup, one step per phase:
 *
 * `analyze` → review → `begin` → staging → ready → `commit` → committed
 *
 * The browser decrypts the archive, asks (`lookup`) what the account already
 * holds, and stages only what the user chose to write.
 */

function profileMaterial(profile: PortableEncryptionProfile) {
  return {
    version: profile.version,
    serverShare: profile.serverShare,
    salt: profile.salt,
    kdf: profile.kdf,
    keyCheck: profile.keyCheck,
    vaultKeyId: profile.vaultKeyId,
  };
}

function review(row: ImportOperation, tagCount: number, tagMatches: number, used: number): VaultImportReview {
  const { manifest } = row;
  return {
    operationId: row.id,
    generation: row.generation,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    archiveCreatedAt: manifest.createdAt,
    selection: manifest.selection,
    counts: row.counts,
    tagCount,
    tagMatches,
    attachmentBytes: row.attachmentBytes,
    installsEncryptionProfile: row.profile !== null,
    mode: row.mode,
    storageUsedBytes: used,
    storageLimitBytes: MAX_USER_STORAGE,
  };
}

/** What the conflict review may show of an existing record of any category. */
const comparable = (record: CapturedTierRecord | CapturedAuthenticator, recordDigest: string) => ({
  id: record.id,
  digest: recordDigest,
  createdAt: record.createdAt.toISOString(),
  updatedAt: record.updatedAt.toISOString(),
  deletedAt: record.deletedAt?.toISOString() ?? null,
  archived: record.archived,
  color: record.color,
  pattern: record.pattern,
});

export function createVaultImportService({ storage }: { storage: VaultImportObjectStore }) {
  const analyze = async (actor: Actor, raw: unknown): Promise<VaultImportReview> => {
    const parsed = vaultImportAnalysisSchema.safeParse(raw);
    if (!parsed.success) throw new VaultImportError('INVALID_ARCHIVE');
    const input = parsed.data as VaultImportAnalysis;
    assertArchiveStructure(input);
    return withAccountLock(actor.userId, async (db, state) => {
      if (state.activeRotationId) throw new VaultImportError('CONFLICT');
      const now = new Date();
      await db
        .update(vaultImports)
        .set({ phase: 'aborted', updatedAt: now })
        .where(
          and(
            eq(vaultImports.userId, actor.userId),
            lt(vaultImports.expiresAt, now),
            ne(vaultImports.phase, 'committed'),
          ),
        );
      const [active] = await db
        .select({ id: vaultImports.id })
        .from(vaultImports)
        .where(and(eq(vaultImports.userId, actor.userId), inArray(vaultImports.phase, UNFINISHED)))
        .limit(1);
      // Its own code, not CONFLICT: unlike a rotation the user can clear it,
      // and a tab closed mid-import otherwise blocks the account for an hour.
      if (active) throw new VaultImportError('IMPORT_IN_PROGRESS');

      // Ciphertext may only land under the key it was made with. A Notes-only
      // archive carries nothing encrypted, so any destination accepts it.
      const encrypted = input.manifest.selection.some((category) => category !== 'notes');
      const existing = await destinationProfile(db, actor.userId);
      let installsProfile = false;
      if (existing) {
        if (encrypted && !existing.vaultKeyId) throw new VaultImportError('VAULT_ID_REQUIRED');
        if (encrypted && existing.vaultKeyId !== input.profile!.vaultKeyId)
          throw new VaultImportError('VAULT_KEY_MISMATCH');
      } else if (input.profile) {
        // No profile means nothing encrypted can exist here; installing the
        // archived one is what makes the restored ciphertext openable.
        if (await hasRows(db, actor.userId, [secretNotes, sealNotes, otpRecords]))
          throw new VaultImportError('CONFLICT');
        installsProfile = true;
      }
      const hasData = await hasRows(db, actor.userId, [
        notes,
        secretNotes,
        sealNotes,
        otpRecords,
        fileAttachments,
        tags,
      ]);
      const destinationTags = await destinationTagNames(db, actor.userId);
      const tagMatches = input.tags.filter((tag) => destinationTags.has(tag.normalizedName)).length;

      const operationId = uuidv7();
      const expiresAt = new Date(now.getTime() + VAULT_IMPORT_LIMITS.operationLifetimeMs);
      await db.insert(vaultImports).values({
        id: operationId,
        userId: actor.userId,
        ownerSid: actor.sid,
        generation: state.generation,
        phase: 'review',
        mode: hasData || existing ? 'merge' : 'fresh',
        destinationProfileId: existing?.id ?? null,
        destinationVaultKeyId: existing?.vaultKeyId ?? null,
        manifestDigest: input.manifest.digest,
        manifest: input.manifest,
        profile: installsProfile ? profileMaterial(input.profile!) : null,
        counts: input.manifest.counts,
        stagedCounts: zeroCounts(),
        attachmentBytes: input.manifest.totals.attachmentBytes,
        createdAt: now,
        updatedAt: now,
        expiresAt,
      });
      const tagRows = input.tags.map((tag, ordinal) => ({
        importId: operationId,
        kind: 'tag' as const,
        resourceId: tag.sourceId,
        payload: tag,
        sourceDigest: digest(tag),
        bytes: jsonBytes(tag),
        ordinal,
      }));
      const attachmentRows = input.attachments.map((attachment) => {
        const { checksum, ordinal, ...payload } = attachment;
        return {
          importId: operationId,
          kind: 'attachment' as const,
          resourceId: payload.id,
          payload,
          sourceDigest: digest(payload),
          bytes: payload.size,
          ordinal,
          checksum,
        };
      });
      for (const rows of chunks(tagRows, 500)) await db.insert(vaultImportItems).values(rows);
      for (const rows of chunks(attachmentRows, 500)) await db.insert(vaultImportItems).values(rows);
      const [row] = await db.select().from(vaultImports).where(eq(vaultImports.id, operationId));
      return review(row, input.tags.length, tagMatches, await storageUsed(db, actor.userId));
    });
  };

  /** What the destination already holds under archived ids. Read-only, and it
   * returns digests and review metadata — never content. */
  const lookup = async (
    actor: Actor,
    operationId: string,
    raw: unknown,
  ): Promise<VaultImportLookupRecord[] | VaultImportLookupAttachment[]> => {
    const parsed = vaultImportLookupSchema.safeParse(raw);
    if (!parsed.success) throw new VaultImportError('INVALID_ARCHIVE');
    const { category, ids } = parsed.data;
    return withAccountLock(actor.userId, async (db, state) => {
      const operation = await owned(db, actor, operationId, ['review']);
      if (state.generation !== operation.generation) throw new VaultImportError('DESTINATION_CHANGED');
      if (category === 'attachments') {
        const found = await destinationAttachments(db, actor.userId, ids);
        return [...found.values()];
      }
      if (category === 'authenticators') {
        const found = await destinationAuthenticators(db, actor.userId, ids);
        return [...found.values()].map(({ record, digest: value }) => ({
          ...comparable(record, value),
          title: null,
          revision: record.revision,
          attachmentIds: [],
        }));
      }
      const found = await destinationTier(db, actor.userId, category, ids);
      return [...found.values()].map(({ record, digest: value, attachmentIds }) => ({
        ...comparable(record, value),
        title: record.title,
        revision: null,
        attachmentIds,
      }));
    });
  };

  const begin = async (actor: Actor, operationId: string, raw: unknown) => {
    const parsed = vaultImportPlanSchema.safeParse(raw);
    if (!parsed.success) throw new VaultImportError('INVALID_ARCHIVE');
    const plan = parsed.data;
    return withAccountLock(actor.userId, async (db, state) => {
      const operation = await owned(db, actor, operationId, ['review']);
      if (state.generation !== operation.generation || state.activeRotationId)
        throw new VaultImportError('DESTINATION_CHANGED');
      await assertSameDestination(db, actor.userId, operation);
      if (
        countKeys(plan.expected).some((key) => plan.expected[key] > operation.counts[key]) ||
        plan.expectedAttachmentBytes > operation.attachmentBytes
      )
        throw new VaultImportError('INVALID_ARCHIVE');
      // An estimate: it ignores what a replace retires, which only the staged
      // records reveal. The commit repeats the check exactly.
      if ((await storageUsed(db, actor.userId)) + plan.expectedAttachmentBytes > MAX_USER_STORAGE)
        throw new VaultImportError('STORAGE_QUOTA');
      const noWork = Object.values(plan.expected).every((count) => count === 0);
      await db
        .update(vaultImports)
        .set({
          phase: noWork ? 'ready' : 'staging',
          tagPolicy: plan.tagPolicy,
          expectedCounts: plan.expected,
          expectedAttachmentBytes: plan.expectedAttachmentBytes,
          updatedAt: new Date(),
        })
        .where(eq(vaultImports.id, operationId));
      return { operationId, phase: noWork ? ('ready' as const) : ('staging' as const) };
    });
  };

  const status = async (actor: Actor, operationId: string) => {
    const db = getDb();
    const operation = await owned(db, actor, operationId);
    return {
      operationId,
      phase: operation.phase,
      counts: operation.counts,
      expectedCounts: operation.expectedCounts,
      stagedCounts: operation.stagedCounts,
      attachmentBytes: operation.attachmentBytes,
      verifiedAttachmentBytes: operation.verifiedAttachmentBytes,
      expiresAt: operation.expiresAt.toISOString(),
    };
  };

  const cancel = async (actor: Actor, operationId: string) =>
    withAccountLock(actor.userId, async (db) => {
      const operation = await owned(db, actor, operationId);
      if (operation.phase === 'committed') throw new VaultImportError('CONFLICT');
      await db
        .update(vaultImports)
        .set({ phase: 'aborted', updatedAt: new Date() })
        .where(eq(vaultImports.id, operationId));
      return { cancelled: true as const };
    });

  /** Abort every unfinished import on the account, whichever session opened
   * it — the escape hatch for one left behind by a closed tab or another
   * device. Nothing is lost: an import is invisible until its atomic commit,
   * which re-checks the phase under the same lock, and the daily cleanup
   * removes what the aborted ones staged. */
  const discardUnfinished = async (actor: Actor) =>
    withAccountLock(actor.userId, async (db) => {
      const discarded = await db
        .update(vaultImports)
        .set({ phase: 'aborted', updatedAt: new Date() })
        .where(and(eq(vaultImports.userId, actor.userId), inArray(vaultImports.phase, UNFINISHED)))
        .returning({ id: vaultImports.id });
      return { discarded: discarded.length };
    });

  const commit = async (actor: Actor, operationId: string) => {
    const db = getDb();
    await owned(db, actor, operationId, ['ready']);
    const verifiedFiles = await db
      .select()
      .from(vaultImportItems)
      .where(and(ofKind(operationId, 'attachment'), eq(vaultImportItems.fileVerified, true)))
      .orderBy(asc(vaultImportItems.ordinal));
    for (const item of verifiedFiles) {
      if (!item.stageKey || !item.checksum || !item.etag) throw new VaultImportError('INCOMPLETE');
      try {
        await storage.verifyMetadata({
          key: item.stageKey,
          bytes: item.bytes,
          checksum: item.checksum,
          etag: item.etag,
        });
      } catch {
        throw new VaultImportError('STORAGE_MISMATCH');
      }
    }

    return withAccountLock(actor.userId, async (tx, state) => {
      const active = await owned(tx, actor, operationId, ['ready']);
      if (state.generation !== active.generation || state.activeRotationId)
        throw new VaultImportError('DESTINATION_CHANGED');
      await assertSameDestination(tx, actor.userId, active);
      const items = await tx
        .select()
        .from(vaultImportItems)
        .where(eq(vaultImportItems.importId, operationId))
        .orderBy(asc(vaultImportItems.ordinal));
      const plan = validatePlan(active, items);
      await applyPlan(tx, actor.userId, active, plan);
      // Exact now: retired attachments are already soft-deleted.
      if ((await storageUsed(tx, actor.userId)) > MAX_USER_STORAGE) throw new VaultImportError('STORAGE_QUOTA');
      const now = new Date();
      await tx
        .update(vaultImports)
        .set({ phase: 'committed', committedAt: now, updatedAt: now })
        .where(eq(vaultImports.id, operationId));
      return { committed: true as const, counts: plan.summary, installsEncryptionProfile: active.profile !== null };
    });
  };

  return {
    analyze,
    lookup,
    begin,
    stageRecords,
    appendHistory,
    ...createAttachmentStaging(storage),
    status,
    cancel,
    discardUnfinished,
    commit,
    cleanup: () => cleanupVaultImports(storage),
  };
}
