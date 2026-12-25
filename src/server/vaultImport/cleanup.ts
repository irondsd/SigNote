import { and, eq, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';

import { getDb } from '@/db/client';
import { vaultImportItems, vaultImports } from '@/db/schema';
import type { VaultImportObjectStore } from './objectStore';
import { itemIs, UNFINISHED } from './operation';

const SWEEP_LIMIT = 500;

/** Aborts expired imports, deletes the objects nothing owns, then forgets the imports that are done. */
export async function cleanupVaultImports(storage: VaultImportObjectStore) {
  const db = getDb();
  const now = new Date();
  await db
    .update(vaultImports)
    .set({ phase: 'aborted', updatedAt: now })
    .where(and(lt(vaultImports.expiresAt, now), inArray(vaultImports.phase, UNFINISHED)));

  // Everything an aborted import staged, and — after a commit — any object
  // that was granted but never verified: neither belongs to a live row.
  const unowned = await db
    .select({
      importId: vaultImportItems.importId,
      resourceId: vaultImportItems.resourceId,
      stageKey: vaultImportItems.stageKey,
      bytes: vaultImportItems.bytes,
      checksum: vaultImportItems.checksum,
    })
    .from(vaultImportItems)
    .innerJoin(vaultImports, eq(vaultImports.id, vaultImportItems.importId))
    .where(
      and(
        isNotNull(vaultImportItems.stageKey),
        or(lt(vaultImportItems.grantExpiresAt, now), isNull(vaultImportItems.grantExpiresAt)),
        or(
          eq(vaultImports.phase, 'aborted'),
          and(eq(vaultImports.phase, 'committed'), eq(vaultImportItems.fileVerified, false)),
        ),
      ),
    )
    // Random, so that objects that keep failing cannot take up every sweep.
    .orderBy(sql`random()`)
    .limit(SWEEP_LIMIT);
  let removed = 0;
  for (const { importId, resourceId, stageKey, bytes, checksum } of unowned) {
    if (!stageKey || !checksum) continue;
    try {
      await storage.remove({ key: stageKey, bytes, checksum });
      await db
        .update(vaultImportItems)
        .set({ stageKey: null, etag: null, fileVerified: false })
        .where(itemIs(importId, 'attachment', resourceId));
      removed++;
    } catch {
      // Retry on the next sweep.
    }
  }

  const finished = await db
    .select({ id: vaultImports.id, phase: vaultImports.phase })
    .from(vaultImports)
    .where(
      or(eq(vaultImports.phase, 'aborted'), and(eq(vaultImports.phase, 'committed'), lt(vaultImports.expiresAt, now))),
    );
  let operations = 0;
  for (const { id, phase } of finished) {
    const [left] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(vaultImportItems)
      .where(
        and(
          eq(vaultImportItems.importId, id),
          isNotNull(vaultImportItems.stageKey),
          // A committed import's verified objects are live attachments now.
          phase === 'committed' ? eq(vaultImportItems.fileVerified, false) : undefined,
        ),
      );
    if (left.count > 0) continue;
    await db.delete(vaultImports).where(eq(vaultImports.id, id));
    operations++;
  }
  return { removed, operations };
}
