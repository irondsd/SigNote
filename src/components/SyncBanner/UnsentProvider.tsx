'use client';

import { useMemo, type ReactNode } from 'react';

import { UnsentContext } from '@/contexts/UnsentContext';
import { usePendingSummary } from '@/hooks/usePendingChanges';
import { pushChanges } from '@/lib/sync/client';

export function UnsentProvider({ children }: { children: ReactNode }) {
  const { waiting, blocked } = usePendingSummary();
  const value = useMemo(() => ({ unsent: waiting + blocked, send: pushChanges }), [blocked, waiting]);
  return <UnsentContext.Provider value={value}>{children}</UnsentContext.Provider>;
}
