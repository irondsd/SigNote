import { groupBy } from '@/utils/collections';
import { withVaultMaintenance } from './encryptionState';

/**
 * Runs a sweep's work account by account, each under that account's fence.
 *
 * An account in the middle of a key rotation is skipped and left for the next
 * sweep. `rows` were picked before the fence was held, so `work` has to check
 * them again before acting on them.
 */
export async function sweepByOwner<Row extends { userId: string }, Result>(
  rows: Row[],
  work: (userId: string, rows: Row[]) => Promise<Result>,
): Promise<Result[]> {
  const results: Result[] = [];
  for (const [userId, owned] of groupBy(rows, (row) => row.userId)) {
    // Wrapped, so that a skipped account is not confused with a null result.
    const outcome = await withVaultMaintenance(userId, async () => ({ result: await work(userId, owned) }));
    if (outcome) results.push(outcome.result);
  }
  return results;
}
