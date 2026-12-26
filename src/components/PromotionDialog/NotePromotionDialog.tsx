'use client';

import { useEffect, useId, useState } from 'react';
import { useSession } from 'next-auth/react';
import { AlertTriangle, LockKeyhole, ShieldCheck } from 'lucide-react';

import { MAX_PASSPHRASE_LENGTH, MIN_PASSPHRASE_LENGTH } from '@/config/constants';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { useSecurityPreferences } from '@/hooks/useSecurityPreferences';
import { trpcClient } from '@/lib/trpcClient';
import { acquireResumableVaultKey, acquireVaultKeyWithPassphrase, createVaultProfile } from '@/lib/vaultKey';
import { PassphraseField } from './PassphraseField';
import { PromotionFrame, promotionErrorMessage, type PromotionDialogProps } from './PromotionFrame';

export function NotePromotionDialog({ onCancel, onDone, onPromote }: PromotionDialogProps) {
  const { data: session } = useSession();
  const { data: security } = useSecurityPreferences();
  const passphraseId = useId();
  const confirmId = useId();
  const [profileExists, setProfileExists] = useState<boolean | null>(null);
  const [resumableKey, setResumableKey] = useState<CryptoKey | null>(null);
  const [passphrase, setPassphrase] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('Checking vault…');
  const [error, setError] = useState('');

  const userId = session?.user?.id;
  const isOnline = useOnlineStatus();

  useEffect(() => {
    if (!isOnline) return;
    let active = true;
    void (async () => {
      try {
        const profile = await trpcClient.encryption.profile.query();
        if (!active) return;
        if (profile.exists) {
          const key = await acquireResumableVaultKey({ userId, allowed: security?.cacheServerShare });
          if (active) {
            setResumableKey(key);
            setProfileExists(true);
            setError('');
          }
        } else {
          setProfileExists(false);
          setError('');
        }
      } catch {
        if (active) setError('Could not check your encrypted-notes setup. Please try again.');
      }
    })();
    return () => {
      active = false;
    };
  }, [isOnline, security?.cacheServerShare, userId]);

  const validateSetup = () => {
    if (passphrase.length < MIN_PASSPHRASE_LENGTH)
      return `Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters.`;
    if (passphrase.length > MAX_PASSPHRASE_LENGTH)
      return `Passphrase must be at most ${MAX_PASSPHRASE_LENGTH} characters.`;
    if (passphrase !== confirm) return 'Passphrases do not match.';
    return '';
  };

  const acquireKey = async () => {
    if (resumableKey) return resumableKey;
    if (!profileExists) return (await createVaultProfile(passphrase)).mek;
    return (await acquireVaultKeyWithPassphrase(passphrase, { userId, allowed: security?.cacheServerShare })).mek;
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (profileExists === null) return;
    if (!resumableKey && !passphrase) {
      setError('Passphrase is required.');
      return;
    }
    if (!profileExists) {
      const validation = validateSetup();
      if (validation) {
        setError(validation);
        return;
      }
    }

    setBusy(true);
    setError('');
    try {
      setProgress(profileExists ? 'Unlocking for this move…' : 'Creating encryption keys…');
      const key = await acquireKey();
      await onPromote(key, setProgress);
      onDone();
    } catch (caught) {
      setError(promotionErrorMessage(caught, 'Could not move this note. Nothing was changed.'));
      setBusy(false);
    }
  };

  const needsPassphrase = profileExists === true && !resumableKey;
  return (
    <PromotionFrame
      title="Move note to Secrets?"
      description="Its content, attachments, and version history will be encrypted. This move cannot be undone."
      icon={<LockKeyhole />}
      busy={busy}
      progress={progress}
      error={error}
      submitLabel="Move to Secrets"
      submitDisabled={profileExists === null}
      onCancel={onCancel}
      onSubmit={handleSubmit}
    >
      {profileExists === null ? (
        <div
          className="h-16 animate-pulse rounded-lg bg-muted motion-reduce:animate-none"
          aria-label="Checking encryption setup"
        />
      ) : profileExists === false ? (
        <div className="grid gap-4">
          <div className="flex gap-2.5 rounded-lg border border-primary/20 bg-primary/8 p-3 text-sm">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
            <p>
              First, create a vault passphrase. It is never stored and encrypted notes cannot be recovered if you forget
              it.
            </p>
          </div>
          <PassphraseField
            id={passphraseId}
            label="New passphrase"
            value={passphrase}
            onChange={setPassphrase}
            autoComplete="new-password"
            disabled={busy}
            autoFocus
          />
          <PassphraseField
            id={confirmId}
            label="Confirm passphrase"
            value={confirm}
            onChange={setConfirm}
            autoComplete="new-password"
            disabled={busy}
          />
        </div>
      ) : needsPassphrase ? (
        <div className="grid gap-3">
          <input
            type="text"
            autoComplete="username"
            value={session?.user?.name ?? ''}
            readOnly
            aria-hidden="true"
            className="hidden"
          />
          <p className="text-sm text-muted-foreground">
            Enter your vault passphrase for this move. The Notes page will remain outside the vault.
          </p>
          <PassphraseField
            id={passphraseId}
            label="Vault passphrase"
            value={passphrase}
            onChange={setPassphrase}
            autoComplete="current-password"
            disabled={busy}
            autoFocus
          />
        </div>
      ) : (
        <div className="flex gap-2.5 rounded-lg bg-primary/8 p-3 text-sm">
          <ShieldCheck className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
          <p>Your active vault session can authorize this move. No passphrase is needed.</p>
        </div>
      )}
    </PromotionFrame>
  );
}
