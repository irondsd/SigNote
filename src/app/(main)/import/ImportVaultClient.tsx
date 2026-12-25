'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useSession } from 'next-auth/react';
import { useEffect, useState } from 'react';
import { Check, Loader2, RefreshCw } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { ArchiveCard } from './ArchiveCard';
import { ImportProgress } from './ImportProgress';
import { ImportReview } from './ImportReview';
import { useVaultImport } from './useVaultImport';
import s from './page.module.scss';

export function ImportVaultClient() {
  const router = useRouter();
  const { status } = useSession();
  const [showPassword, setShowPassword] = useState(false);
  const {
    phase,
    file,
    setFile,
    password,
    setPassword,
    review,
    comparison,
    decisions,
    setDecisions,
    tagPolicy,
    setTagPolicy,
    progress,
    error,
    canReviewAgain,
    blockedByUnfinished,
    discarding,
    outcome,
    analyze,
    reviewAgain,
    startImport,
    discardUnfinished,
    reset,
  } = useVaultImport();

  useEffect(() => {
    if (status === 'unauthenticated') router.replace('/');
  }, [router, status]);

  if (status !== 'authenticated') return null;

  const active = phase === 'analyzing' || phase === 'importing';
  const merge = review?.mode === 'merge';

  return (
    <main className={s.container}>
      <div className={s.content}>
        <header className={s.header}>
          <div className={s.eyebrow}>Data portability</div>
          <h1>Import a vault</h1>
          <p>
            Restore a password-encrypted <code>.snvault</code> archive into this account, or merge it into the vault
            already here. Decryption and validation happen in this browser; the archive password is never sent to
            SigNote.
          </p>
        </header>

        {phase === 'choose' && canReviewAgain && (
          <div className={s.actions}>
            <Button variant="ghost" onClick={() => void reset()}>
              Choose another file
            </Button>
            <Button onClick={() => void reviewAgain()}>
              <RefreshCw aria-hidden="true" /> Review again
            </Button>
          </div>
        )}

        {phase === 'choose' && !canReviewAgain && (
          <ArchiveCard
            file={file}
            onFileChange={setFile}
            password={password}
            onPasswordChange={setPassword}
            showPassword={showPassword}
            onShowPasswordChange={setShowPassword}
            onInspect={() => void analyze()}
          />
        )}

        {phase === 'analyzing' && (
          <div className={s.progressPanel} aria-live="polite">
            <div className={s.progressTop}>
              <span>Verifying the archive and comparing it with this account…</span>
              <Loader2 className={s.spin} aria-hidden="true" />
            </div>
            <progress />
            <p>Only record ids are sent for the comparison; nothing is uploaded during inspection.</p>
          </div>
        )}

        {phase === 'review' && review && comparison && (
          <ImportReview
            review={review}
            comparison={comparison}
            decisions={decisions}
            onDecisionsChange={setDecisions}
            tagPolicy={tagPolicy}
            onTagPolicyChange={setTagPolicy}
            onReset={() => void reset()}
            onImport={() => void startImport()}
          />
        )}

        {phase === 'importing' && (
          <ImportProgress
            progress={progress}
            onCancel={() => void reset('Import cancelled. Nothing was added to your vault.')}
          />
        )}

        {phase === 'complete' && (
          <div className={s.success} role="status">
            <Check aria-hidden="true" />
            <div>
              <strong>{merge ? 'Vault merged' : 'Vault restored'}</strong>
              <p>
                {outcome &&
                  `${outcome.inserted} added, ${outcome.replaced} replaced, ${outcome.copied} kept as copies. `}
                {review?.installsEncryptionProfile
                  ? 'Open Secrets and unlock with the original vault passphrase from the source account.'
                  : 'Encrypted items open with this vault’s passphrase, as before.'}
              </p>
              <Link href="/secrets">
                <Button size="sm">Open Secrets</Button>
              </Link>
            </div>
          </div>
        )}

        {error && (
          <div className={s.error} role="alert">
            {error}
            {blockedByUnfinished && phase === 'choose' && (
              <Button
                variant="outline"
                size="sm"
                className={s.errorAction}
                onClick={() => void discardUnfinished()}
                disabled={discarding}
              >
                {discarding && <Loader2 className={s.spin} aria-hidden="true" />}
                Discard it and continue
              </Button>
            )}
          </div>
        )}
        {active && <span className="sr-only">Import in progress</span>}
      </div>
    </main>
  );
}
