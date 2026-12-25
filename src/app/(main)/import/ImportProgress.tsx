import { X } from 'lucide-react';

import { Button } from '@/components/ui/button';
import type { VaultImportProgress } from '@/lib/vaultBackup/importTypes';
import s from './page.module.scss';

const STAGE_LABEL: Record<VaultImportProgress['stage'], string> = {
  records: 'Staging validated records…',
  attachments: 'Verifying attachments…',
  committing: 'Activating the verified import…',
};

export function ImportProgress({ progress, onCancel }: { progress: VaultImportProgress | null; onCancel: () => void }) {
  return (
    <div className={s.progressPanel} aria-live="polite">
      <div className={s.progressTop}>
        <span>{STAGE_LABEL[progress?.stage ?? 'records']}</span>
        {progress && progress.stage !== 'committing' && (
          <strong>{Math.round((progress.itemsProcessed / Math.max(progress.itemCount, 1)) * 100)}%</strong>
        )}
      </div>
      <progress
        value={progress?.stage === 'committing' ? undefined : (progress?.itemsProcessed ?? undefined)}
        max={progress?.itemCount ?? 1}
      />
      {/* Once the commit is sent it may already have won: a cancel
          then could not honestly say nothing was added. */}
      {progress?.stage !== 'committing' && (
        <Button variant="outline" size="sm" onClick={onCancel}>
          <X aria-hidden="true" /> Cancel import
        </Button>
      )}
    </div>
  );
}
