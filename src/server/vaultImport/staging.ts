import { and, count, inArray } from 'drizzle-orm';

import { withAccountLock } from '@/db/encryptionState';
import { vaultImportItems } from '@/db/schema';
import type { Tier } from '@/lib/tiers';
import { CATEGORY_KIND } from '@/lib/vaultBackup/categories';
import {
  VAULT_IMPORT_LIMITS,
  vaultImportHistorySchemas,
  vaultImportRecordSchemas,
  vaultImportStagedRecordSchemas,
} from '@/lib/vaultBackup/importSchemas';
import type { PortableTierRecord, VaultImportStagedRecord } from '@/lib/vaultBackup/importTypes';
import { digest, jsonBytes } from '@/server/rotation/contracts';
import { VaultImportError } from './errors';
import { findItem, itemIs, ofKind, owned, recountStaged, type Actor, type RecordCategory } from './operation';

/** Receiving the records a plan expects. Nothing here is visible in the vault until the commit. */

const historyLength = (record: VaultImportStagedRecord['record']) => ('history' in record ? record.history.length : 0);

function parseStagedRecords(category: RecordCategory, raw: unknown): VaultImportStagedRecord[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > VAULT_IMPORT_LIMITS.requestRecords)
    throw new VaultImportError('INVALID_ARCHIVE');
  if (jsonBytes(raw) > VAULT_IMPORT_LIMITS.requestBytes) throw new VaultImportError('LIMIT');
  const staged = raw.map((value): VaultImportStagedRecord => {
    const parsed = vaultImportStagedRecordSchemas[category].safeParse(value);
    if (!parsed.success) throw new VaultImportError('INVALID_ARCHIVE');
    return parsed.data;
  });
  if (new Set(staged.map((item) => item.record.id)).size !== staged.length)
    throw new VaultImportError('INVALID_ARCHIVE');
  if (category === 'authenticators' && staged.some((item) => item.historyTotal !== undefined))
    throw new VaultImportError('INVALID_ARCHIVE');
  return staged;
}

export async function stageRecords(actor: Actor, operationId: string, category: RecordCategory, raw: unknown) {
  const staged = parseStagedRecords(category, raw);
  return withAccountLock(actor.userId, async (db, state) => {
    const operation = await owned(db, actor, operationId, ['staging']);
    if (state.generation !== operation.generation || !operation.manifest.selection.includes(category))
      throw new VaultImportError('DESTINATION_CHANGED');
    const kind = CATEGORY_KIND[category];
    const [received] = await db.select({ count: count() }).from(vaultImportItems).where(ofKind(operationId, kind));
    if (received.count + staged.length > (operation.expectedCounts?.[category] ?? 0))
      throw new VaultImportError('INVALID_ARCHIVE');
    const ids = staged.map((item) => item.record.id);
    const repeated = await db
      .select({ resourceId: vaultImportItems.resourceId })
      .from(vaultImportItems)
      .where(and(ofKind(operationId, kind), inArray(vaultImportItems.resourceId, ids)));
    if (repeated.length) throw new VaultImportError('CONFLICT');
    await db.insert(vaultImportItems).values(
      staged.map(({ record, action, expected, historyTotal }, offset) => ({
        importId: operationId,
        kind,
        resourceId: record.id,
        payload: record,
        sourceDigest: digest(record),
        bytes: jsonBytes(record),
        ordinal: received.count + offset,
        action,
        expectedDigest: expected,
        pendingHistory: historyTotal === undefined ? null : historyTotal - historyLength(record),
      })),
    );
    await recountStaged(db, operationId, category);
    return { accepted: staged.length };
  });
}

/** The rest of a split record's history, in order, after its head. */
export async function appendHistory(actor: Actor, operationId: string, category: Tier, raw: unknown) {
  if (jsonBytes(raw) > VAULT_IMPORT_LIMITS.requestBytes) throw new VaultImportError('LIMIT');
  const parsed = vaultImportHistorySchemas[category].safeParse(raw);
  if (!parsed.success) throw new VaultImportError('INVALID_ARCHIVE');
  const { id: recordId, versions } = parsed.data;
  return withAccountLock(actor.userId, async (db, state) => {
    const operation = await owned(db, actor, operationId, ['staging']);
    if (state.generation !== operation.generation) throw new VaultImportError('DESTINATION_CHANGED');
    const kind = CATEGORY_KIND[category];
    const item = await findItem(db, operationId, kind, recordId);
    if (!item?.pendingHistory || versions.length > item.pendingHistory) throw new VaultImportError('INVALID_ARCHIVE');
    const record = item.payload as PortableTierRecord;
    const next = { ...record, history: [...record.history, ...versions] };
    if (!vaultImportRecordSchemas[category].safeParse(next).success) throw new VaultImportError('INVALID_ARCHIVE');
    await db
      .update(vaultImportItems)
      .set({
        payload: next,
        sourceDigest: digest(next),
        bytes: jsonBytes(next),
        pendingHistory: item.pendingHistory - versions.length,
      })
      .where(itemIs(operationId, kind, recordId));
    await recountStaged(db, operationId, category);
    return { accepted: versions.length };
  });
}
