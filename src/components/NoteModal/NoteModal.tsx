'use client';

import type { CachedNote } from '@/lib/tiers';
import { useState } from 'react';
import dynamic from 'next/dynamic';
import { toast } from 'sonner';
import { useCreateNote, useDeleteNote, useUndeleteNote, useUpdateNote } from '@/hooks/useNoteMutations';
import { useVersions, type PlainVersion } from '@/hooks/useVersions';
import { CURRENT_VERSION_ID, type DisplayVersion } from '@/components/VersionHistoryModal/VersionHistoryModal';
import { useNoteModalMeta } from '@/hooks/useNoteModalMeta';
import { TiptapEditor } from '@/components/TiptapEditor/TiptapEditor';
import { FormattingToolbar, FormatToggleButton } from '@/components/TiptapEditor/FormattingToolbar';
import { SharedNoteModal } from '@/components/SharedNoteModal/SharedNoteModal';
import { NoteActionsMenu } from '@/components/NoteActionsMenu/NoteActionsMenu';
import { ConfirmDiscardDialog } from '@/components/ConfirmDiscardDialog/ConfirmDiscardDialog';
import { useUnsavedChanges } from '@/hooks/useUnsavedChanges';
import { getNoteSaveError } from '@/lib/noteSaveValidation';
import { deleteNoteWithUndo } from '@/lib/deleteNoteWithUndo';
import { useDraftRecovery } from '@/hooks/useDraftRecovery';
import { usePromoteNoteToSecret } from '@/hooks/usePromotions';

const VersionHistoryModal = dynamic(
  () => import('@/components/VersionHistoryModal/VersionHistoryModal').then((m) => m.VersionHistoryModal),
  { ssr: false },
);

const NotePromotionDialog = dynamic(
  () => import('@/components/PromotionDialog/PromotionDialog').then((module) => module.NotePromotionDialog),
  { ssr: false },
);

type NoteModalProps = {
  note: CachedNote;
  onClose: () => void;
  cardRect?: DOMRect;
};

export function NoteModal({ note, onClose, cardRect }: NoteModalProps) {
  const [content, setContent] = useState(note.content ?? '');
  const [savedContent, setSavedContent] = useState(note.content ?? '');
  const [promotionOpen, setPromotionOpen] = useState(false);

  const deleteNote = useDeleteNote();
  const undeleteNote = useUndeleteNote();
  const updateNote = useUpdateNote();
  const createNote = useCreateNote();
  const promoteNote = usePromoteNoteToSecret();

  const {
    noteId,
    editing,
    setEditing,
    title,
    setTitle,
    savedTitle,
    setSavedTitle,
    isArchived,
    color,
    pattern,
    stylePickerOpen,
    setStylePickerOpen,
    updatedAt,
    setUpdatedAt,
    showFormatBar,
    setShowFormatBar,
    editor,
    setEditor,
    isUploading,
    setIsUploading,
    pinned,
    expiresAt,
    burnAfterReading,
    tags,
    historyOpen,
    setHistoryOpen,
    historyWasOpen,
    setHistoryWasOpen,
    menuOpened,
    setMenuOpened,
    handleArchiveToggle,
    handleColorChange,
    handlePatternChange,
    handleTagsChange,
    handleTogglePinned,
    handleSetExpiry,
    wasInitiallyBurning,
    snoozedUntil,
    returnedFromSnooze,
    handleSnooze,
  } = useNoteModalMeta(note, (patch, onError) => {
    void updateNote.mutateAsync(patch).catch(() => onError?.());
  });

  const openHistory = () => {
    setHistoryOpen(true);
    setHistoryWasOpen(true);
  };

  const isDirty = editing && (title !== savedTitle || content !== savedContent);
  const { showConfirm, confirmClose, onConfirmDiscard, onCancelClose } = useUnsavedChanges(isDirty);

  const recovery = useDraftRecovery('note', { title, content, sourceId: noteId, color, pattern, tags }, isDirty);
  const handleClose = () => confirmClose(onClose);

  const versionsQuery = useVersions<PlainVersion>('notes', noteId, {
    enabled: (menuOpened || historyOpen) && !promotionOpen,
  });
  const versions: DisplayVersion[] | undefined = versionsQuery.data;

  const handleRestored = (v: DisplayVersion) => {
    setTitle(v.title);
    setSavedTitle(v.title);
    setContent(v.content);
    setSavedContent(v.content);
    setUpdatedAt(new Date().toISOString());
  };

  const handleDelete = () => {
    deleteNoteWithUndo(
      'Note',
      () => deleteNote.mutate(noteId),
      onClose,
      () => undeleteNote.mutate({ id: noteId, note: note as unknown as CachedNote }),
    );
  };

  const handleCancel = () => {
    setTitle(savedTitle);
    setContent(savedContent);
    setEditing(false);
    recovery.discard();
  };

  const handleSave = () => {
    const error = getNoteSaveError(title, content);
    if (error) {
      toast.error(error);
      return;
    }
    recovery.save(
      () =>
        noteId.startsWith('temp-')
          ? createNote.mutateAsync({ title, content, color, pattern, tags })
          : updateNote.mutateAsync({ id: noteId, title, content }),
      () => setEditing(true),
      () => {
        setSavedTitle(title);
        setSavedContent(content);
      },
    );
    setUpdatedAt(new Date().toISOString());
    setEditing(false);
    setShowFormatBar(false);
  };

  if (historyOpen) {
    return (
      <VersionHistoryModal
        tier="notes"
        noteId={noteId}
        color={color}
        pattern={pattern}
        current={{ _id: CURRENT_VERSION_ID, title, content, createdAt: updatedAt }}
        versions={versions}
        onClose={() => setHistoryOpen(false)}
        onRestored={handleRestored}
        onDuplicate={(v) => createNote.mutate({ title: v.title, content: v.content, color, pattern })}
      />
    );
  }

  return (
    <>
      <SharedNoteModal
        cardRect={historyWasOpen ? undefined : cardRect}
        animateIn={!historyWasOpen}
        title={title}
        editing={editing}
        onTitleChange={setTitle}
        color={color}
        pattern={pattern}
        onColorChange={handleColorChange}
        onPatternChange={handlePatternChange}
        tags={tags}
        onTagsChange={handleTagsChange}
        isDirty={isDirty}
        stylePickerOpen={stylePickerOpen}
        onStylePickerOpenChange={setStylePickerOpen}
        onEditToggle={() => setEditing(!editing)}
        onClose={handleClose}
        disableClose={editing}
        updatedAt={updatedAt}
        createdAt={note.createdAt}
        onSave={handleSave}
        onCancel={handleCancel}
        saving={updateNote.isPending || createNote.isPending}
        isArchived={isArchived}
        onArchive={handleArchiveToggle}
        onDelete={handleDelete}
        disableSave={isUploading}
        toolbar={<FormattingToolbar editor={editor} isOpen={showFormatBar} showFileUpload />}
        formatToggle={<FormatToggleButton isActive={showFormatBar} onToggle={() => setShowFormatBar((v) => !v)} />}
        pinned={pinned}
        onUnpin={() => handleTogglePinned(false)}
        expiresAt={expiresAt}
        burnAfterReading={wasInitiallyBurning && burnAfterReading}
        snoozedUntil={snoozedUntil}
        returnedFromSnooze={returnedFromSnooze}
        moreActions={
          <NoteActionsMenu
            pinned={pinned}
            onTogglePinned={handleTogglePinned}
            expiresAt={expiresAt}
            burnAfterReading={burnAfterReading}
            onSetExpiry={handleSetExpiry}
            snoozedUntil={snoozedUntil}
            onSnooze={noteId.startsWith('temp-') ? undefined : handleSnooze}
            onVersionHistory={openHistory}
            onOpenChange={(open) => open && setMenuOpened(true)}
            promotion={{
              label: 'Promote to Secrets',
              disabled: noteId.startsWith('temp-') || Boolean(burnAfterReading && expiresAt),
              onSelect: () => setPromotionOpen(true),
            }}
          />
        }
      >
        <TiptapEditor
          key={editing ? 'editing' : 'viewing'}
          content={content}
          onChange={(html) => {
            setContent(html);
            if (!editing) {
              recovery.save(
                () => updateNote.mutateAsync({ id: noteId, content: html }),
                () => setEditing(true),
                () => setSavedContent(html),
                { content: html },
              );
            }
          }}
          editable={editing}
          placeholder="Write your note..."
          onEditorReady={setEditor}
          allowFileUpload
          onUploadingChange={setIsUploading}
        />
      </SharedNoteModal>

      {promotionOpen && (
        <NotePromotionDialog
          onCancel={() => setPromotionOpen(false)}
          onDone={() => {
            setPromotionOpen(false);
            onClose();
          }}
          onPromote={(key, onProgress) => promoteNote.mutateAsync({ id: noteId, mek: key, onProgress })}
        />
      )}

      {showConfirm && (
        <ConfirmDiscardDialog
          onDiscard={() => {
            recovery.discard();
            onConfirmDiscard();
          }}
          onCancel={onCancelClose}
        />
      )}
    </>
  );
}
