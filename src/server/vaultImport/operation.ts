import { and, eq, isNull, or, sql } from 'drizzle-orm';

import type { Db } from '@/db/client';
import {
  vaultImportItems,
  vaultImports,
  type VaultImportCounts,
  type VaultImportItemKind,
  type VaultImportPhase,
} from '@/db/schema';
import type { Tier } from '@/lib/tiers';
import { CATEGORY_KIND } from '@/lib/vaultBackup/categories';
import { VaultImportError } from './errors';

/** An import belongs to one session of one account. */
export type Actor = { userId: string; sid: string };
export type RecordCategory = Tier | 'authenticators';
export type ImportOperation = typeof vaultImports.$inferSelect;
export type ImportItem = typeof vaultImportItems.$inferSelect;

/** Phases that can still lead to a commit. An account has at most one such import. */
export const UNFINISHED: VaultImportPhase[] = ['review', 'staging', 'ready'];

export const zeroCounts = (): VaultImportCounts => ({
  notes: 0,
  secrets: 0,
  seals: 0,
  authenticators: 0,
  attachments: 0,
});
export const countKeys = (counts: VaultImportCounts) => Object.keys(counts) as Array<keyof VaultImportCounts>;

/** The actor's live import, optionally required to be in one of `phases`. */
export async function owned(
  db: Db,
  actor: Actor,
  operationId: string,
  phases?: VaultImportPhase[],
): Promise<ImportOperation> {
  const [row] = await db
    .select()
    .from(vaultImports)
    .where(
      and(
        eq(vaultImports.id, operationId),
        eq(vaultImports.userId, actor.userId),
        eq(vaultImports.ownerSid, actor.sid),
      ),
    )
    .limit(1);
  if (!row) throw new VaultImportError('NOT_FOUND');
  if (row.expiresAt <= new Date()) throw new VaultImportError('EXPIRED');
  if (phases && !phases.includes(row.phase)) throw new VaultImportError('CONFLICT');
  return row;
}

export const ofKind = (importId: string, kind: VaultImportItemKind) =>
  and(eq(vaultImportItems.importId, importId), eq(vaultImportItems.kind, kind));

export const itemIs = (importId: string, kind: VaultImportItemKind, resourceId: string) =>
  and(ofKind(importId, kind), eq(vaultImportItems.resourceId, resourceId));

export async function findItem(
  db: Db,
  importId: string,
  kind: VaultImportItemKind,
  resourceId: string,
): Promise<ImportItem | undefined> {
  const [item] = await db
    .select()
    .from(vaultImportItems)
    .where(itemIs(importId, kind, resourceId))
    .limit(1);
  return item;
}

/** A category's staged count covers whole records only: a split record's
 * head does not count until the last of its history arrives. */
export async function recountStaged(db: Db, operationId: string, category: RecordCategory) {
  const [complete] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(vaultImportItems)
    .where(
      and(
        ofKind(operationId, CATEGORY_KIND[category]),
        or(isNull(vaultImportItems.pendingHistory), eq(vaultImportItems.pendingHistory, 0)),
      ),
    );
  // Re-read: stagedCounts is one JSON column shared by every category.
  const [fresh] = await db
    .select({ stagedCounts: vaultImports.stagedCounts })
    .from(vaultImports)
    .where(eq(vaultImports.id, operationId));
  await db
    .update(vaultImports)
    .set({ stagedCounts: { ...fresh.stagedCounts, [category]: complete?.count ?? 0 }, updatedAt: new Date() })
    .where(eq(vaultImports.id, operationId));
  await markReadyIfComplete(db, operationId);
}

/** Moves a staging import to `ready` once everything its plan expects has arrived. */
export async function markReadyIfComplete(db: Db, operationId: string) {
  const [operation] = await db.select().from(vaultImports).where(eq(vaultImports.id, operationId)).limit(1);
  if (!operation || operation.phase !== 'staging' || !operation.expectedCounts) return;
  const expected = operation.expectedCounts;
  const complete = countKeys(expected).every((key) => operation.stagedCounts[key] === expected[key]);
  if (complete && operation.verifiedAttachmentBytes === operation.expectedAttachmentBytes)
    await db
      .update(vaultImports)
      .set({ phase: 'ready', updatedAt: new Date() })
      .where(eq(vaultImports.id, operationId));
}
