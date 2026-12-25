import { InlineSvg } from '@irondsd/inline-svg';
import { Loader2 } from 'lucide-react';

import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { useProfile, type TierCounts } from '@/hooks/useProfile';
import s from './page.module.scss';

// The same four icons the nav uses, so a tile reads as the section it counts.
const STATS = [
  { key: 'notes', label: 'Notes', icon: 'notes.svg' },
  { key: 'secrets', label: 'Secrets', icon: 'secrets.svg' },
  { key: 'seals', label: 'Seals', icon: 'seals.svg' },
  { key: 'auth', label: 'Auth', icon: 'auth.svg' },
] as const;

type StatItemProps = {
  icon: string;
  label: string;
  counts: TierCounts | undefined;
  testId: string;
  isLoading: boolean;
};

function StatItem({ icon, label, counts, testId, isLoading }: StatItemProps) {
  return (
    <div className={s.statItem}>
      <InlineSvg src={`/icons/${icon}`} className={s.statIcon} />
      <span className={s.statValue} data-testid={`${testId}-count`}>
        {isLoading && counts === undefined ? <Loader2 size={20} className={s.spinner} /> : (counts?.active ?? '—')}
      </span>
      <span className={s.statLabel}>{label}</span>
      {/* Always rendered, faded out at zero: the tiles keep the same height and
          the count stays readable to tests either way. */}
      <span className={`${s.statArchived} ${counts?.archived ? '' : s.statArchivedEmpty}`}>
        <span data-testid={`${testId}-archived-count`}>{counts?.archived ?? 0}</span> archived
      </span>
    </div>
  );
}

export function StatisticsCard() {
  const { data: profile, isLoading } = useProfile();
  return (
    <Card>
      <CardHeader>
        <CardTitle>Statistics</CardTitle>
      </CardHeader>
      <CardContent>
        <div className={s.statsGrid}>
          {STATS.map(({ key, label, icon }) => (
            <StatItem
              key={key}
              icon={icon}
              label={label}
              counts={profile?.counts[key]}
              testId={key}
              isLoading={isLoading}
            />
          ))}
        </div>
      </CardContent>
    </Card>
  );
}
