'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { LockOpen } from 'lucide-react';
import { toast } from 'sonner';
import { v7 as uuidv7 } from 'uuid';
import { EncryptedPlaceholder, estimateLines } from '@/components/EncryptedPlaceholder/EncryptedPlaceholder';
import { LazyVersionHistoryModal } from '@/components/VersionHistoryModal/LazyVersionHistoryModal';
import { NoteContentVeil } from '@/components/NoteContentVeil/NoteContentVeil';
import { SharedNoteModal } from '@/components/SharedNoteModal/SharedNoteModal';
import { TiptapEditor } from '@/components/TiptapEditor/TiptapEditor';
import { Button } from '@/components/ui/button';
import { useEncryption } from '@/contexts/EncryptionContext';
import { FileEncryptionProvider } from '@/contexts/FileEncryptionContext';
import { useCloseOnLock } from '@/hooks/useCloseOnLock';
import { useDecryptedVersions } from '@/hooks/useDecryptedVersions';
import { useDraftRecovery } from '@/hooks/useDraftRecovery';
import { useNoteModalMeta } from '@/hooks/useNoteModalMeta';
import { useCreateNote, useDeleteNote, useTextSource, useUndeleteNote, useUpdateNote } from '@/hooks/useNoteMutations';
import { useProtectedAction } from '@/hooks/useProtectedAction';
import { filesUnreported, useReportFiles } from '@/hooks/useReportFiles';
import { useSealKeys } from '@/hooks/useSealKeys';
import { useUnsavedChanges } from '@/hooks/useUnsavedChanges';
import { useVersions } from '@/hooks/useVersions';
import { decryptSealBody } from '@/lib/crypto';
import { deleteNoteWithUndo } from '@/lib/deleteNoteWithUndo';
import { stripSealKeyedAttachments } from '@/lib/fileIds';
import { getNoteSaveError } from '@/lib/noteSaveValidation';
import { sealSeal, type SealedSeal } from '@/lib/sync/sealed';
import type { CachedSealNote } from '@/lib/tiers';
import type { EncryptedPayload } from '@/types/crypto';
import { RevealControls } from './RevealControls';
import { useRevealCountdown } from './useRevealCountdown';
import s from './SealNoteModal.module.scss';

type SealNoteModalProps = {
  note: CachedSealNote;
  onClose: () => void;
  startInHistory?: boolean;
};

export function SealNoteModal({ note, onClose, startInHistory = false }: SealNoteModalProps) {
  const { mek, phase, lockType } = useEncryption();
  /** The plaintext body while the Seal is open, null while it is encrypted. */
  const [content, setContent] = useState<string | null>(null);
  /** The body as last saved. Stays null for a Seal nothing was ever written in. */
  const savedContentRef = useRef<string | null>(null);
  const savedBodyRef = useRef(note.encryptedBody);
  /** The body as decrypted first, with what the server knew about its attachments. */
  const [opened, setOpened] = useState<{ updatedAt: string; fileIds?: string[] | null; content: string } | null>(null);
  const [decrypting, setDecrypting] = useState(false);
  const [decryptError, setDecryptError] = useState('');
  const [saving, setSaving] = useState(false);
  const isDecrypted = content !== null;

  // A never-written Seal has no stored key; one is minted here so attachments
  // can be uploaded under it, and the first save stores it.
  const sealKeys = useSealKeys(note._id, note.wrappedNoteKey, mek);

  const deleteSeal = useDeleteNote('seals');
  const undeleteSeal = useUndeleteNote('seals');
  const updateSeal = useUpdateNote('seals');
  const createSeal = useCreateNote('seals');

  const textSource = useTextSource(note);
  const meta = useNoteModalMeta(note, (patch) => updateSeal.mutateAsync({ ...patch, note }), {
    burnReady: isDecrypted,
  });
  const { noteId, editing, setEditing, title, setTitle, savedTitle, setSavedTitle, color, pattern, tags } = meta;

  const isDirty = editing && (title !== savedTitle || (isDecrypted && content !== savedContentRef.current));
  const recovery = useDraftRecovery(
    'seal',
    { title, content: content ?? '', sourceId: noteId, color, pattern, tags },
    isDirty,
    mek,
  );
  const { confirmClose, discardDialog } = useUnsavedChanges({ isDirty, onDiscard: recovery.discard, onClose });
  useCloseOnLock({ editing, onClose, closeHistory: meta.closeHistory });

  const history = useVersions('seals', noteId, {
    enabled: meta.menuOpened || meta.historyOpen || (opened !== null && filesUnreported(opened)),
  });
  const decryptVersionBody = useCallback(
    (payload: EncryptedPayload) =>
      mek && note.wrappedNoteKey
        ? decryptSealBody(mek, payload, note.wrappedNoteKey, note._id)
        : Promise.reject(new Error('Vault is locked')),
    [mek, note.wrappedNoteKey, note._id],
  );
  const versions = useDecryptedVersions(history.versions, mek ? decryptVersionBody : null);
  useReportFiles({
    tier: 'seals',
    noteId: note._id,
    opened,
    versions: history.saved,
    decrypt: mek ? decryptVersionBody : null,
  });

  // ─── Reading: decrypted on request, for a limited time ─────────────────────

  const hideContent = useCallback(() => setContent(null), []);
  const countdown = useRevealCountdown({ paused: editing || meta.historyOpen, onExpire: hideContent });
  const { stop: stopCountdown } = countdown;

  const reEncrypt = useCallback(() => {
    hideContent();
    stopCountdown();
  }, [hideContent, stopCountdown]);

  // A soft lock leaves the modal open, but not readable. An open edit is
  // unsaved, so that is hidden by the veil instead.
  useEffect(() => {
    if (phase === 'locked' && lockType === 'soft' && !editing && isDecrypted) reEncrypt();
  }, [phase, lockType, editing, isDecrypted, reEncrypt]);

  const decrypt = async (currentMek: CryptoKey) => {
    if (!note.encryptedBody || !note.wrappedNoteKey) {
      setContent('');
      return;
    }
    setDecrypting(true);
    setDecryptError('');
    try {
      const plaintext = await decryptSealBody(currentMek, note.encryptedBody, note.wrappedNoteKey, note._id);
      savedContentRef.current = plaintext;
      setContent(plaintext);
      setOpened((first) => first ?? { updatedAt: note.updatedAt, fileIds: note.fileIds, content: plaintext });
      countdown.start();
    } catch {
      setDecryptError('Failed to decrypt. The note may be corrupted.');
    } finally {
      setDecrypting(false);
    }
  };

  // ─── Writing ───────────────────────────────────────────────────────────────

  const encryptForSave = (currentMek: CryptoKey, html: string) =>
    sealSeal(currentMek, html, note._id, sealKeys.wrappedNoteKey);

  const saveEdit = async (currentMek: CryptoKey) => {
    if (content === null) return;
    const error = getNoteSaveError(title, content);
    if (error) {
      toast.error(error);
      return;
    }
    setSaving(true);
    try {
      const body = await encryptForSave(currentMek, content);
      recovery.save(
        () => updateSeal.mutateAsync({ id: note._id, note, title, ...body, ...textSource.replace() }),
        () => {
          setContent(content);
          setEditing(true);
        },
        () => {
          setSavedTitle(title);
          savedContentRef.current = content;
          savedBodyRef.current = body.encryptedBody;
        },
      );
      meta.finishEditing();
    } catch {
      toast.error('Failed to prepare seal for saving');
    } finally {
      setSaving(false);
    }
  };

  const { run, execute, passphraseDialog } = useProtectedAction({ decrypt, save: saveEdit });

  const handleDecrypt = async () => {
    setDecrypting(true);
    try {
      await run('decrypt');
    } finally {
      setDecrypting(false);
    }
  };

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
        const body = await encryptForSave(mek, html);
        await updateSeal.mutateAsync({ id: note._id, note, ...body, ...textSource.replace() });
        savedBodyRef.current = body.encryptedBody;
      },
      () => {
        setContent(html);
        setEditing(true);
      },
      () => {
        savedContentRef.current = html;
      },
      { content: html },
    );
  };

  const handleDelete = () => {
    const current: CachedSealNote = {
      ...note,
      title: savedTitle,
      encryptedBody: savedBodyRef.current,
      wrappedNoteKey: sealKeys.wrappedNoteKey,
      ...meta.saved,
    };
    deleteNoteWithUndo(
      'Seal',
      () => deleteSeal.mutate({ id: note._id, note: current, from: textSource.current() }),
      onClose,
      () => undeleteSeal.mutate({ id: note._id, note: current }),
    );
  };

  // ─── Version history ───────────────────────────────────────────────────────

  // The "Current" entry shows the body, so it has to be decrypted first.
  const openHistory = () => {
    void execute(async (currentMek) => {
      if (!isDecrypted) await decrypt(currentMek);
      meta.openHistory();
    });
  };

  const showHistoryFirst = useRef(startInHistory);
  useEffect(() => {
    if (!showHistoryFirst.current) return;
    showHistoryFirst.current = false;
    openHistory();
  });

  const handleRestore = async (version: { title: string; content: string }) => {
    if (!mek || content === null) throw new Error('Vault is locked');
    const previous = { title: savedTitle, content };
    const put = async ({ title, content }: typeof previous, body: SealedSeal) => {
      await updateSeal.mutateAsync({
        id: note._id,
        note,
        title,
        ...body,
        keepReplaced: true,
        ...textSource.replace(),
      });
      meta.applyRestoredTitle(title);
      // Undone after it was hidden again, it stays hidden.
      setContent((shown) => (shown === null ? null : content));
      savedContentRef.current = content;
      savedBodyRef.current = body.encryptedBody;
    };
    // Encrypted now, because undoing it may come when the vault is locked, or has other keys.
    const previousBody = await encryptForSave(mek, content);
    await put(version, await encryptForSave(mek, version.content));
    return () => put(previous, previousBody);
  };

  const handleDuplicate = (version: { title: string; content: string }) => {
    // The copy is a different Seal with its own key: attachments under this
    // Seal's key could never open there, nor be linked to it.
    const copy = stripSealKeyedAttachments(version.content);
    void execute(async (currentMek) => {
      const id = uuidv7();
      createSeal.mutate({ id, title: version.title, color, pattern, ...(await sealSeal(currentMek, copy, id, null)) });
    });
  };

  if (meta.historyOpen && phase === 'unlocked') {
    return (
      <>
        <LazyVersionHistoryModal
          tier="seals"
          note={note}
          color={color}
          pattern={pattern}
          head={{ title, content: content ?? '', createdAt: meta.updatedAt }}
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

  const decryptButton = (
    <Button data-testid="decrypt-btn" variant="subtle-primary" size="sm" onClick={handleDecrypt} disabled={decrypting}>
      <LockOpen size={13} />
      {decrypting ? 'Decrypting…' : 'Decrypt to view'}
    </Button>
  );
  const revealControls = countdown.remaining && (
    <RevealControls remaining={countdown.remaining} onAddMinute={countdown.addMinute} onEncrypt={reEncrypt} />
  );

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
        onOpenHistory={openHistory}
        bodyReadable={isDecrypted}
        footerLeft={isDecrypted ? revealControls : decryptButton}
      >
        {/* A soft lock re-encrypts a seal in view mode, which flips to the
            placeholder branch. While editing it cannot — the buffer is unsaved
            — so the veil is what hides it there. Undecrypted, there is no
            plaintext to hide and the branch below is already a placeholder, so
            the veil stays off rather than covering a cover. */}
        <NoteContentVeil ciphertext={note.encryptedBody?.ciphertext} hasPlaintext={isDecrypted}>
          {isDecrypted ? (
            <div className={s.decryptedBody}>
              <FileEncryptionProvider mek={mek} seal={{ id: note._id, noteKey: sealKeys.noteKey }}>
                <TiptapEditor
                  key={editing ? 'editing' : 'viewing'}
                  content={content}
                  onChange={handleContentChange}
                  editable={editing}
                  placeholder="Write your seal…"
                  onEditorReady={meta.setEditor}
                  allowFileUpload
                  onUploadingChange={meta.setIsUploading}
                  fileEncryptionCtx={sealKeys.noteKey ? { sealId: note._id, noteKey: sealKeys.noteKey } : undefined}
                  requiresEncryption
                  sealId={note._id}
                />
              </FileEncryptionProvider>
            </div>
          ) : (
            <div className={s.encryptedState}>
              <EncryptedPlaceholder
                rows={estimateLines(note.encryptedBody?.ciphertext ?? '')}
                ciphertext={note.encryptedBody?.ciphertext}
              />
              {decryptError && <p className={s.decryptError}>{decryptError}</p>}
            </div>
          )}
        </NoteContentVeil>
      </SharedNoteModal>

      {passphraseDialog}
      {discardDialog}
    </>
  );
}
