'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Fingerprint } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import type { PublicKeyCredentialCreationOptionsJSON } from '@simplewebauthn/browser';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import {
  BiometricError,
  createPasskeyWithPrf,
  prfFromCredential,
  prfFromExistingPasskey,
  wrapVaultKey,
  type BiometricWrap,
  type CreatedPasskey,
  type PrfResult,
} from '@/lib/otpBiometric';
import { creationOptions } from '@/lib/passkeyClient';
import { refetchAfterWrite } from '@/lib/refetchAfterWrite';
import { trpcClient } from '@/lib/trpcClient';
import s from './AuthEnrollment.module.scss';

type BiometricSetupProps = {
  userId: string;
  /** The raw vault key, derived from the MEK by the caller. */
  keyBits: Uint8Array;
  onComplete: (wrap: BiometricWrap) => Promise<void>;
  onCancel: () => void;
};

/**
 * existing — the account has a passkey; ask for it.
 * create   — none (or none here); make one, which also signs in.
 * confirm  — created, but the platform withheld PRF at creation (iOS); one
 *            more tap evaluates it.
 */
type Step = 'loading' | 'existing' | 'create' | 'confirm';

type Config = { rpId: string; passkeyCount: number };

/**
 * The second half of "Trust with biometrics": tie the device's key to a
 * passkey. Every button calls WebAuthn first thing in its click handler —
 * iOS refuses a ceremony that is not started directly by a tap — so the
 * network calls it needs are made when a step appears, not when it is used.
 */
export function BiometricSetup({ userId, keyBits, onComplete, onCancel }: BiometricSetupProps) {
  const queryClient = useQueryClient();
  const [step, setStep] = useState<Step>('loading');
  const [busy, setBusy] = useState(false);
  /** Creation options are on their way; until they land there is no ceremony to start. */
  const [preparing, setPreparing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const configRef = useRef<Config | null>(null);
  const creationOptionsRef = useRef<PublicKeyCredentialCreationOptionsJSON | null>(null);
  const createdRef = useRef<CreatedPasskey | null>(null);

  const prepareCreate = useCallback(async () => {
    creationOptionsRef.current = null;
    setPreparing(true);
    try {
      creationOptionsRef.current = creationOptions(await trpcClient.passkeys.registrationOptions.mutate());
    } finally {
      setPreparing(false);
    }
  }, []);

  const goCreate = useCallback(
    (message: string | null = null) => {
      setError(message);
      setStep('create');
      void prepareCreate().catch(() => setError('Could not reach SigNote. Check your connection and try again.'));
    },
    [prepareCreate],
  );

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const config = (await trpcClient.passkeys.unlockConfig.query()) as Config;
        if (cancelled) return;
        configRef.current = config;
        if (config.passkeyCount > 0) setStep('existing');
        else goCreate();
      } catch {
        if (!cancelled) setError('Could not reach SigNote. Check your connection and try again.');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [goCreate]);

  const finish = async (prf: PrfResult) => {
    const wrap = await wrapVaultKey({ keyBits, prf, userId });
    await onComplete(wrap);
  };

  const reuseExisting = async () => {
    const config = configRef.current;
    if (!config) return;
    setBusy(true);
    setError(null);
    try {
      await finish(await prfFromExistingPasskey({ rpId: config.rpId, userId }));
    } catch (err) {
      const kind = err instanceof BiometricError ? err.kind : 'failed';
      if (kind === 'not-on-device') goCreate('That passkey is on another device. Create one on this device instead.');
      else if (kind === 'no-prf') goCreate('That passkey can’t lock codes. Create a new one on this device instead.');
      else if (kind === 'wrong-account') setError('That passkey belongs to a different SigNote account.');
      else if (kind === 'cancelled') setError('No passkey was used. If yours isn’t on this device, create one here.');
      else setError(err instanceof Error ? err.message : 'Something went wrong. Try again.');
    } finally {
      setBusy(false);
    }
  };

  const create = async () => {
    const options = creationOptionsRef.current;
    if (!options) {
      // Preparing failed earlier. Fetch again; the next tap starts the ceremony.
      goCreate();
      return;
    }
    setBusy(true);
    setError(null);
    let created: CreatedPasskey;
    try {
      created = await createPasskeyWithPrf(options);
    } catch (err) {
      const kind = err instanceof BiometricError ? err.kind : 'failed';
      if (kind === 'already-registered') {
        setError('A SigNote passkey is already saved on this device. Use it instead.');
        setStep('existing');
      } else if (kind === 'cancelled') {
        setError('No passkey was created.');
        // A challenge is single-use whether or not the ceremony finished.
        void prepareCreate().catch(() => undefined);
      } else {
        setError(err instanceof Error ? err.message : 'Something went wrong. Try again.');
        void prepareCreate().catch(() => undefined);
      }
      setBusy(false);
      return;
    }

    // Register it as a sign-in passkey straight away: that half is useful on
    // its own even if the biometric half cannot be completed.
    try {
      await trpcClient.passkeys.finishRegistration.mutate({ response: created.registration });
      void refetchAfterWrite(queryClient, ['passkeys', userId]);
    } catch {
      toast.warning('The passkey works for unlocking codes here, but could not be added as a sign-in method.');
    }

    try {
      if (created.prfEnabled === false) {
        setError(
          'Your passkey was added for signing in, but this device’s passkeys can’t lock codes. ' +
            'Go back and trust the device without biometrics instead.',
        );
        return;
      }
      if (created.prf) {
        await finish({ credentialId: created.credentialId, rpId: created.rpId, salt: created.salt, prf: created.prf });
        return;
      }
      createdRef.current = created;
      setStep('confirm');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong. Try again.');
    } finally {
      setBusy(false);
    }
  };

  const confirm = async () => {
    const created = createdRef.current;
    if (!created) return;
    setBusy(true);
    setError(null);
    try {
      const prf = await prfFromCredential({
        rpId: created.rpId,
        credentialId: created.credentialId,
        salt: created.salt,
      });
      await finish({ credentialId: created.credentialId, rpId: created.rpId, salt: created.salt, prf });
    } catch (err) {
      const kind = err instanceof BiometricError ? err.kind : 'failed';
      if (kind === 'cancelled') setError('Not confirmed. Tap Confirm to try again.');
      else if (kind === 'no-prf') setError('This device’s passkeys can’t lock codes. Trust it without biometrics.');
      else setError(err instanceof Error ? err.message : 'Something went wrong. Try again.');
    } finally {
      setBusy(false);
    }
  };

  const copy: Record<Step, { heading: string; sub: string; action: string; run?: () => Promise<void> }> = {
    loading: { heading: 'Lock codes with biometrics', sub: 'Checking your passkeys…', action: 'Continue' },
    existing: {
      heading: 'Use your passkey',
      sub: 'You already sign in with a passkey. Confirm with Face ID, Touch ID or fingerprint to make it unlock your codes on this device too.',
      action: 'Use my passkey',
      run: reuseExisting,
    },
    create: {
      heading: 'Create a passkey on this device',
      sub: 'It locks your codes behind Face ID, Touch ID or fingerprint, and signs you in to SigNote too — one passkey for both.',
      action: 'Create passkey',
      run: create,
    },
    confirm: {
      heading: 'One more confirmation',
      sub: 'Your passkey is ready. Confirm once more to lock your codes with it.',
      action: 'Confirm',
      run: confirm,
    },
  };
  const current = copy[step];

  return (
    <div className={s.wrap} data-testid="auth-biometric-setup">
      <div className={s.icon}>
        <Fingerprint size={30} strokeWidth={1.4} />
      </div>

      <h2 className={s.heading}>{current.heading}</h2>
      <p className={s.sub}>{current.sub}</p>

      <div className={s.actionsStack}>
        <Button
          onClick={() => void current.run?.()}
          disabled={busy || step === 'loading' || (step === 'create' && preparing)}
          data-testid="auth-biometric-continue"
        >
          <Fingerprint size={16} />
          {busy ? 'Waiting for passkey…' : current.action}
        </Button>
        {step === 'existing' && (
          <Button variant="outline" onClick={() => goCreate()} disabled={busy}>
            Create a new passkey here instead
          </Button>
        )}
        <Button variant="ghost" onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
      </div>

      {error && (
        <p className={s.error} role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
