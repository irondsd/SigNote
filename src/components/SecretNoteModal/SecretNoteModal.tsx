'use client';

import { useCallback, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { toast } from 'sonner';
import { LazyVersionHistoryModal } from '@/components/VersionHistoryModal/LazyVersionHistoryModal';
import { NoteContentVeil } from '@/components/NoteContentVeil/NoteContentVeil';
import { SharedNoteModal } from '@/components/SharedNoteModal/SharedNoteModal';
import { TiptapEditor } from '@/components/TiptapEditor/TiptapEditor';
import { useEncryption } from '@/contexts/EncryptionContext';
import { FileEncryptionProvider } from '@/contexts/FileEncryptionContext';
import { useCloseOnLock } from '@/hooks/useCloseOnLock';
import { useDecryptedVersions } from '@/hooks/useDecryptedVersions';
import { useDraftRecovery } from '@/hooks/useDraftRecovery';
import { useNoteModalMeta } from '@/hooks/useNoteModalMeta';
import { usePromoteSecretToSeal } from '@/hooks/usePromotions';
import { useProtectedAction } from '@/hooks/useProtectedAction';
import { filesUnreported, useReportFiles } from '@/hooks/useReportFiles';
import { useCreateSecret, useDeleteSecret, useUndeleteSecret, useUpdateSecret } from '@/hooks/useSecretMutations';
import { useUnsavedChanges } from '@/hooks/useUnsavedChanges';
import { useVersions, type PlainVersion } from '@/hooks/useVersions';
import { decryptSecretBody, encryptSecretBody } from '@/lib/crypto';
import { deleteNoteWithUndo } from '@/lib/deleteNoteWithUndo';
import { extractFileIds } from '@/lib/fileIds';
import { getNoteSaveError } from '@/lib/noteSaveValidation';
import type { CachedSecretNote } from '@/lib/tiers';
import type { EncryptedPayload } from '@/types/crypto';

const SecretPromotionDialog = dynamic(
  () => import('@/components/PromotionDialog/SecretPromotionDialog').then((module) => module.SecretPromotionDialog),
  { ssr: false },
);

type SecretNoteModalProps = {
  note: CachedSecretNote;
  decryptedContent: string;
  onClose: () => void;
};

/** An empty body is stored as no body at all, not as encrypted nothing. */
const encryptBody = async (mek: CryptoKey, content: string) =>
  content.trim() ? encryptSecretBody(mek, content) : null;

export function SecretNoteModal({ note, decryptedContent, onClose }: SecretNoteModalProps) {
  const { mek, phase } = useEncryption();
  const [content, setContent] = useState(decryptedContent);
  // The body as last saved. Ticking a checkbox saves without entering edit
  // mode, so this moves on its own rather than following the `note` prop.
  const savedContentRef = useRef(decryptedContent);
  const [saving, setSaving] = useState(false);
  const [promotionOpen, setPromotionOpen] = useState(false);

  const deleteSecret = useDeleteSecret();
  const undeleteSecret = useUndeleteSecret();
  const updateSecret = useUpdateSecret();
  const createSecret = useCreateSecret();
  const promoteSecret = usePromoteSecretToSeal();

  const meta = useNoteModalMeta(note, updateSecret.mutateAsync);
  const { noteId, editing, setEditing, title, setTitle, savedTitle, setSavedTitle, color, pattern, tags } = meta;

  const isDirty = editing && (title !== savedTitle || content !== savedContentRef.current);
  const recovery = useDraftRecovery('secret', { title, content, sourceId: noteId, color, pattern, tags }, isDirty, mek);
  const { confirmClose, discardDialog } = useUnsavedChanges({ isDirty, onDiscard: recovery.discard, onClose });
  useCloseOnLock({ editing, onClose, closeHistory: meta.closeHistory });

  const versionsQuery = useVersions('secrets', noteId, {
    enabled: (meta.menuOpened || meta.historyOpen || filesUnreported(note)) && !promotionOpen,
  });
  const decryptVersionBody = useCallback(
    (payload: EncryptedPayload) =>
      mek ? decryptSecretBody(mek, payload) : Promise.reject(new Error('Vault is locked')),
    [mek],
  );
  const versions = useDecryptedVersions(versionsQuery.data, mek ? decryptVersionBody : null);
  const [opened] = useState({ updatedAt: note.updatedAt, fileIds: note.fileIds, content: decryptedContent });
  useReportFiles({
    tier: 'secrets',
    noteId,
    opened,
    versions: versionsQuery.data,
    decrypt: mek ? decryptVersionBody : null,
  });

  const saveEdit = async (currentMek: CryptoKey) => {
    const error = getNoteSaveError(title, content);
    if (error) {
      toast.error(error);
      return;
    }
    setSaving(true);
    try {
      const encryptedBody = await encryptBody(currentMek, content);
      const fileIds = extractFileIds(content);
      recovery.save(
        () => updateSecret.mutateAsync({ id: noteId, title, encryptedBody, fileIds }),
        () => setEditing(true),
        () => {
          setSavedTitle(title);
          savedContentRef.current = content;
        },
      );
      meta.finishEditing();
    } catch {
      toast.error('Failed to prepare secret for saving');
    } finally {
      setSaving(false);
    }
  };

  const { run, execute, passphraseDialog } = useProtectedAction({ save: saveEdit });

  const handleSave = async () => {
    recovery.flush();
    setSaving(true);
    try {
      await run('save');
    } finally {
      setSaving(false);
    }
  };

  const handleCancel = () => {
    recovery.discard();
    setTitle(savedTitle);
    setContent(savedContentRef.current);
    setEditing(false);
  };

  /** Outside edit mode the only thing that changes the body is a ticked checkbox, saved as it happens. */
  const handleContentChange = (html: string) => {
    setContent(html);
    if (editing || !mek) return;
    recovery.save(
      async () =>
        updateSecret.mutateAsync({
          id: noteId,
          encryptedBody: await encryptBody(mek, html),
          fileIds: extractFileIds(html),
        }),
      () => setEditing(true),
      () => {
        savedContentRef.current = html;
      },
      { content: html },
    );
  };

  const handleRestored = (version: PlainVersion) => {
    meta.applyRestoredTitle(version.title);
    setContent(version.content);
    savedContentRef.current = version.content;
  };

  const handleDuplicate = (version: { title: string; content: string }) => {
    void execute(async (currentMek) => {
      const encryptedBody = await encryptBody(currentMek, version.content);
      createSecret.mutate({
        title: version.title,
        encryptedBody,
        color,
        pattern,
        fileIds: extractFileIds(version.content),
      });
    });
  };

  const handleDelete = () => {
    deleteNoteWithUndo(
      'Secret',
      () => deleteSecret.mutate(noteId),
      onClose,
      () => undeleteSecret.mutate({ id: noteId, note }),
    );
  };

  if (meta.historyOpen && phase === 'unlocked') {
    return (
      <>
        <LazyVersionHistoryModal
          tier="secrets"
          noteId={noteId}
          color={color}
          pattern={pattern}
          head={{ title, content, createdAt: meta.updatedAt }}
          versions={versions}
          onClose={meta.closeHistory}
          onRestored={handleRestored}
          onDuplicate={handleDuplicate}
        />
        {passphraseDialog}
      </>
    );
  }

  return (
    <>
      <SharedNoteModal
        meta={meta}
        createdAt={note.createdAt}
        isDirty={isDirty}
        saving={saving}
        onSave={handleSave}
        onCancel={handleCancel}
        onClose={confirmClose}
        onDelete={handleDelete}
        onOpenHistory={() => void execute(async () => meta.openHistory())}
        promotion={{ label: 'Promote to Seals', onSelect: () => setPromotionOpen(true) }}
      >
        <NoteContentVeil ciphertext={note.encryptedBody?.ciphertext}>
          <FileEncryptionProvider mek={mek}>
            <TiptapEditor
              key={editing ? 'editing' : 'viewing'}
              content={content}
              onChange={handleContentChange}
              editable={editing}
              placeholder="Write your secret…"
              onEditorReady={meta.setEditor}
              allowFileUpload
              onUploadingChange={meta.setIsUploading}
              fileEncryptionCtx={mek ? { mek } : undefined}
              requiresEncryption
            />
          </FileEncryptionProvider>
        </NoteContentVeil>
      </SharedNoteModal>

      {promotionOpen && (
        <SecretPromotionDialog
          onCancel={() => setPromotionOpen(false)}
          onDone={() => {
            setPromotionOpen(false);
            onClose();
          }}
          onPromote={(key, onProgress) => promoteSecret.mutateAsync({ id: noteId, mek: key, onProgress })}
        />
      )}

      {passphraseDialog}
      {discardDialog}
    </>
  );
}
