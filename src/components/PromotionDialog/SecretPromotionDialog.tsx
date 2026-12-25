'use client';

import { useId, useState } from 'react';
import { ShieldCheck } from 'lucide-react';

import { useEncryption } from '@/contexts/EncryptionContext';
import { PassphraseField } from './PassphraseField';
import { PromotionFrame, promotionErrorMessage, type PromotionDialogProps } from './PromotionFrame';

export function SecretPromotionDialog({ onCancel, onDone, onPromote }: PromotionDialogProps) {
  const { mek, lockType, rehydrate, unlock } = useEncryption();
  const passphraseId = useId();
  const [passphrase, setPassphrase] = useState('');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('Preparing secret…');
  const [error, setError] = useState('');
  const [forcePassphrase, setForcePassphrase] = useState(false);

  const needsPassphrase = !mek && (lockType !== 'soft' || forcePassphrase);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (needsPassphrase && !passphrase) {
      setError('Passphrase is required.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      let key = mek;
      if (!key && lockType === 'soft' && !forcePassphrase) {
        try {
          key = await rehydrate();
        } catch {
          setForcePassphrase(true);
          if (!passphrase) {
            setError('Your vault session expired. Enter your passphrase to continue.');
            setBusy(false);
            return;
          }
        }
      }
      if (!key) key = await unlock(passphrase);
      await onPromote(key, setProgress);
      onDone();
    } catch (caught) {
      setError(promotionErrorMessage(caught, 'Could not move this secret. Nothing was changed.'));
      setBusy(false);
    }
  };

  return (
    <PromotionFrame
      title="Move secret to Seals?"
      description="Its content and full history will be re-encrypted with a unique key. This move cannot be undone."
      icon={<ShieldCheck />}
      busy={busy}
      progress={progress}
      error={error}
      submitLabel="Move to Seals"
      onCancel={onCancel}
      onSubmit={handleSubmit}
    >
      {needsPassphrase && (
        <PassphraseField
          id={passphraseId}
          label="Vault passphrase"
          value={passphrase}
          onChange={setPassphrase}
          autoComplete="current-password"
          disabled={busy}
          autoFocus
        />
      )}
      {mek && (
        <div className="flex gap-2.5 rounded-lg bg-primary/8 p-3 text-sm">
          <ShieldCheck className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
          <p>Your unlocked vault is ready. The move will preserve metadata, tags, attachments, and history.</p>
        </div>
      )}
    </PromotionFrame>
  );
}
