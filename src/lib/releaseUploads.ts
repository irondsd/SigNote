import { dropFiles } from '@/lib/sync/client';
import { trpcClient } from '@/lib/trpcClient';

/**
 * Says that these uploads are no longer wanted. The server only lets go of the
 * ones no note mentions, and this device of those no unsent change does, so the
 * caller need not know which were saved.
 *
 * A courtesy that frees the space right away: an upload the server never hears
 * about again is deleted by itself after a while.
 */
export async function releaseUploads(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const unused = await dropFiles(ids).catch(() => ids);
  if (unused.length > 0) await trpcClient.files.release.mutate({ ids: unused }).catch(() => undefined);
}
