'use client';

import { useState } from 'react';
import { Fingerprint, Laptop, ShieldCheck, WifiOff } from 'lucide-react';

import { Button } from '@/components/ui/button';
import s from './AuthEnrollment.module.scss';

type AuthEnrollmentProps = {
  onEnroll: (trust: boolean) => Promise<void>;
  /** Trust, with the key locked behind a passkey. Continues in `BiometricSetup`. */
  onEnrollBiometric: () => Promise<void>;
  /** Offered only where a platform authenticator can do it — in practice a
   *  phone, or a laptop with Touch ID / Windows Hello. */
  biometricSupported: boolean;
  /** Enrollment reads the server share, so it cannot happen offline. */
  online: boolean;
};

/**
 * The one moment the user agrees to a weaker boundary than Secrets and Seals
 * get. Trusting the device persists the authenticator key in this browser so
 * codes survive a restart and work offline; declining keeps the key in memory
 * for this visit only.
 *
 * The third choice, where the device supports it, keeps the trusted device's
 * offline codes but stores the key only locked by a passkey, so opening them
 * takes Face ID, Touch ID or a fingerprint.
 *
 * The key is domain-separated from the note vault, so no choice affects how
 * Secrets and Seals lock.
 */
export function AuthEnrollment({ onEnroll, onEnrollBiometric, biometricSupported, online }: AuthEnrollmentProps) {
  const [busy, setBusy] = useState<'biometric' | 'trust' | 'session' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = (choice: 'biometric' | 'trust' | 'session') => async () => {
    setBusy(choice);
    setError(null);
    try {
      if (choice === 'biometric') await onEnrollBiometric();
      else await onEnroll(choice === 'trust');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not set up the authenticator');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className={s.wrap}>
      <div className={s.icon}>
        <ShieldCheck size={30} strokeWidth={1.4} />
      </div>

      <h2 className={s.heading}>Set up the authenticator on this device</h2>
      <p className={s.sub}>
        Your codes are generated here, never on the server. To do that, this device needs a key derived from your
        encryption passphrase.
      </p>

      <ul className={s.points}>
        {biometricSupported && (
          <li>
            <Fingerprint size={15} />
            <span>
              <strong>Trusted, with biometrics:</strong> same as trusted, but the key is locked by a passkey. Codes show
              only after Face ID, Touch ID or fingerprint, and lock again when you leave the app. Best on a phone.
            </span>
          </li>
        )}
        <li>
          <WifiOff size={15} />
          <span>
            <strong>Trusted:</strong> the key is stored in this browser, so codes keep working offline and after a
            restart. Anyone who can use this browser profile can see them.
          </span>
        </li>
        <li>
          <Laptop size={15} />
          <span>
            <strong>This visit only:</strong> the key is kept in memory and forgotten when the tab closes. Best on a
            shared or borrowed machine.
          </span>
        </li>
      </ul>

      {!online && <p className={s.offline}>Setting up needs a connection. Reconnect and try again.</p>}

      {biometricSupported ? (
        <div className={s.actionsStack}>
          <Button onClick={run('biometric')} disabled={!online || busy !== null} data-testid="auth-trust-biometric">
            <Fingerprint size={16} />
            {busy === 'biometric' ? 'Setting up…' : 'Trust with biometrics'}
          </Button>
          <Button
            variant="outline"
            onClick={run('trust')}
            disabled={!online || busy !== null}
            data-testid="auth-trust-device"
          >
            {busy === 'trust' ? 'Setting up…' : 'Trust without biometrics'}
          </Button>
          <Button variant="outline" onClick={run('session')} disabled={!online || busy !== null}>
            {busy === 'session' ? 'Setting up…' : "Don't trust — this visit only"}
          </Button>
        </div>
      ) : (
        <div className={s.actions}>
          <Button onClick={run('trust')} disabled={!online || busy !== null} data-testid="auth-trust-device">
            {busy === 'trust' ? 'Setting up…' : 'Trust this device'}
          </Button>
          <Button variant="outline" onClick={run('session')} disabled={!online || busy !== null}>
            {busy === 'session' ? 'Setting up…' : "Don't trust — this visit only"}
          </Button>
        </div>
      )}

      {error && (
        <p className={s.error} role="alert">
          {error}
        </p>
      )}

      <p className={s.footnote}>
        Either way your seeds stay encrypted on the server. You can remove this device at any time, and your passphrase
        always sets it up again.
      </p>
    </div>
  );
}
