import { and, eq, lt } from 'drizzle-orm';

import { getDb, type Db } from '@/db/client';
import { withAccountLock, withVaultRead } from '@/db/encryptionState';
import { vaultExports, type VaultExportSelection } from '@/db/schema';
import { VaultExportError } from './errors';

type ExportOperation = typeof vaultExports.$inferSelect;

/** Everything but Notes is ciphertext, bound to the vault's current key. */
export const selectsEncrypted = (selection: VaultExportSelection) =>
  selection.secrets || selection.seals || selection.authenticators;

async function ownedActive(db: Db, userId: string, operationId: string): Promise<ExportOperation> {
  const [operation] = await db
    .select()
    .from(vaultExports)
    .where(and(eq(vaultExports.id, operationId), eq(vaultExports.userId, userId)))
    .limit(1);
  if (!operation) throw new VaultExportError('NOT_FOUND');
  if (operation.expiresAt <= new Date()) throw new VaultExportError('EXPIRED');
  if (operation.status !== 'active') throw new VaultExportError('NOT_FOUND');
  return operation;
}

/** Runs `read` under the account fence, once the export is known to still describe this vault. */
export function withActiveExport<T>(
  userId: string,
  operationId: string,
  read: (db: Db, operation: ExportOperation) => Promise<T>,
): Promise<T> {
  return withVaultRead(userId, async (state) => {
    const db = getDb();
    const operation = await ownedActive(db, userId, operationId);
    if (state.activeRotationId && selectsEncrypted(operation.selection))
      throw new VaultExportError('ROTATION_IN_PROGRESS');
    if (operation.generation !== state.generation) throw new VaultExportError('VAULT_CHANGED');
    return read(db, operation);
  });
}

export async function finishVaultExport(userId: string, operationId: string, manifestDigest: string) {
  return withAccountLock(userId, async (db) => {
    await ownedActive(db, userId, operationId);
    // Each entry was revalidated immediately before the Worker consumed it.
    // A later vault change cannot make that already-complete archive mixed;
    // completion only records its authenticated manifest for audit/cleanup.
    const now = new Date();
    await db
      .update(vaultExports)
      .set({ status: 'completed', manifestDigest, completedAt: now, updatedAt: now })
      .where(eq(vaultExports.id, operationId));
    return { completedAt: now.toISOString() };
  });
}

export async function cancelVaultExport(userId: string, operationId: string) {
  return withAccountLock(userId, async (db) => {
    const [operation] = await db
      .select({ id: vaultExports.id, status: vaultExports.status })
      .from(vaultExports)
      .where(and(eq(vaultExports.id, operationId), eq(vaultExports.userId, userId)))
      .limit(1);
    if (!operation) return { cancelled: false };
    if (operation.status === 'active')
      await db
        .update(vaultExports)
        .set({ status: 'cancelled', updatedAt: new Date() })
        .where(eq(vaultExports.id, operationId));
    return { cancelled: true };
  });
}

/** Deletes expired exports, whatever became of them. Returns how many. */
export async function cleanupVaultExports(db: Db = getDb()): Promise<number> {
  const rows = await db
    .delete(vaultExports)
    .where(lt(vaultExports.expiresAt, new Date()))
    .returning({ id: vaultExports.id });
  return rows.length;
}
