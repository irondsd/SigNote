import type { QueryKey, QueryPersister } from '@tanstack/react-query';

import { isOnline } from '@/lib/connectivity';
import { localRows, NotOnDeviceError, startWithLocalPage } from '@/lib/sync/localPage';
import { tierQueryKey, type TierFilters } from '@/lib/tierQueryKey';
import type { Tier, TierNotes } from '@/lib/tiers';
import { trpcClient } from '@/lib/trpcClient';

export const INITIAL_PAGE_SIZE = 30;
export const PAGE_SIZE = 10;

export function getNextPageParam<T>(lastPage: T[], allPages: T[][]): number | undefined {
  if (allPages.length === 0) return undefined;
  const isFirstPage = allPages.length === 1;
  const expectedSize = isFirstPage ? INITIAL_PAGE_SIZE : PAGE_SIZE;
  if (lastPage.length < expectedSize) return undefined;
  return allPages.length;
}

const pageRange = (pageParam: number) =>
  pageParam === 0
    ? { limit: INITIAL_PAGE_SIZE, offset: 0 }
    : { limit: PAGE_SIZE, offset: INITIAL_PAGE_SIZE + (pageParam - 1) * PAGE_SIZE };

export async function fetchTierPage<T extends Tier>(
  tier: T,
  params: TierFilters & { pageParam: number },
): Promise<TierNotes[T][]> {
  const { archived, search = '', tags, tagMode = 'or', pageParam } = params;

  const rows: unknown = await trpcClient[tier].list.query({
    archived,
    search: search.trim() || undefined,
    tags: tags && tags.length > 0 ? tags : undefined,
    tagMode,
    ...pageRange(pageParam),
  });
  // TypeScript can't tie the router picked by `tier` to that router's rows.
  return rows as TierNotes[T][];
}

const MAX_RETRIES = 3;

/** One list of a tier: from the server, and without a connection from this device's copy. */
export function tierQueryOptions<T extends Tier>(tier: T, userId: string | undefined, filters: TierFilters) {
  const fromDevice = async (pageParam: number) => {
    if (!userId) throw new NotOnDeviceError();
    return (await localRows(userId, tier, filters, pageRange(pageParam))) as unknown as TierNotes[T][];
  };
  // For an infinite query it is given, and returns, all pages. The library's types say one.
  const persister: QueryPersister<TierNotes[T][], QueryKey, number> = (ask, context, query) =>
    startWithLocalPage(
      () => ask(context as Parameters<typeof ask>[0]),
      query,
      isOnline,
      () => fromDevice(0),
    );
  return {
    queryKey: tierQueryKey(tier, userId, filters),
    queryFn: ({ pageParam }: { pageParam: number }) =>
      isOnline() ? fetchTierPage(tier, { ...filters, pageParam }) : fromDevice(pageParam),
    initialPageParam: 0,
    getNextPageParam,
    // Being offline is no reason to wait: the device answers instead.
    networkMode: 'always' as const,
    retry: (failures: number, error: Error) => failures < MAX_RETRIES && !(error instanceof NotOnDeviceError),
    // Searching the device while the server is asked would show one order and then another.
    persister: filters.search?.trim() ? undefined : persister,
  };
}

export function tierPrefetchOptions<T extends Tier>(tier: T, userId: string) {
  return { ...tierQueryOptions(tier, userId, { archived: false }), pages: 1 };
}
