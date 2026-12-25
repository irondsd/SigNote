import { type NextRequest, NextResponse } from 'next/server';
import { cleanupExpiredRows } from '@/controllers/cleanup';
import { cleanupDeletedFiles } from '@/controllers/fileCleanup';
import { reconcileAllFiles } from '@/controllers/fileMentions';
import { getRotationService } from '@/server/rotation/instance';
import { cleanupVaultExports } from '@/server/vaultExport/operation';
import { getVaultImportService } from '@/server/vaultImport/instance';
import { safeBearerMatch } from '../cronAuth';

export const runtime = 'nodejs';
// The two file steps give themselves a minute each; the rest is short.
export const maxDuration = 300;

/** In this order: files are queued before the queue is emptied. */
const STEPS = {
  // Resolve abandoned operations before ordinary purge catches up. Committed
  // object cleanup is retryable and never reverses activation.
  rotation: () => getRotationService().cleanup(),
  vaultExports: () => cleanupVaultExports(),
  vaultImports: () => getVaultImportService().cleanup(),
  // Rows past their expiry.
  expired: () => cleanupExpiredRows(),
  // Queue the files that nothing mentions any more.
  files: () => reconcileAllFiles(),
  // Delete the objects that have been queued for long enough.
  storage: () => cleanupDeletedFiles(),
};

export async function GET(req: NextRequest) {
  if (!safeBearerMatch(req.headers.get('Authorization'), process.env.CRON_SECRET)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // One step failing must not hold back the others, today or on every day that
  // follows. The run still reports as failed, so that somebody finds out.
  const results: Record<string, unknown> = {};
  const failed: string[] = [];
  for (const [name, step] of Object.entries(STEPS)) {
    try {
      results[name] = await step();
    } catch (error) {
      console.error('[storage cleanup]', { step: name, error });
      failed.push(name);
    }
  }

  return NextResponse.json(
    { ...results, failed },
    { status: failed.length > 0 ? 500 : 200, headers: { 'Cache-Control': 'private, no-store' } },
  );
}
