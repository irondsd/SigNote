import { useEffect } from 'react';
import type { useSession } from 'next-auth/react';

import type { OtpPhase } from './types';

const SYNC_INTERVAL_MS = 5 * 60 * 1000;

type SyncTriggers = {
  phase: OtpPhase;
  sessionStatus: ReturnType<typeof useSession>['status'];
  sync: () => Promise<void>;
  onOffline: () => void;
};

/** Decides *when* the vault syncs: at once, on a timer, on return to the tab, and on reconnecting. */
export function useSyncTriggers({ phase, sessionStatus, sync, onOffline }: SyncTriggers): void {
  useEffect(() => {
    if (phase !== 'ready' || sessionStatus !== 'authenticated') return;
    void sync();

    const syncWhenVisible = () => {
      if (document.visibilityState === 'visible') void sync();
    };
    const timer = window.setInterval(() => void sync(), SYNC_INTERVAL_MS);
    window.addEventListener('focus', syncWhenVisible);
    document.addEventListener('visibilitychange', syncWhenVisible);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', syncWhenVisible);
      document.removeEventListener('visibilitychange', syncWhenVisible);
    };
  }, [phase, sessionStatus, sync]);

  /**
   * Losing the network has to mark sync stale immediately. Waiting for the next
   * request to fail would leave the state reading 'online' for as long as
   * nothing happened to be in flight — long enough for the user to open the add
   * dialog, fill it in and only then discover the write cannot land. Re-checked on
   * every phase change, because resolving a vault resets the sync state.
   */
  useEffect(() => {
    const onOnline = () => {
      if (phase === 'ready' && sessionStatus === 'authenticated') void sync();
    };
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    if (!navigator.onLine) onOffline();
    return () => {
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
    };
  }, [phase, sessionStatus, sync, onOffline]);
}
