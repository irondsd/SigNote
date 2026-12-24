'use client';

import React, { type ReactNode } from 'react';
import Link from 'next/link';
import { ArrowRight } from 'lucide-react';
import s from './SearchResults.module.scss';
import { InlineSvg } from '@irondsd/inline-svg';
import { useLoadMoreSentinel } from '@/hooks/useLoadMoreSentinel';

const TIER_ICONS = {
  notes: 'notes.svg',
  secrets: 'secrets.svg',
  seals: 'seals.svg',
} as const;

type StripShellProps = {
  tier: 'notes' | 'secrets' | 'seals';
  title: string;
  totalCount: number;
  showSeeAll?: boolean;
  seeAllHref?: string;
  onLoadMore?: () => void;
  hasMore?: boolean;
  isLoadingMore?: boolean;
  children: ReactNode;
};

export function StripShell({
  tier,
  title,
  totalCount,
  showSeeAll,
  seeAllHref,
  onLoadMore,
  hasMore,
  isLoadingMore,
  children,
}: StripShellProps) {
  const sentinelRef = useLoadMoreSentinel({ onLoadMore, hasMore, isLoadingMore, withinParent: true });
  const TierIcon = TIER_ICONS[tier];

  return (
    <section className={s.section}>
      <header className={s.sectionHeader}>
        <span className={s.tierBadge}>
          <InlineSvg src={`/icons/${TierIcon}`} className={'w-4 h-4'} />
        </span>
        <h2 className={s.sectionTitle}>{title}</h2>
        <span className={s.sectionCount}>
          {totalCount}
          {hasMore ? '+' : ''}
        </span>
        {showSeeAll && seeAllHref && (
          <Link href={seeAllHref} className={s.seeAll}>
            See all <ArrowRight size={13} strokeWidth={1.9} />
          </Link>
        )}
      </header>
      <div className={s.strip}>
        {React.Children.map(children, (child) => (child ? <div className={s.stripItem}>{child}</div> : null))}
        {hasMore && <div ref={sentinelRef} className={s.sentinel} />}
        {isLoadingMore && <div className={s.stripSpinner} />}
      </div>
    </section>
  );
}
