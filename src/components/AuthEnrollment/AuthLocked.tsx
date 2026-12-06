'use client';

import { useEffect, useRef, useState } from 'react';
import { Fingerprint, Lock } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { BiometricError } from '@/lib/otpBiometric';
import s from './AuthEnrollment.module.scss';

type AuthLockedProps = {
  onUnlock: () => Promise<void>;
  /** Forgets this device so the passphrase can set it up again. */
  onReset: () => Promise<void>;
};

/**
 * Android's Chrome will show the biometric sheet without a tap, so it is opened
 * straight away there. iOS (every browser on it is WebKit) and desktop Safari
 * only run WebAuthn from a gesture, and a desktop that just switched tabs
 * should not have a system sheet sprung on it, so everywhere else waits for
 * the button.
 */
const shouldAutoPrompt = () => typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent);

export function AuthLocked({ onUnlock, onReset }: AuthLockedProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [broken, setBroken] = useState(false);
  const autoPrompted = useRef(false);

  const unlock = async (auto = false) => {
    setBusy(true);
    setError(null);
    try {
      await onUnlock();
    } catch (err) {
      const kind = err instanceof BiometricError ? err.kind : 'failed';
      if (kind === 'unwrap-failed' || kind === 'no-prf') {
        setBroken(true);
        setError('The passkey that locked your codes no longer works on this device.');
      } else if (kind === 'cancelled') {
        // Dismissing the sheet that opened on its own is not an error.
        if (!auto) setError('Not unlocked. Try again when you’re ready.');
      } else {
        setError(err instanceof Error ? err.message : 'Could not unlock. Try again.');
      }
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (autoPrompted.current || !shouldAutoPrompt()) return;
    autoPrompted.current = true;
    void unlock(true);
    // Once per mount: a re-lock remounts this component.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className={s.wrap} data-testid="auth-locked">
      <div className={s.icon}>
        <Lock size={28} strokeWidth={1.4} />
      </div>

      <h2 className={s.heading}>Codes are locked</h2>
      <p className={s.sub}>Confirm it’s you with Face ID, Touch ID or fingerprint to show your codes.</p>

      <div className={s.actionsStack}>
        {broken ? (
          <Button onClick={() => void onReset()} data-testid="auth-locked-reset">
            Set up again with passphrase
          </Button>
        ) : (
          <Button onClick={() => void unlock()} disabled={busy} data-testid="auth-unlock">
            <Fingerprint size={16} />
            {busy ? 'Waiting…' : 'Unlock'}
          </Button>
        )}
      </div>

      {error && (
        <p className={s.error} role="alert">
          {error}
        </p>
      )}

      {!broken && (
        <p className={s.footnote}>
          Lost your passkey?{' '}
          <button type="button" className={s.linkButton} onClick={() => void onReset()}>
            Set up this device again with your passphrase
          </button>
        </p>
      )}
    </div>
  );
}
