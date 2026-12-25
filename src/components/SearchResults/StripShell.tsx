'use client';

import { Children, type ReactNode } from 'react';
import Link from 'next/link';
import { ArrowRight } from 'lucide-react';
import { InlineSvg } from '@irondsd/inline-svg';
import { useLoadMoreSentinel } from '@/hooks/useLoadMoreSentinel';
import type { Tier } from '@/lib/tiers';
import s from './SearchResults.module.scss';

const TITLES: Record<Tier, string> = { notes: 'Notes', secrets: 'Secrets', seals: 'Seals' };

/** What a tier's strip takes from the search results. */
export type TierStripProps<T> = {
  notes: T[];
  query: string;
  /** Show only this many, with a link to the full results page. */
  cap?: number;
  onLoadMore?: () => void;
  hasMore: boolean;
  isLoadingMore: boolean;
  onItemClick?: () => void;
};

type StripShellProps = Omit<TierStripProps<unknown>, 'onItemClick'> & { tier: Tier; children: ReactNode };

export function StripShell({ tier, notes, query, cap, onLoadMore, hasMore, isLoadingMore, children }: StripShellProps) {
  const sentinelRef = useLoadMoreSentinel({ onLoadMore, hasMore, isLoadingMore, withinParent: true });

  return (
    <section className={s.section}>
      <header className={s.sectionHeader}>
        <span className={s.tierBadge}>
          <InlineSvg src={`/icons/${tier}.svg`} className="w-4 h-4" />
        </span>
        <h2 className={s.sectionTitle}>{TITLES[tier]}</h2>
        <span className={s.sectionCount}>
          {notes.length}
          {hasMore ? '+' : ''}
        </span>
        {cap !== undefined && (
          <Link href={`/search?q=${encodeURIComponent(query)}&tiers=${tier}`} className={s.seeAll}>
            See all <ArrowRight size={13} strokeWidth={1.9} />
          </Link>
        )}
      </header>
      <div className={s.strip}>
        {Children.map(children, (child) => (child ? <div className={s.stripItem}>{child}</div> : null))}
        {hasMore && <div ref={sentinelRef} className={s.sentinel} />}
        {isLoadingMore && <div className={s.stripSpinner} />}
      </div>
    </section>
  );
}
