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

export async function fetchTierPage<T extends Tier>(
  tier: T,
  params: TierFilters & { pageParam: number },
): Promise<TierNotes[T][]> {
  const { archived, search = '', tags, tagMode = 'or', pageParam } = params;
  const isFirstPage = pageParam === 0;

  const rows: unknown = await trpcClient[tier].list.query({
    archived,
    search: search.trim() || undefined,
    tags: tags && tags.length > 0 ? tags : undefined,
    tagMode,
    limit: isFirstPage ? INITIAL_PAGE_SIZE : PAGE_SIZE,
    offset: isFirstPage ? 0 : INITIAL_PAGE_SIZE + (pageParam - 1) * PAGE_SIZE,
  });
  // TypeScript can't tie the router picked by `tier` to that router's rows.
  return rows as TierNotes[T][];
}

export function tierQueryOptions<T extends Tier>(tier: T, userId: string | undefined, filters: TierFilters) {
  return {
    queryKey: tierQueryKey(tier, userId, filters),
    queryFn: ({ pageParam }: { pageParam: number }) => fetchTierPage(tier, { ...filters, pageParam }),
    initialPageParam: 0,
    getNextPageParam,
  };
}

export function tierPrefetchOptions<T extends Tier>(tier: T, userId: string) {
  return { ...tierQueryOptions(tier, userId, { archived: false }), pages: 1 };
}
