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
import { useCreateNote, useDeleteNote, useTextSource, useUndeleteNote, useUpdateNote } from '@/hooks/useNoteMutations';
import { usePromoteSecretToSeal } from '@/hooks/usePromotions';
import { useProtectedAction } from '@/hooks/useProtectedAction';
import { filesUnreported, useReportFiles } from '@/hooks/useReportFiles';
import { useUnsavedChanges } from '@/hooks/useUnsavedChanges';
import { useVersions } from '@/hooks/useVersions';
import { decryptSecretBody } from '@/lib/crypto';
import { deleteNoteWithUndo } from '@/lib/deleteNoteWithUndo';
import { getNoteSaveError } from '@/lib/noteSaveValidation';
import { sealSecret, type SealedSecret } from '@/lib/sync/sealed';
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
  startInHistory?: boolean;
};

export function SecretNoteModal({ note, decryptedContent, onClose, startInHistory }: SecretNoteModalProps) {
  const { mek, phase } = useEncryption();
  const [content, setContent] = useState(decryptedContent);
  // The body as last saved. Ticking a checkbox saves without entering edit
  // mode, so this moves on its own rather than following the `note` prop.
  const savedContentRef = useRef(decryptedContent);
  const savedBodyRef = useRef(note.encryptedBody);
  const [saving, setSaving] = useState(false);
  const [promotionOpen, setPromotionOpen] = useState(false);

  const deleteSecret = useDeleteNote('secrets');
  const undeleteSecret = useUndeleteNote('secrets');
  const updateSecret = useUpdateNote('secrets');
  const createSecret = useCreateNote('secrets');
  const promoteSecret = usePromoteSecretToSeal();

  const textSource = useTextSource(note);
  const meta = useNoteModalMeta(note, (patch) => updateSecret.mutateAsync({ ...patch, note }), { startInHistory });
  const { noteId, editing, setEditing, title, setTitle, savedTitle, setSavedTitle, color, pattern, tags } = meta;

  const isDirty = editing && (title !== savedTitle || content !== savedContentRef.current);
  const recovery = useDraftRecovery('secret', { title, content, sourceId: noteId, color, pattern, tags }, isDirty, mek);
  const { confirmClose, discardDialog } = useUnsavedChanges({ isDirty, onDiscard: recovery.discard, onClose });
  useCloseOnLock({ editing, onClose, closeHistory: meta.closeHistory });

  const history = useVersions('secrets', noteId, {
    enabled: (meta.menuOpened || meta.historyOpen || filesUnreported(note)) && !promotionOpen,
  });
  const decryptVersionBody = useCallback(
    (payload: EncryptedPayload) =>
      mek ? decryptSecretBody(mek, payload) : Promise.reject(new Error('Vault is locked')),
    [mek],
  );
  const versions = useDecryptedVersions(history.versions, mek ? decryptVersionBody : null);
  const [opened] = useState({ updatedAt: note.updatedAt, fileIds: note.fileIds, content: decryptedContent });
  useReportFiles({
    tier: 'secrets',
    noteId,
    opened,
    versions: history.saved,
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
      const body = await sealSecret(currentMek, content);
      recovery.save(
        () => updateSecret.mutateAsync({ id: noteId, note, title, ...body, ...textSource.replace() }),
        () => setEditing(true),
        () => {
          setSavedTitle(title);
          savedContentRef.current = content;
          savedBodyRef.current = body.encryptedBody;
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
      async () => {
        const body = await sealSecret(mek, html);
        await updateSecret.mutateAsync({ id: noteId, note, ...body, ...textSource.replace() });
        savedBodyRef.current = body.encryptedBody;
      },
      () => setEditing(true),
      () => {
        savedContentRef.current = html;
      },
      { content: html },
    );
  };

  const handleRestore = async (version: { title: string; content: string }) => {
    if (!mek) throw new Error('Vault is locked');
    const previous = { title: savedTitle, content: savedContentRef.current };
    const put = async ({ title, content }: typeof previous, body: SealedSecret) => {
      await updateSecret.mutateAsync({
        id: noteId,
        note,
        title,
        ...body,
        keepReplaced: true,
        ...textSource.replace(),
      });
      meta.applyRestoredTitle(title);
      setContent(content);
      savedContentRef.current = content;
      savedBodyRef.current = body.encryptedBody;
    };
    // Encrypted now, because undoing it may come when the vault is locked, or has other keys.
    const previousBody = await sealSecret(mek, previous.content);
    await put(version, await sealSecret(mek, version.content));
    return () => put(previous, previousBody);
  };

  const handleDuplicate = (version: { title: string; content: string }) => {
    void execute(async (currentMek) => {
      const body = await sealSecret(currentMek, version.content);
      createSecret.mutate({ title: version.title, ...body, color, pattern });
    });
  };

  const handleDelete = () => {
    const current = { ...note, title: savedTitle, encryptedBody: savedBodyRef.current, ...meta.saved };
    deleteNoteWithUndo(
      'Secret',
      () => deleteSecret.mutate({ id: noteId, note: current, from: textSource.current() }),
      onClose,
      () => undeleteSecret.mutate({ id: noteId, note: current }),
    );
  };

  if (meta.historyOpen && phase === 'unlocked') {
    return (
      <>
        <LazyVersionHistoryModal
          tier="secrets"
          note={note}
          color={color}
          pattern={pattern}
          head={{ title, content, createdAt: meta.updatedAt }}
          versions={versions}
          isUnavailable={history.isUnavailable}
          onClose={meta.closeHistory}
          onRestore={handleRestore}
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
