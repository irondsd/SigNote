import type { TierGridProps } from './BaseGrid';

/** The parts of a tier's infinite query (`useNotes` and friends) that its pages read. */
export type TierListQuery<T> = {
  data?: { pages: T[][] };
  isLoading: boolean;
  isFetchingNextPage: boolean;
  hasNextPage: boolean;
  isFetchNextPageError: boolean;
  fetchNextPage: () => unknown;
};

export const gridProps = <T>(query: TierListQuery<T>) =>
  ({
    notes: query.data?.pages.flat() ?? [],
    onLoadMore: () => query.fetchNextPage(),
    hasMore: query.hasNextPage,
    moreFailed: query.isFetchNextPageError,
    isLoadingMore: query.isFetchingNextPage,
  }) satisfies TierGridProps<T>;
