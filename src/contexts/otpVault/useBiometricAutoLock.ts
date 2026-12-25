import { useEffect } from 'react';

/** Background time after which a biometric device locks. Short enough that a
 *  phone grabbed from your hand and reopened later asks again; long enough to
 *  switch to another app, paste a code and come back. */
export const BIOMETRIC_LOCK_AFTER_HIDDEN_MS = 30 * 1000;
/** Codes left on screen with nobody touching the page. */
const BIOMETRIC_IDLE_LOCK_MS = 2 * 60 * 1000;
const IDLE_CHECK_INTERVAL_MS = 5000;

const ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const;

/**
 * Leaving the Auth section unmounts the vault provider, which drops the key on
 * its own. This covers staying on it: the app sent to the background, and codes
 * left on screen untouched.
 */
export function useBiometricAutoLock(active: boolean, lock: () => void): void {
  useEffect(() => {
    if (!active) return;

    let hiddenAt: number | null = document.visibilityState === 'hidden' ? Date.now() : null;
    let lastActivity = Date.now();

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAt = Date.now();
        return;
      }
      // Timers do not run reliably in a backgrounded PWA, so the elapsed time
      // is measured on return rather than counted down while away.
      if (hiddenAt !== null && Date.now() - hiddenAt >= BIOMETRIC_LOCK_AFTER_HIDDEN_MS) lock();
      hiddenAt = null;
      lastActivity = Date.now();
    };
    const onActivity = () => {
      lastActivity = Date.now();
    };
    const idleCheck = window.setInterval(() => {
      if (document.visibilityState === 'visible' && Date.now() - lastActivity >= BIOMETRIC_IDLE_LOCK_MS) lock();
    }, IDLE_CHECK_INTERVAL_MS);

    document.addEventListener('visibilitychange', onVisibility);
    for (const type of ACTIVITY_EVENTS) window.addEventListener(type, onActivity, { passive: true });
    return () => {
      window.clearInterval(idleCheck);
      document.removeEventListener('visibilitychange', onVisibility);
      for (const type of ACTIVITY_EVENTS) window.removeEventListener(type, onActivity);
    };
  }, [active, lock]);
}
