import type { WizardState } from '@/lib/rotation/wizard';
import s from '../page.module.scss';

const formatBytes = (bytes: number) => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

export function RotationProgressBar({ state }: { state: WizardState }) {
  const progress = state.progress;
  const total = progress?.total ?? state.operation?.itemCount ?? 0;
  const processed = progress?.processed ?? 0;
  const percent = total > 0 ? Math.round((processed / total) * 100) : 0;

  return (
    <div
      className={s.section}
      data-testid="rotation-progress"
      data-processed={processed}
      data-total={total}
      // Item count alone sits still through a large file transfer, so the byte
      // counter is exposed too: together they are what a watcher reads to tell
      // slow from stuck.
      data-bytes-processed={progress?.bytesProcessed ?? 0}
    >
      <div className={s.progressTrack}>
        <div className={s.progressBar} style={{ width: `${percent}%` }} />
      </div>
      <div className={s.progressMeta}>
        {/* Counted only when the server has durably accepted an item, which is
            why this can sit still while a large file transfers. */}
        <span aria-live="polite">
          {processed} of {total} items
        </span>
        {(progress?.bytesTotal ?? 0) > 0 && (
          <span>
            {formatBytes(progress?.bytesProcessed ?? 0)} / {formatBytes(progress?.bytesTotal ?? 0)}
          </span>
        )}
      </div>
    </div>
  );
}
