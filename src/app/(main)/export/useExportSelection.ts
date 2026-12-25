import { useCallback, useEffect, useRef, useState } from 'react';

import { trpcClient } from '@/lib/trpcClient';
import type { VaultExportSelection, VaultExportSummary } from '@/lib/vaultBackup/exportTypes';
import { CATEGORIES } from './categories';

/** What the vault holds and which of it to export. Re-read whenever the page regains focus, unless `paused`. */
export function useExportSelection({ paused }: { paused: boolean }) {
  const [summary, setSummary] = useState<VaultExportSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [selection, setSelection] = useState<VaultExportSelection>({
    notes: true,
    secrets: true,
    seals: true,
    authenticators: true,
  });
  const selectionInitialized = useRef(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    setLoadError(false);
    try {
      const next = await trpcClient.vaultExport.summary.query();
      setSummary(next);
      if (!selectionInitialized.current) {
        selectionInitialized.current = true;
        const hasAny = CATEGORIES.some(({ key }) => next.categories[key].count > 0);
        setSelection({
          notes: next.categories.notes.count > 0 || !hasAny,
          secrets: next.categories.secrets.count > 0,
          seals: next.categories.seals.count > 0,
          authenticators: next.categories.authenticators.count > 0,
        });
      }
    } catch {
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const onFocus = () => {
      if (!paused) void refresh();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [paused, refresh]);

  const estimatedBytes = CATEGORIES.filter(({ key }) => selection[key]).reduce(
    (total, { key }) => total + (summary?.categories[key].estimatedBytes ?? 0),
    0,
  );

  return { summary, loading, loadError, refresh, selection, setSelection, estimatedBytes };
}
