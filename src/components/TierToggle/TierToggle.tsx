'use client';

import type { Tier } from '@/lib/tiers';
import { cn } from '@/utils/cn';
import s from './TierToggle.module.scss';
import { InlineSvg } from '@irondsd/inline-svg';

export type TierSet = Set<Tier>;
/** `more` marks the count as a lower bound: the API reports no total. */
export type TierCount = { count: number; more: boolean };
export type TierCounts = Partial<Record<Tier, TierCount>>;

const SEGMENTS = [
  { key: 'notes', label: 'Notes', icon: 'notes.svg' },
  { key: 'secrets', label: 'Secrets', icon: 'secrets.svg' },
  { key: 'seals', label: 'Seals', icon: 'seals.svg' },
] as const satisfies { key: Tier; label: string; icon: string }[];

type TierToggleProps = {
  active: TierSet;
  onChange: (next: TierSet) => void;
  counts?: TierCounts;
  showCounts?: boolean;
};

export function TierToggle({ active, onChange, counts, showCounts }: TierToggleProps) {
  const toggle = (key: Tier) => {
    const next = new Set(active);
    if (next.has(key)) {
      if (next.size > 1) next.delete(key);
    } else {
      next.add(key);
    }
    onChange(next);
  };

  return (
    <div className={s.segmented} role="group" aria-label="Filter by tier">
      {SEGMENTS.map(({ key, label, icon }) => {
        const isActive = active.has(key);
        const c = counts?.[key];
        return (
          <button
            key={key}
            type="button"
            className={cn(s.seg, isActive && s.active)}
            onClick={() => toggle(key)}
            aria-pressed={isActive}
          >
            <InlineSvg src={`/icons/${icon}`} className={'w-4 h-4'} />
            {label}
            {showCounts && c && (
              <span className={cn(s.count, isActive && s.countActive)}>
                {c.count}
                {c.more ? '+' : ''}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
