'use client';

import { useState } from 'react';
import dynamic from 'next/dynamic';
import { toast } from 'sonner';
import { LazyVersionHistoryModal } from '@/components/VersionHistoryModal/LazyVersionHistoryModal';
import { SharedNoteModal } from '@/components/SharedNoteModal/SharedNoteModal';
import { TiptapEditor } from '@/components/TiptapEditor/TiptapEditor';
import { useDraftRecovery } from '@/hooks/useDraftRecovery';
import { useNoteModalMeta } from '@/hooks/useNoteModalMeta';
import { useCreateNote, useDeleteNote, useTextSource, useUndeleteNote, useUpdateNote } from '@/hooks/useNoteMutations';
import { usePromoteNoteToSecret } from '@/hooks/usePromotions';
import { useUnsavedChanges } from '@/hooks/useUnsavedChanges';
import { useVersions } from '@/hooks/useVersions';
import { deleteNoteWithUndo } from '@/lib/deleteNoteWithUndo';
import { getNoteSaveError } from '@/lib/noteSaveValidation';
import type { CachedNote } from '@/lib/tiers';

const NotePromotionDialog = dynamic(
  () => import('@/components/PromotionDialog/NotePromotionDialog').then((module) => module.NotePromotionDialog),
  { ssr: false },
);

type NoteModalProps = {
  note: CachedNote;
  onClose: () => void;
  cardRect?: DOMRect;
  startInHistory?: boolean;
};

export function NoteModal({ note, onClose, cardRect, startInHistory }: NoteModalProps) {
  const [content, setContent] = useState(note.content);
  const [savedContent, setSavedContent] = useState(note.content);
  const [promotionOpen, setPromotionOpen] = useState(false);

  const deleteNote = useDeleteNote('notes');
  const undeleteNote = useUndeleteNote('notes');
  const updateNote = useUpdateNote('notes');
  const createNote = useCreateNote('notes');
  const promoteNote = usePromoteNoteToSecret();

  const textSource = useTextSource(note);
  const meta = useNoteModalMeta(note, (patch) => updateNote.mutateAsync({ ...patch, note }), {
    startInHistory,
  });
  const { noteId, editing, setEditing, title, setTitle, savedTitle, setSavedTitle, color, pattern, tags } = meta;

  const isDirty = editing && (title !== savedTitle || content !== savedContent);
  const recovery = useDraftRecovery('note', { title, content, sourceId: noteId, color, pattern, tags }, isDirty);
  const { confirmClose, discardDialog } = useUnsavedChanges({ isDirty, onDiscard: recovery.discard, onClose });

  const history = useVersions('notes', noteId, {
    enabled: (meta.menuOpened || meta.historyOpen) && !promotionOpen,
  });

  const restoreText = async ({ title, content }: { title: string; content: string }) => {
    await updateNote.mutateAsync({
      id: noteId,
      note,
      title,
      content,
      keepReplaced: true,
      ...textSource.replace(),
    });
    meta.applyRestoredTitle(title);
    setContent(content);
    setSavedContent(content);
  };

  const handleRestore = async (version: { title: string; content: string }) => {
    const previous = { title: savedTitle, content: savedContent };
    await restoreText(version);
    return () => restoreText(previous);
  };

  const handleDelete = () => {
    const current: CachedNote = { ...note, title: savedTitle, content: savedContent, ...meta.saved };
    deleteNoteWithUndo(
      'Note',
      () => deleteNote.mutate({ id: noteId, note: current, from: textSource.current() }),
      onClose,
      () => undeleteNote.mutate({ id: noteId, note: current }),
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
      () => updateNote.mutateAsync({ id: noteId, note, title, content, ...textSource.replace() }),
      () => setEditing(true),
      () => {
        setSavedTitle(title);
        setSavedContent(content);
      },
    );
    meta.finishEditing();
  };

  /** Outside edit mode the only thing that changes the body is a ticked checkbox, saved as it happens. */
  const handleContentChange = (html: string) => {
    setContent(html);
    if (editing) return;
    recovery.save(
      () => updateNote.mutateAsync({ id: noteId, note, content: html, ...textSource.replace() }),
      () => setEditing(true),
      () => setSavedContent(html),
      { content: html },
    );
  };

  if (meta.historyOpen) {
    return (
      <LazyVersionHistoryModal
        tier="notes"
        note={note}
        color={color}
        pattern={pattern}
        head={{ title, content, createdAt: meta.updatedAt }}
        versions={history.versions}
        isUnavailable={history.isUnavailable}
        onClose={meta.closeHistory}
        onRestore={handleRestore}
        onDuplicate={(version) => createNote.mutate({ title: version.title, content: version.content, color, pattern })}
      />
    );
  }

  return (
    <>
      <SharedNoteModal
        meta={meta}
        createdAt={note.createdAt}
        cardRect={cardRect}
        isDirty={isDirty}
        saving={updateNote.isPending || createNote.isPending}
        onSave={handleSave}
        onCancel={handleCancel}
        onClose={confirmClose}
        onDelete={handleDelete}
        onOpenHistory={meta.openHistory}
        promotion={{
          label: 'Promote to Secrets',
          onSelect: () => setPromotionOpen(true),
        }}
      >
        <TiptapEditor
          key={editing ? 'editing' : 'viewing'}
          content={content}
          onChange={handleContentChange}
          editable={editing}
          placeholder="Write your note..."
          onEditorReady={meta.setEditor}
          allowFileUpload
          onUploadingChange={meta.setIsUploading}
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

      {discardDialog}
    </>
  );
}
