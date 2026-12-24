import { useEffect, useRef } from 'react';

type LoadMoreOptions = {
  onLoadMore?: () => void;
  hasMore?: boolean;
  isLoadingMore?: boolean;
  /** Watch within the sentinel's own scrolling parent rather than the viewport. */
  withinParent?: boolean;
};

/** Attach the returned ref to an element after the last item; scrolling it into view loads the next page. */
export function useLoadMoreSentinel({ onLoadMore, hasMore, isLoadingMore, withinParent = false }: LoadMoreOptions) {
  const sentinelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || !hasMore || !onLoadMore) return;
    const observer = new IntersectionObserver(
      (entries) => {
        // Entries queue up while the main thread is busy, so one callback can
        // carry "out of view" followed by "in view". Only the last is current,
        // and no further callback comes while the sentinel stays put.
        if (entries[entries.length - 1].isIntersecting && !isLoadingMore) onLoadMore();
      },
      { threshold: 0.1, root: withinParent ? sentinel.parentElement : null },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, isLoadingMore, onLoadMore, withinParent]);

  return sentinelRef;
}
