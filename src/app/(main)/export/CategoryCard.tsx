import { RefreshCw } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Switch } from '@/components/ui/switch';
import { formatBytes } from '@/utils/formatBytes';
import { CATEGORIES } from './categories';
import type { useExportSelection } from './useExportSelection';
import s from './page.module.scss';

type CategoryCardProps = ReturnType<typeof useExportSelection> & { disabled: boolean };

export function CategoryCard({
  summary,
  loading,
  loadError,
  refresh,
  selection,
  setSelection,
  estimatedBytes,
  disabled,
}: CategoryCardProps) {
  return (
    <Card>
      <CardHeader className={s.cardHeader}>
        <CardTitle role="heading" aria-level={2}>
          Choose what to include
        </CardTitle>
        <Button variant="ghost" size="sm" onClick={() => void refresh()} disabled={loading || disabled}>
          <RefreshCw aria-hidden="true" className={loading ? s.spin : undefined} /> Refresh
        </Button>
      </CardHeader>
      <CardContent className={s.categoryList} aria-busy={loading}>
        {loadError ? (
          <div className={s.inlineError}>Could not load your vault summary. Try refreshing.</div>
        ) : (
          CATEGORIES.map(({ key, label, description }) => {
            const details = summary?.categories[key];
            return (
              <label className={s.categoryRow} key={key}>
                <span className={s.categoryText}>
                  <span className={s.categoryTitle}>{label}</span>
                  <span>{description}</span>
                </span>
                <span className={s.categoryMeta}>
                  {loading ? 'Loading…' : `${details?.count ?? 0} · ${formatBytes(details?.estimatedBytes ?? 0)}`}
                </span>
                <Switch
                  checked={selection[key]}
                  onCheckedChange={(checked) => setSelection((current) => ({ ...current, [key]: checked }))}
                  disabled={disabled || loading}
                  aria-label={`Include ${label}`}
                />
              </label>
            );
          })
        )}
        <div className={s.totalRow}>
          <span>Estimated source size</span>
          <strong>{formatBytes(estimatedBytes)}</strong>
        </div>
      </CardContent>
    </Card>
  );
}
