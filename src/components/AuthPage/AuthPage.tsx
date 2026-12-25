'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useSession } from 'next-auth/react';
import { Archive, Lock, SquarePlus } from 'lucide-react';
import { toast } from 'sonner';

import { AuthEnrollment } from '@/components/AuthEnrollment/AuthEnrollment';
import { AuthLocked } from '@/components/AuthEnrollment/AuthLocked';
import { BiometricSetup } from '@/components/AuthEnrollment/BiometricSetup';
import { AuthClock } from '@/components/AuthClock/AuthClock';
import { AuthGrid } from '@/components/AuthGrid/AuthGrid';
import { EditAuthDialog } from '@/components/AuthDialogs/EditAuthDialog';
import { ExportAuthDialog } from '@/components/AuthDialogs/ExportAuthDialog';
import { NewAuthModal } from '@/components/NewAuthModal/NewAuthModal';
import { ArchivePageHeader } from '@/components/ArchivePageHeader/ArchivePageHeader';
import { EmptyStateArchive } from '@/components/EmptyStateArchive/EmptyStateArchive';
import { PageHeader } from '@/components/PageHeader/PageHeader';
import { PageLoading, PageShell } from '@/components/PageShell/PageShell';
import { UnauthenticatedState } from '@/components/UnauthenticatedState/UnauthenticatedState';
import { EncryptionSetup } from '@/components/EncryptionSetup/EncryptionSetup';
import { Button } from '@/components/ui/button';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { useEncryption } from '@/contexts/EncryptionContext';
import { useOtpVault } from '@/contexts/OtpVaultContext';
import type { AuthRecord } from '@/contexts/otpVault/types';
import { useEncryptionGuard } from '@/hooks/useEncryptionGuard';
import { useBiometricSupport } from '@/hooks/useBiometricSupport';
import { deriveOtpVaultKeyBits } from '@/lib/crypto';
import type { BiometricWrap } from '@/lib/otpBiometric';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { AuthEmptyState } from './AuthEmptyState';
import s from './AuthPage.module.scss';

/** The main list and the archive are the same page with the filter flipped. */
type AuthPageProps = { archived: boolean };

export function AuthPage({ archived }: AuthPageProps) {
  const { data: session, status } = useSession();
  const { phase: encryptionPhase, softLock } = useEncryption();
  const vault = useOtpVault();
  const { execute, passphraseDialog, isMekAvailable } = useEncryptionGuard();
  const isOnline = useOnlineStatus();
  const biometricSupported = useBiometricSupport();

  /** The raw vault key while a passkey is being tied to it. Held only for the
   *  length of `BiometricSetup`, and zeroed when it ends either way. */
  const [biometricKeyBits, setBiometricKeyBits] = useState<Uint8Array | null>(null);
  const biometricKeyBitsRef = useRef<Uint8Array | null>(null);
  biometricKeyBitsRef.current = biometricKeyBits;
  useEffect(
    () => () => {
      biometricKeyBitsRef.current?.fill(0);
    },
    [],
  );

  const [showNew, setShowNew] = useState(false);
  const [editing, setEditing] = useState<AuthRecord | null>(null);
  const [exporting, setExporting] = useState<AuthRecord | null>(null);
  const [deleting, setDeleting] = useState<AuthRecord | null>(null);

  const records = useMemo(() => vault.records.filter((r) => r.archived === archived), [vault.records, archived]);
  const headerPeriod = records[0]?.secrets?.period ?? 30;

  const readOnly = vault.syncState !== 'online';

  // Dialog state can retain decrypted record objects after the visible list is
  // gated during an account/session transition. Close every sensitive action
  // as soon as the identity changes or authenticated sync is lost.
  useEffect(() => {
    setShowNew(false);
    setEditing(null);
    setExporting(null);
    setDeleting(null);
  }, [session?.user?.id, status]);

  // A biometric lock must take the dialogs with it: the export dialog shows a
  // setup seed, and it is exactly what an idle lock exists to hide.
  useEffect(() => {
    if (vault.phase === 'ready') return;
    setShowNew(false);
    setEditing(null);
    setExporting(null);
    setDeleting(null);
  }, [vault.phase]);

  useEffect(() => {
    if (!['signed-out', 'offline', 'error'].includes(vault.syncState)) return;
    setShowNew(false);
    setEditing(null);
    setExporting(null);
    setDeleting(null);
  }, [vault.syncState]);

  const endBiometricSetup = () => {
    biometricKeyBits?.fill(0);
    setBiometricKeyBits(null);
  };

  const completeBiometricSetup = async (wrap: BiometricWrap) => {
    if (!biometricKeyBits) return;
    await vault.enrollWithBiometrics(biometricKeyBits, wrap);
    endBiometricSetup();
    toast.success('Codes on this device now need biometrics to open.');
  };

  /**
   * First half of "Trust with biometrics": the passphrase (only if Secrets are
   * locked) yields the MEK, and from it the raw vault key. The passkey half
   * runs in `BiometricSetup`, behind its own tap — iOS will not start WebAuthn
   * at the end of a PBKDF2 run, however it began.
   */
  const handleEnrollBiometric = () => {
    const restoreSoftLock = !isMekAvailable;
    return execute(async (mek) => {
      try {
        setBiometricKeyBits(await deriveOtpVaultKeyBits(mek));
      } finally {
        if (restoreSoftLock) softLock();
      }
    });
  };

  // Profile's "Require biometrics" switch lands here as /auth?biometric=on, since
  // turning it on needs the MEK and only this section has the passphrase guard.
  const biometricRequested = useRef(false);
  useEffect(() => {
    if (biometricRequested.current || typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('biometric') !== 'on') return;
    if (vault.phase === 'loading') return;
    biometricRequested.current = true;
    params.delete('biometric');
    const query = params.toString();
    window.history.replaceState(null, '', `${window.location.pathname}${query ? `?${query}` : ''}`);
    if (vault.phase === 'ready' && vault.trusted && !vault.biometric) void handleEnrollBiometric();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vault.phase, vault.trusted, vault.biometric]);

  const handleEnroll = (trust: boolean) => {
    // If Auth had to ask for the passphrase, retain only the device share after
    // enrollment. That gives the next Secrets visit the normal soft-lock UX
    // without leaving every Secret rendered in plaintext merely because the
    // user set up Auth. A vault that was already unlocked stays unlocked.
    const restoreSoftLock = !isMekAvailable;

    // Reuses the MEK when Secrets/Seals are already unlocked, and prompts for
    // the passphrase only when they are not.
    return execute(async (mek) => {
      try {
        await vault.enroll(mek, { trust });
      } finally {
        if (restoreSoftLock) softLock();
      }
    });
  };

  const body = () => {
    // `ready` without a snapshot is the moment straight after enrolling: the key
    // is in hand but the first sync is still in flight, and an empty `records`
    // there means "not fetched", not "no credentials".
    if (vault.phase === 'loading' || status === 'loading' || (vault.phase === 'ready' && !vault.hydrated)) {
      return <PageLoading />;
    }

    if (status === 'unauthenticated' || vault.phase === 'signed-out') return <UnauthenticatedState />;

    if (encryptionPhase === 'setup') return <EncryptionSetup />;

    if (vault.phase === 'locked') {
      return <AuthLocked onUnlock={vault.unlock} onReset={vault.forget} />;
    }

    if (biometricKeyBits && session?.user?.id) {
      return (
        <BiometricSetup
          userId={session.user.id}
          keyBits={biometricKeyBits}
          onComplete={completeBiometricSetup}
          onCancel={endBiometricSetup}
        />
      );
    }

    if (vault.phase === 'not-enrolled') {
      return (
        <AuthEnrollment
          onEnroll={handleEnroll}
          onEnrollBiometric={handleEnrollBiometric}
          biometricSupported={biometricSupported}
          online={isOnline && status === 'authenticated'}
        />
      );
    }

    if (records.length === 0) {
      return archived ? <EmptyStateArchive /> : <AuthEmptyState onNew={() => setShowNew(true)} disabled={readOnly} />;
    }

    return <AuthGrid records={records} onEdit={setEditing} onExport={setExporting} onDelete={setDeleting} />;
  };

  const banner = () => {
    if (status !== 'authenticated') return null;
    if (vault.phase !== 'ready') return null;
    if (vault.syncState === 'signed-out') {
      return <p className={s.banner}>Sync is paused — sign in again to add or change credentials.</p>;
    }
    if (vault.syncState === 'offline' || vault.syncState === 'error') {
      return <p className={s.banner}>Offline. Codes keep working; changes need a connection.</p>;
    }
    if (vault.clockSuspect) {
      return (
        <p className={s.bannerWarn}>
          This device&rsquo;s clock is out by more than {Math.round(Math.abs(vault.serverTimeOffsetMs) / 1000)}s. Codes
          may be rejected until it is corrected.
        </p>
      );
    }
    if (!vault.trusted) {
      return (
        <p className={s.banner}>
          This device is not trusted — codes are available for this visit only.{' '}
          <button type="button" className={s.bannerAction} onClick={() => void handleEnroll(true)}>
            Trust this device
          </button>
        </p>
      );
    }
    return null;
  };

  return (
    <PageShell className="ph-no-capture">
      {archived ? (
        <ArchivePageHeader title="Archived Auth" backHref="/auth" backLabel="Auth" BackIcon="auth" />
      ) : (
        <PageHeader
          title="Auth"
          showSearch={false}
          actions={
            status === 'authenticated' && vault.phase === 'ready' && !biometricKeyBits ? (
              <>
                {records.length > 0 && (
                  <AuthClock key={headerPeriod} period={headerPeriod} offsetMs={vault.serverTimeOffsetMs} />
                )}
                {vault.biometric && (
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label="Lock codes"
                    title="Lock codes"
                    onClick={vault.lock}
                    data-testid="auth-lock"
                  >
                    <Lock size={18} />
                  </Button>
                )}
                <Link href="/auth/archive" className="mr-2">
                  <Button variant="ghost" size="icon" aria-label="Archive" title="Archive">
                    <Archive size={18} />
                  </Button>
                </Link>
                <Button
                  variant="default"
                  onClick={() => setShowNew(true)}
                  disabled={readOnly}
                  title={readOnly ? 'Reconnect to add a credential' : undefined}
                  data-testid="auth-new"
                >
                  <SquarePlus size={18} />
                  New auth
                </Button>
              </>
            ) : undefined
          }
        />
      )}

      {banner()}
      {body()}

      {status === 'authenticated' && passphraseDialog}

      {status === 'authenticated' && showNew && <NewAuthModal onClose={() => setShowNew(false)} />}

      {status === 'authenticated' && editing?.secrets && (
        <EditAuthDialog
          secrets={editing.secrets}
          onSave={(next) => vault.updateSecrets(editing.id, next)}
          onClose={() => setEditing(null)}
        />
      )}

      {status === 'authenticated' && exporting?.secrets && (
        <ExportAuthDialog secrets={exporting.secrets} onClose={() => setExporting(null)} />
      )}

      <AlertDialog open={status === 'authenticated' && !!deleting} onOpenChange={(open) => !open && setDeleting(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this credential?</AlertDialogTitle>
            <AlertDialogDescription>
              The setup key for {deleting?.secrets?.issuer || deleting?.secrets?.account || 'this credential'} is
              deleted from every device. It cannot be recovered — you would have to set the credential up again with the
              service.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const target = deleting;
                if (!target) return;
                vault
                  .remove(target.id)
                  .then(() => toast.success('Credential deleted'))
                  .catch(() => toast.error('Could not delete the credential'));
                setDeleting(null);
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </PageShell>
  );
}
