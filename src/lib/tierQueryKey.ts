import type { QueryKey } from '@tanstack/react-query';
import type { Tier } from '@/lib/tiers';

export type TierFilters = {
  archived?: boolean;
  search?: string;
  tags?: string[];
  tagMode?: 'or' | 'and';
};

export type TierView = 'active' | 'archived' | 'all';

export function viewLabel(archived?: boolean): TierView {
  if (archived === undefined) return 'all';
  return archived ? 'archived' : 'active';
}

/** The key of one tier list. Read it back with `readTierQueryKey`, never by index. */
export function tierQueryKey(tier: Tier, userId: string | undefined, filters: TierFilters): QueryKey {
  const { archived, search = '', tags, tagMode = 'or' } = filters;
  const base = [tier, userId, viewLabel(archived), search.trim()];
  // Unfiltered views keep the four-part key that persisted lists were saved under.
  return tags?.length ? [...base, `${tagMode}:${[...tags].sort().join(',')}`] : base;
}

function readTagFilter(filter: string) {
  const separator = filter.indexOf(':');
  return { mode: filter.slice(0, separator) as 'or' | 'and', tags: filter.slice(separator + 1).split(',') };
}

export function readTierQueryKey([, , view, search, tagFilter]: QueryKey) {
  return {
    view: view as TierView,
    search: typeof search === 'string' ? search : '',
    /** Ordered by relevance rather than by pin and position. */
    isSearch: !!search,
    /** Shows a subset of its view, which only the server can decide. */
    isFiltered: !!search || !!tagFilter,
    tagFilter: typeof tagFilter === 'string' && tagFilter ? readTagFilter(tagFilter) : null,
  };
}
