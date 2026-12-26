'use client';

import { useRouter } from 'next/navigation';
import { useSession } from 'next-auth/react';
import { useEffect, useState } from 'react';
import { Check, Download, X } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { useUnsent } from '@/contexts/UnsentContext';
import { formatBytes } from '@/utils/formatBytes';
import { ArchivePasswordCard, isUsable, NO_PASSWORD } from './ArchivePasswordCard';
import { CATEGORIES } from './categories';
import { CategoryCard } from './CategoryCard';
import { findObstacle, Notice, ObstacleNotice } from './ObstacleNotice';
import { useExportSelection } from './useExportSelection';
import { useVaultExport } from './useVaultExport';
import s from './page.module.scss';

export function ExportVaultClient() {
  const router = useRouter();
  const { status } = useSession();
  const { active, progress, error, success, start, cancel } = useVaultExport();
  const exportSelection = useExportSelection({ paused: active });
  const { summary, selection, estimatedBytes, refresh } = exportSelection;
  const [archivePassword, setArchivePassword] = useState(NO_PASSWORD);

  useEffect(() => {
    if (status === 'unauthenticated') router.replace('/');
    if (status === 'authenticated') void refresh();
  }, [refresh, router, status]);

  const { unsent } = useUnsent();
  const obstacle = summary && findObstacle(summary, selection);
  const anySelected = CATEGORIES.some(({ key }) => selection[key]);
  const canStart = !!summary && anySelected && !obstacle && isUsable(archivePassword) && !active;

  const createExport = async () => {
    if (!canStart) return;
    const saved = await start({ selection, password: archivePassword.password, summary, estimatedBytes });
    if (saved) setArchivePassword(NO_PASSWORD);
  };

  if (status !== 'authenticated') return null;

  return (
    <main className={s.container}>
      <div className={s.content}>
        <header className={s.header}>
          <div className={s.eyebrow}>Data portability</div>
          <h1>Export your vault</h1>
          <p>
            Create a portable, password-encrypted copy that can be restored on another SigNote deployment. Your archive
            password is processed only in this browser.
          </p>
        </header>

        <CategoryCard {...exportSelection} disabled={active} />

        {obstacle && <ObstacleNotice obstacle={obstacle} />}
        {unsent > 0 && (
          <Notice>
            {unsent === 1 ? 'One change has' : `${unsent} changes have`} not reached your account yet. The export will
            be without {unsent === 1 ? 'it' : 'them'} unless {unsent === 1 ? 'it is' : 'they are'} sent first.
          </Notice>
        )}

        <ArchivePasswordCard value={archivePassword} onChange={setArchivePassword} disabled={active} />

        {active && !progress && (
          <div className={s.progressPanel} aria-live="polite">
            <div className={s.progressTop}>
              <span>Preparing a consistent snapshot…</span>
            </div>
            <progress />
          </div>
        )}
        {active && progress && (
          <div className={s.progressPanel} aria-live="polite">
            <div className={s.progressTop}>
              <span>Exporting {progress.category === 'authenticators' ? 'Authenticator' : progress.category}…</span>
              <strong>{Math.round((progress.sourceBytes / Math.max(progress.sourceTotalBytes, 1)) * 100)}%</strong>
            </div>
            <progress value={progress.sourceBytes} max={Math.max(progress.sourceTotalBytes, 1)} />
            <span>{formatBytes(progress.sourceBytes)} read and encrypted</span>
          </div>
        )}

        {error && (
          <div className={s.inlineError} role="alert">
            {error}
          </div>
        )}
        {success && (
          <div className={s.success} role="status">
            <Check aria-hidden="true" />
            <div>
              <strong>Encrypted vault downloaded</strong>
              <p>
                {formatBytes(success.bytes)} · {success.seconds.toFixed(1)} seconds ·{' '}
                {CATEGORIES.filter(({ key }) => success.selection[key])
                  .map(({ key, label }) => `${success.counts[key].count} ${label}`)
                  .join(', ')}
              </p>
              <p>Keep the archive password somewhere separate from the file. It cannot be recovered.</p>
            </div>
          </div>
        )}

        <div className={s.actions}>
          <Button variant="ghost" onClick={() => router.push('/profile')} disabled={active}>
            Back to profile
          </Button>
          {active ? (
            <Button variant="destructive" onClick={() => void cancel()}>
              <X aria-hidden="true" /> Cancel export
            </Button>
          ) : (
            <Button onClick={() => void createExport()} disabled={!canStart} data-testid="start-vault-export">
              <Download aria-hidden="true" /> Create encrypted export
            </Button>
          )}
        </div>
      </div>
    </main>
  );
}
