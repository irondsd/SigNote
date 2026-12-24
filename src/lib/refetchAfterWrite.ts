import type { QueryClient, QueryKey } from '@tanstack/react-query';

/**
 * Refresh the matching queries after a server write, never settling for a
 * response the server produced before it.
 *
 * `invalidateQueries` alone is not enough: it restarts an in-flight fetch only
 * when the query already holds data. While the *first* load is still pending it
 * joins that request instead, and the pre-write answer lands as fresh data with
 * nothing left to correct it. Cancelling first makes the refetch a new request.
 *
 * Pass an account-scoped key; omitting it refreshes every query in the cache.
 */
export async function refetchAfterWrite(queryClient: QueryClient, queryKey?: QueryKey): Promise<void> {
  await queryClient.cancelQueries({ queryKey });
  await queryClient.invalidateQueries({ queryKey });
}
