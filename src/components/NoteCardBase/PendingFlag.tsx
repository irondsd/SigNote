'use client';

import { CloudOff, LoaderCircle, TriangleAlert } from 'lucide-react';

import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import type { PendingMark } from '@/lib/tiers';
import s from './NoteCardBase.module.scss';

/** What a card says about changes that are only on this device so far. */
export function PendingFlag({ pending }: { pending: PendingMark }) {
  const isOnline = useOnlineStatus();

  if (pending === 'attention') {
    return (
      <span
        className={s.attentionIndicator}
        data-testid="attention-flag"
        role="img"
        aria-label="Needs your attention"
        title="Could not be saved to your account"
      >
        <TriangleAlert size={12} />
      </span>
    );
  }
  if (pending === 'waiting' || !isOnline) {
    return (
      <span
        className={s.waitingIndicator}
        data-testid="waiting-flag"
        role="img"
        aria-label="Waiting to be sent"
        title="Only on this device until you're back online"
      >
        <CloudOff size={12} />
      </span>
    );
  }
  return (
    <span className={s.savingIndicator} data-testid="saving-flag" role="img" aria-label="Saving" title="Saving…">
      <LoaderCircle size={12} />
    </span>
  );
}
