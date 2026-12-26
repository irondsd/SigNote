'use client';

import { useMemo, useState } from 'react';
import { Check, Copy, CopyPlus, History, Info, RotateCcw, Trash2, X } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '@/utils/cn';
import { Button } from '@/components/ui/button';
import { Backdrop } from '@/components/Backdrop/Backdrop';
import { Modal } from '@/components/Modal/Modal';
import { getRelativeTime } from '@/utils/getRelativeTime';
import { sanitizeNoteHtml } from '@/lib/sanitizeNoteHtml';
import posthog from '@/lib/analytics';
import { isUnsentVersion } from '@/lib/sync/pendingHistory';
import type { Tier, TierNotes } from '@/lib/tiers';
import type { ReadableVersion } from '@/hooks/useDecryptedVersions';
import { useDeleteVersion, type PlainVersion } from '@/hooks/useVersions';
import { MAX_VERSIONS } from '@/config/constants';
import editorStyles from '@/components/TiptapEditor/TiptapEditor.module.scss';
import s from './VersionHistoryModal.module.scss';

/** Stands in for a version id on the note itself, which heads the list. */
const CURRENT_VERSION_ID = 'current';

type VersionHistoryModalProps = {
  tier: Tier;
  note: TierNotes[Tier];
  color: string | null;
  pattern: string | null;
  /** The note as it is now. Bodies are plaintext HTML: tier modals decrypt first. */
  head: Omit<PlainVersion, '_id'>;
  /** Past versions, newest first. undefined = still loading. */
  versions: ReadableVersion[] | undefined;
  /** There is no history to wait for: this device does not have it, and cannot get it now. */
  isUnavailable: boolean;
  /** Back to the regular note modal. */
  onClose: () => void;
  /** Makes a version the note's text again, and returns how to undo that. Re-encrypts where needed. */
  onRestore: (v: { title: string; content: string }) => Promise<() => Promise<void>>;
  /** Tier-specific "save as new note" (re-encrypts where needed). */
  onDuplicate: (v: { title: string; content: string }) => void;
};

function formatAbsolute(date: string): string {
  return new Date(date).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

function htmlToPlainText(html: string): string {
  const el = document.createElement('div');
  el.innerHTML = sanitizeNoteHtml(html);
  return el.textContent?.trim() ?? '';
}

function VersionBody({ html }: { html: string }) {
  const safeHtml = useMemo(() => sanitizeNoteHtml(html), [html]);
  return (
    <div className={editorStyles.editor}>
      <div className="ProseMirror" dangerouslySetInnerHTML={{ __html: safeHtml }} />
    </div>
  );
}

export function VersionHistoryModal({
  tier,
  note,
  color,
  pattern,
  head,
  versions,
  isUnavailable,
  onClose,
  onRestore,
  onDuplicate,
}: VersionHistoryModalProps) {
  const deleteVersion = useDeleteVersion(tier);

  const [selectedId, setSelectedId] = useState(CURRENT_VERSION_ID);
  const [restoring, setRestoring] = useState(false);
  const [previewId, setPreviewId] = useState<string | null>(null);
  // Hover previews only make sense with a real pointer; on touch, tap selects.
  const [canHover] = useState(() => typeof window !== 'undefined' && window.matchMedia('(hover: hover)').matches);

  const current: ReadableVersion = { ...head, _id: CURRENT_VERSION_ID };
  const entries = [current, ...(versions ?? [])];
  const shown = entries.find((v) => v._id === (previewId ?? selectedId)) ?? current;
  const shownIsCurrent = shown._id === CURRENT_VERSION_ID;

  const handleRestore = async (v: PlainVersion) => {
    setRestoring(true);
    try {
      const undo = await onRestore(v);
      setSelectedId(CURRENT_VERSION_ID);
      setPreviewId(null);
      posthog.capture('version_restored', { tier });
      toast.success(`Restored version from ${getRelativeTime(v.createdAt)}`, {
        description: 'Your previous note was saved to history.',
        duration: 7000,
        action: {
          label: 'Undo',
          onClick: () =>
            void undo().then(
              () => toast.success('Restore undone'),
              () => toast.error('Failed to undo restore'),
            ),
        },
      });
    } catch {
      toast.error('Failed to restore version');
    } finally {
      setRestoring(false);
    }
  };

  const handleDelete = (v: PlainVersion) => {
    if (selectedId === v._id) setSelectedId(CURRENT_VERSION_ID);
    setPreviewId(null);
    deleteVersion.mutate({ note, versionId: v._id }, { onError: () => toast.error('Failed to delete version') });
  };

  const handleCopy = async (v: PlainVersion) => {
    await navigator.clipboard.writeText(htmlToPlainText(v.content));
    toast.success('Copied to clipboard');
  };

  const handleDuplicate = (v: PlainVersion) => {
    onDuplicate({ title: v.title, content: v.content });
    toast.success('Saved as new note');
  };

  return (
    // No entrance animations: the surface morphs from the note modal in place.
    <Backdrop onClose={onClose} animate={false}>
      <Modal className={s.modal} animate={false} data-color={color || undefined}>
        <div className={s.noteColumn}>
          <div className={s.header}>
            <h2 data-testid="version-title" className={s.title}>
              {shown.title || 'Untitled'}
            </h2>
            <Button variant="ghost" size="icon-sm" onClick={onClose} title="Close history" aria-label="Close history">
              <X size={18} />
            </Button>
          </div>

          <div className={s.bodyWrap} data-pattern={pattern || undefined}>
            <div data-testid="version-content" className={cn(s.body, !shownIsCurrent && s.past)}>
              <VersionBody html={shown.content} />
            </div>
          </div>

          <div className={s.actionBar}>
            <div className={s.actionIcons}>
              <Button
                data-testid="version-copy-btn"
                variant="ghost"
                size="icon-sm"
                onClick={() => handleCopy(shown)}
                disabled={shown.unreadable}
                title="Copy content"
                aria-label="Copy version content"
              >
                <Copy size={15} />
              </Button>
              <Button
                data-testid="version-duplicate-btn"
                variant="ghost"
                size="icon-sm"
                onClick={() => handleDuplicate(shown)}
                disabled={shown.unreadable}
                title="Save as new note"
                aria-label="Save version as new note"
              >
                <CopyPlus size={15} />
              </Button>
              {!shownIsCurrent && !isUnsentVersion(shown) && (
                <Button
                  data-testid="version-delete-btn"
                  variant="destructive"
                  size="icon-sm"
                  onClick={() => handleDelete(shown)}
                  title="Delete this version"
                  aria-label="Delete this version"
                >
                  <Trash2 size={15} />
                </Button>
              )}
            </div>
            {shownIsCurrent ? (
              <div className={s.latestNote}>
                <Check size={13} />
                You&rsquo;re on the latest version
              </div>
            ) : (
              <Button
                data-testid="version-restore-btn"
                size="sm"
                onClick={() => void handleRestore(shown)}
                disabled={restoring || shown.unreadable}
              >
                <RotateCcw size={14} />
                {restoring ? 'Restoring…' : 'Restore'}
              </Button>
            )}
          </div>
        </div>

        <aside className={s.sidebar} data-testid="version-sidebar">
          <div className={s.sidebarHeader}>
            <div className={s.sidebarTitle}>
              <History size={15} />
              Version history
              <span data-testid="version-count" className={s.countBadge}>
                {entries.length}
              </span>
            </div>
            <Button
              data-testid="version-history-close"
              variant="ghost"
              size="icon-sm"
              onClick={onClose}
              title="Close history"
              aria-label="Close history"
            >
              <X size={15} />
            </Button>
          </div>

          <div className={s.list} onMouseLeave={canHover ? () => setPreviewId(null) : undefined}>
            {isUnavailable ? (
              <p className={s.unavailable} data-testid="version-unavailable">
                This note&rsquo;s history is not on this device yet. Open it here once while you&rsquo;re online.
              </p>
            ) : versions === undefined ? (
              <>
                <div className={s.skeletonRow} />
                <div className={s.skeletonRow} />
                <div className={s.skeletonRow} />
              </>
            ) : (
              entries.map((v, i) => {
                const isCurrent = v._id === CURRENT_VERSION_ID;
                const isActive = v._id === (previewId ?? selectedId);
                // Oldest visible entry counts as version 1; numbering shifts as
                // the capped history drops old rows, which is fine for orientation.
                const number = entries.length - i;
                const isOrigin = i === entries.length - 1 && (versions?.length ?? 0) < MAX_VERSIONS;
                return (
                  <div
                    key={v._id}
                    data-testid="version-row"
                    role="button"
                    tabIndex={0}
                    className={cn(s.row, isActive && s.active)}
                    onClick={() => setSelectedId(v._id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') setSelectedId(v._id);
                    }}
                    onMouseEnter={canHover ? () => setPreviewId(v._id) : undefined}
                  >
                    <span className={s.rail}>
                      <span className={cn(s.dot, (isActive || isCurrent) && s.dotActive)} />
                    </span>
                    <span className={s.rowBody}>
                      <span className={s.rowTop}>
                        <span className={s.rel}>{getRelativeTime(v.createdAt)}</span>
                        {isCurrent && <span className={s.currentPill}>Current</span>}
                      </span>
                      <span className={s.abs}>{formatAbsolute(v.createdAt)}</span>
                      <span className={s.meta}>
                        {isOrigin && !isCurrent ? `Version ${number} · Created` : `Version ${number}`}
                      </span>
                    </span>
                  </div>
                );
              })
            )}
          </div>

          <div className={s.hint}>
            <Info size={12} />
            The last {MAX_VERSIONS} edits are kept. Restoring is non-destructive.
          </div>
        </aside>
      </Modal>
    </Backdrop>
  );
}
