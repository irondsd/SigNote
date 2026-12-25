import { trpcClient } from '@/lib/trpcClient';

/**
 * Tells the server that these uploads are no longer wanted. It only lets go of
 * the ones no note mentions, so the caller need not know which were saved.
 *
 * A courtesy that frees the space right away: an upload the server never hears
 * about again is deleted by itself after a while.
 */
export function releaseUploads(ids: string[]): Promise<void> {
  if (ids.length === 0) return Promise.resolve();
  return trpcClient.files.release.mutate({ ids }).then(
    () => undefined,
    () => undefined,
  );
}
