'use client';

import { useMemo } from 'react';
import Link from 'next/link';
import { useSession } from 'next-auth/react';
import { Archive, Lock, SquarePlus } from 'lucide-react';

import { AuthEnrollment } from '@/components/AuthEnrollment/AuthEnrollment';
import { AuthLocked } from '@/components/AuthEnrollment/AuthLocked';
import { BiometricSetup } from '@/components/AuthEnrollment/BiometricSetup';
import { AuthClock } from '@/components/AuthClock/AuthClock';
import { AuthGrid } from '@/components/AuthGrid/AuthGrid';
import { ArchivePageHeader } from '@/components/ArchivePageHeader/ArchivePageHeader';
import { EmptyStateArchive } from '@/components/EmptyStateArchive/EmptyStateArchive';
import { PageHeader } from '@/components/PageHeader/PageHeader';
import { PageLoading, PageShell } from '@/components/PageShell/PageShell';
import { UnauthenticatedState } from '@/components/UnauthenticatedState/UnauthenticatedState';
import { EncryptionSetup } from '@/components/EncryptionSetup/EncryptionSetup';
import { Button } from '@/components/ui/button';
import { useEncryption } from '@/contexts/EncryptionContext';
import { useOtpVault } from '@/contexts/OtpVaultContext';
import { useBiometricSupport } from '@/hooks/useBiometricSupport';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { AuthBanner } from './AuthBanner';
import { AuthDialogs } from './AuthDialogs';
import { AuthEmptyState } from './AuthEmptyState';
import { useAuthDialog } from './useAuthDialog';
import { useAuthEnrollment } from './useAuthEnrollment';

/** The main list and the archive are the same page with the filter flipped. */
type AuthPageProps = { archived: boolean };

export function AuthPage({ archived }: AuthPageProps) {
  const { data: session, status } = useSession();
  const { phase: encryptionPhase } = useEncryption();
  const vault = useOtpVault();
  const isOnline = useOnlineStatus();
  const biometricSupported = useBiometricSupport();

  const enrollment = useAuthEnrollment();
  const { dialog, openDialog, closeDialog } = useAuthDialog({
    identity: `${status}:${session?.user?.id ?? ''}`,
    phase: vault.phase,
    syncState: vault.syncState,
  });

  const records = useMemo(() => vault.records.filter((r) => r.archived === archived), [vault.records, archived]);
  const headerPeriod = records[0]?.secrets?.period ?? 30;

  const readOnly = vault.syncState === 'signed-out';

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

    if (enrollment.biometricKeyBits && session?.user?.id) {
      return (
        <BiometricSetup
          userId={session.user.id}
          keyBits={enrollment.biometricKeyBits}
          onComplete={enrollment.completeBiometrics}
          onCancel={enrollment.cancelBiometrics}
        />
      );
    }

    if (vault.phase === 'not-enrolled') {
      return (
        <AuthEnrollment
          onEnroll={enrollment.enroll}
          onEnrollBiometric={enrollment.startBiometrics}
          biometricSupported={biometricSupported}
          online={isOnline && status === 'authenticated'}
        />
      );
    }

    if (records.length === 0) {
      return archived ? (
        <EmptyStateArchive />
      ) : (
        <AuthEmptyState onNew={() => openDialog({ kind: 'new' })} disabled={readOnly} />
      );
    }

    return (
      <AuthGrid
        records={records}
        onEdit={(record) => openDialog({ kind: 'edit', record })}
        onExport={(record) => openDialog({ kind: 'export', record })}
        onDelete={(record) => openDialog({ kind: 'delete', record })}
      />
    );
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
            status === 'authenticated' && vault.phase === 'ready' && !enrollment.biometricKeyBits ? (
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
                  onClick={() => openDialog({ kind: 'new' })}
                  disabled={readOnly}
                  title={readOnly ? 'Sign in again to add a credential' : undefined}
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

      <AuthBanner authenticated={status === 'authenticated'} onTrust={() => void enrollment.enroll(true)} />
      {body()}

      {status === 'authenticated' && enrollment.passphraseDialog}

      {status === 'authenticated' && <AuthDialogs dialog={dialog} onClose={closeDialog} />}
    </PageShell>
  );
}
