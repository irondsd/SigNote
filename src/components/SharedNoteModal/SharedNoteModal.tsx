'use client';

import type { ReactNode } from 'react';
import { Pencil, X, Archive, ArchiveRestore, Trash2, Check, Palette, Tag as TagIcon } from 'lucide-react';
import { cn } from '@/utils/cn';
import { Button } from '@/components/ui/button';
import { NoteStylePicker } from '@/components/NoteStylePicker/NoteStylePicker';
import { TagStrip } from '@/components/TagStrip/TagStrip';
import { useTagStripPref } from '@/hooks/useTagStripPref';
import type { NoteModalMeta } from '@/hooks/useNoteModalMeta';
import { isTempId } from '@/lib/tempId';
import { Backdrop } from '@/components/Backdrop/Backdrop';
import { Modal } from '@/components/Modal/Modal';
import { RelativeDate } from '@/components/RelativeDate/RelativeDate';
import { FormattingToolbar, FormatToggleButton } from '@/components/TiptapEditor/FormattingToolbar';
import { NoteActionsMenu } from '@/components/NoteActionsMenu/NoteActionsMenu';
import { PinFlag } from '@/components/NoteActionsMenu/PinFlag';
import { SelfDestructBanner } from '@/components/NoteActionsMenu/SelfDestructBanner';
import { SnoozeBanner } from '@/components/NoteActionsMenu/SnoozeBanner';
import s from './SharedNoteModal.module.scss';

type SharedNoteModalProps = {
  /** View state and metadata handlers, from `useNoteModalMeta`. */
  meta: NoteModalMeta;
  createdAt: string;
  isDirty: boolean;
  saving: boolean;
  onSave: () => void;
  onCancel: () => void;
  onClose: () => void;
  onDelete: () => void;
  onOpenHistory: () => void;
  /** Moving the note up a security tier. Seals are already at the top. */
  promotion?: { label: string; onSelect: () => void; disabled?: boolean };
  /** False while a Seal is still encrypted: it can't be edited or formatted yet. */
  bodyReadable?: boolean;
  /** Extra footer controls shown while reading. */
  footerLeft?: ReactNode;
  /** Where the card was, so the modal can grow out of it. */
  cardRect?: DOMRect;
  /** The note's body. */
  children: ReactNode;
};

/** The chrome around an open note, the same for all three tiers. */
export function SharedNoteModal({
  meta,
  createdAt,
  isDirty,
  saving,
  onSave,
  onCancel,
  onClose,
  onDelete,
  onOpenHistory,
  promotion,
  bodyReadable = true,
  footerLeft,
  cardRect,
  children,
}: SharedNoteModalProps) {
  const {
    noteId,
    editing,
    title,
    color,
    pattern,
    tags,
    isArchived,
    pinned,
    expiresAt,
    burnAfterReading,
    snoozedUntil,
    stylePickerOpen,
    showFormatBar,
  } = meta;
  // Coming back from version history is the same surface switching modes, so
  // it must not replay the entrance.
  const animateIn = !meta.historyWasOpen;
  // A burn set in this session only takes effect on the next read.
  const burnArmed = meta.wasInitiallyBurning && burnAfterReading;

  // The "Tags" strip toggles like the formatting toolbar; its open/closed state
  // is remembered across modals, defaulting to open when the note already has
  // tags (only until the user toggles it once).
  const { open: tagStripOpen, toggle: toggleTagStrip } = useTagStripPref(tags.length > 0);

  return (
    <Backdrop onClose={onClose} disableClose={editing} animate={animateIn}>
      <Modal
        cardRect={animateIn ? cardRect : undefined}
        animate={animateIn}
        className={s.modal}
        data-color={color || undefined}
      >
        <div className={s.header}>
          {editing ? (
            <input
              data-testid="note-title-input"
              className={s.titleInput}
              value={title}
              onChange={(e) => meta.setTitle(e.target.value)}
              placeholder="Title"
              autoFocus
            />
          ) : (
            <h2 data-testid="note-title" className={s.title}>
              {title || 'Untitled'}
            </h2>
          )}
          {pinned && <PinFlag onUnpin={() => meta.handleTogglePinned(false)} />}
          <div className={s.headerActions}>
            <Button variant="ghost" size="icon-sm" onClick={onClose} title="Close" aria-label="Close">
              <X size={18} />
            </Button>
          </div>
        </div>

        <div className={s.bodyWrap} data-pattern={pattern || undefined}>
          <SnoozeBanner snoozedUntil={snoozedUntil} returnedFromSnooze={meta.returnedFromSnooze} />
          {(expiresAt || burnArmed) && <SelfDestructBanner expiresAt={expiresAt} burnAfterReading={burnArmed} />}
          <div className={s.body} data-testid="note-modal-body">
            {children}
          </div>
          {!editing && (
            <RelativeDate
              data-testid="note-date"
              updatedAt={meta.updatedAt}
              createdAt={createdAt}
              className={s.dateOverlay}
            />
          )}
        </div>

        {bodyReadable && <FormattingToolbar editor={meta.editor} isOpen={showFormatBar} />}

        <NoteStylePicker
          isOpen={stylePickerOpen}
          color={color}
          pattern={pattern}
          onColorChange={meta.handleColorChange}
          onPatternChange={meta.handlePatternChange}
        />

        {tagStripOpen && <TagStrip value={tags} onChange={meta.handleTagsChange} isDirty={isDirty} />}

        <div className={s.footer}>
          <div className={s.footerLeft}>
            {!editing
              ? footerLeft
              : bodyReadable && (
                  <FormatToggleButton isActive={showFormatBar} onToggle={() => meta.setShowFormatBar((v) => !v)} />
                )}
          </div>
          <div className={s.actions}>
            {!editing ? (
              <>
                {bodyReadable && (
                  <Button
                    data-testid="edit-btn"
                    variant="ghost"
                    size="icon-sm"
                    onClick={() => meta.setEditing(true)}
                    title="Edit"
                    aria-label="Edit"
                  >
                    <Pencil size={16} />
                  </Button>
                )}
                <Button
                  data-testid="tag-toggle-btn"
                  variant="ghost"
                  size="icon-sm"
                  onClick={toggleTagStrip}
                  title="Tags"
                  aria-label="Tags"
                  className={cn(tagStripOpen && s.activePickerBtn)}
                >
                  <TagIcon size={16} />
                </Button>
                <Button
                  data-testid="style-picker-btn"
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => meta.setStylePickerOpen(!stylePickerOpen)}
                  title="Note style"
                  aria-label="Note style"
                  className={cn(stylePickerOpen && s.activePickerBtn)}
                >
                  <Palette size={16} />
                </Button>
                <Button
                  data-testid="archive-btn"
                  variant="ghost"
                  size="icon-sm"
                  onClick={meta.handleArchiveToggle}
                  title={isArchived ? 'Unarchive' : 'Archive'}
                  aria-label={isArchived ? 'Unarchive note' : 'Archive note'}
                >
                  {isArchived ? <ArchiveRestore size={15} /> : <Archive size={15} />}
                </Button>
                <NoteActionsMenu
                  pinned={pinned}
                  onTogglePinned={meta.handleTogglePinned}
                  expiresAt={expiresAt}
                  burnAfterReading={burnAfterReading}
                  onSetExpiry={meta.handleSetExpiry}
                  snoozedUntil={snoozedUntil}
                  onSnooze={isTempId(noteId) ? undefined : meta.handleSnooze}
                  onVersionHistory={onOpenHistory}
                  onOpenChange={(open) => open && meta.setMenuOpened(true)}
                  promotion={
                    promotion && {
                      ...promotion,
                      disabled: promotion.disabled || Boolean(burnAfterReading && expiresAt),
                    }
                  }
                />
                <Button
                  data-testid="delete-btn"
                  variant="destructive"
                  size="icon-sm"
                  onClick={onDelete}
                  title="Delete"
                  aria-label="Delete note"
                >
                  <Trash2 size={15} />
                </Button>
              </>
            ) : (
              <>
                <Button variant="ghost" size="sm" onClick={onCancel}>
                  <X size={14} />
                  Cancel
                </Button>
                <Button data-testid="save-btn" size="sm" onClick={onSave} disabled={saving || meta.isUploading}>
                  <Check size={15} />
                  {saving ? 'Saving…' : 'Save'}
                </Button>
              </>
            )}
          </div>
        </div>
      </Modal>
    </Backdrop>
  );
}
