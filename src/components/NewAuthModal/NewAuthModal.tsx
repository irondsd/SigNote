'use client';

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Camera, ImageDown, KeyRound, Link2, X } from 'lucide-react';
import { toast } from 'sonner';
import posthog from '@/lib/analytics';

import { Backdrop } from '@/components/Backdrop/Backdrop';
import { Modal } from '@/components/Modal/Modal';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Base32Error, decodeBase32, isWeakSecret } from '@/lib/otp/base32';
import { decodeQrFromBlob, imageFromClipboard } from '@/lib/otp/qr';
import { isSameCredential, toOtpSecrets, type OtpSecrets } from '@/lib/otp/record';
import { OtpUriError, parseOtpUri } from '@/lib/otp/uri';
import { useOtpVault } from '@/contexts/OtpVaultContext';
import { ImageDropzone } from './ImageDropzone';
import { EMPTY_MANUAL_DRAFT, ManualEntryForm } from './ManualEntryForm';
import { QrScanner } from './QrScanner';
import s from './NewAuthModal.module.scss';

type Mode = 'scan' | 'image' | 'uri' | 'manual';

const TABS: { id: Mode; label: string; icon: ReactNode }[] = [
  { id: 'scan', label: 'Camera', icon: <Camera size={15} /> },
  { id: 'image', label: 'QR image', icon: <ImageDown size={15} /> },
  { id: 'uri', label: 'Paste link', icon: <Link2 size={15} /> },
  { id: 'manual', label: 'By hand', icon: <KeyRound size={15} /> },
];

/**
 * Touch-primary devices get the camera; everything else gets the image, link
 * and manual paths first. The desktop shell (Electron) allows the camera from
 * 0.3.0; older builds deny it, and the image path works in all of them.
 */
const prefersCamera = () =>
  typeof window !== 'undefined' && window.matchMedia('(hover: none) and (pointer: coarse)').matches;

/** Constant text only — a parse error must never quote the URI or the seed. */
function messageFor(err: unknown): string {
  if (err instanceof OtpUriError || err instanceof Base32Error) return err.message;
  return 'That credential could not be read';
}

type NewAuthModalProps = {
  onClose: () => void;
};

export function NewAuthModal({ onClose }: NewAuthModalProps) {
  const { create, records } = useOtpVault();
  const [mode, setMode] = useState<Mode>(() => (prefersCamera() ? 'scan' : 'image'));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [uri, setUri] = useState('');
  const [manual, setManual] = useState(EMPTY_MANUAL_DRAFT);

  const save = useCallback(
    async (secrets: OtpSecrets, method: Mode) => {
      const duplicate = records.find((r) => r.secrets && isSameCredential(r.secrets, secrets));
      if (duplicate) {
        setError('You already have this credential');
        return;
      }
      setBusy(true);
      try {
        await create({ secrets });
        // Shape only: never the issuer, the account or the seed.
        posthog.capture('otp_record_added', { method });
        toast.success('Credential added');
        onClose();
      } catch {
        setError('Could not save the credential. Check your connection and try again.');
      } finally {
        setBusy(false);
      }
    },
    [create, records, onClose],
  );

  const acceptUri = useCallback(
    async (text: string, method: Mode) => {
      setError(null);
      try {
        const parsed = parseOtpUri(text);
        await save(
          toOtpSecrets({
            issuer: parsed.issuer,
            account: parsed.account,
            secret: parsed.secret,
            algorithm: parsed.algorithm,
            digits: parsed.digits,
            period: parsed.period,
          }),
          method,
        );
      } catch (err) {
        setError(messageFor(err));
      }
    },
    [save],
  );

  const acceptImage = useCallback(
    async (file: File) => {
      setError(null);
      setBusy(true);
      try {
        const text = await decodeQrFromBlob(file);
        if (!text) {
          setError('No QR code was found in that image');
          return;
        }
        await acceptUri(text, 'image');
      } catch {
        setError('That image could not be read');
      } finally {
        setBusy(false);
      }
    },
    [acceptUri],
  );

  const acceptScan = useCallback((text: string) => void acceptUri(text, 'scan'), [acceptUri]);

  // A screenshot on the clipboard is the most common way a QR code exists on a
  // desktop, so paste works anywhere in the modal rather than only in a field.
  useEffect(() => {
    if (mode !== 'image') return;
    const onPaste = (e: ClipboardEvent) => {
      const file = imageFromClipboard(e.clipboardData?.items ?? null);
      if (file) {
        e.preventDefault();
        void acceptImage(file);
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [mode, acceptImage]);

  const submitManual = async () => {
    setError(null);
    try {
      const bytes = decodeBase32(manual.secret);
      const secrets = toOtpSecrets(manual);
      if (isWeakSecret(bytes)) {
        // Common in the wild and still usable — worth a warning, not a refusal.
        toast.warning('That setup key is shorter than recommended, but it will work.');
      }
      await save(secrets, 'manual');
    } catch (err) {
      setError(messageFor(err));
    }
  };

  return (
    <Backdrop onClose={onClose}>
      {/* ph-no-capture: autocapture sends the text content of clicked elements,
          which here would mean issuers, accounts and seeds. */}
      <div className="ph-no-capture" onClick={(e) => e.stopPropagation()}>
        <Modal className={s.modal}>
          <header className={s.header}>
            <h2 className={s.heading}>Add authenticator</h2>
            <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label="Close">
              <X size={18} />
            </Button>
          </header>

          <div className={s.tabs} role="tablist">
            {TABS.map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={mode === tab.id}
                className={s.tab}
                data-active={mode === tab.id || undefined}
                onClick={() => {
                  setMode(tab.id);
                  setError(null);
                }}
              >
                {tab.icon}
                {tab.label}
              </button>
            ))}
          </div>

          <div className={s.body}>
            {mode === 'scan' && <QrScanner onResult={acceptScan} />}

            {mode === 'image' && <ImageDropzone busy={busy} onImage={(file) => void acceptImage(file)} />}

            {mode === 'uri' && (
              <div className={s.form}>
                <Label htmlFor="otp-uri">Setup link</Label>
                <Input
                  id="otp-uri"
                  value={uri}
                  onChange={(e) => setUri(e.target.value)}
                  placeholder="otpauth://totp/..."
                  autoComplete="off"
                  spellCheck={false}
                />
                <Button onClick={() => void acceptUri(uri, 'uri')} disabled={busy || !uri.trim()}>
                  Add credential
                </Button>
              </div>
            )}

            {mode === 'manual' && (
              <ManualEntryForm draft={manual} busy={busy} onChange={setManual} onSubmit={() => void submitManual()} />
            )}

            {error && (
              <p className={s.error} role="alert" data-testid="auth-error">
                {error}
              </p>
            )}
          </div>
        </Modal>
      </div>
    </Backdrop>
  );
}
