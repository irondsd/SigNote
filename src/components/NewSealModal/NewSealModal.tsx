'use client';

import { useState } from 'react';
import { v7 as uuidv7 } from 'uuid';
import { NewNoteModalShell } from '@/components/NewModal/NewNoteModalShell';
import { NoteContentVeil } from '@/components/NoteContentVeil/NoteContentVeil';
import { TiptapEditor } from '@/components/TiptapEditor/TiptapEditor';
import { useEncryption } from '@/contexts/EncryptionContext';
import { FileEncryptionProvider } from '@/contexts/FileEncryptionContext';
import { useEncryptedCreate } from '@/hooks/useEncryptedCreate';
import { useNewNoteForm } from '@/hooks/useNewNoteForm';
import { useSealKeys } from '@/hooks/useSealKeys';
import { useCreateSeal } from '@/hooks/useSealMutations';
import { encryptSealForSave } from '@/lib/crypto';
import type { DraftContent } from '@/lib/draft';
import { extractFileIds } from '@/lib/fileIds';

type NewSealModalProps = {
  onClose: () => void;
  initialContent?: DraftContent;
};

export function NewSealModal({ onClose, initialContent }: NewSealModalProps) {
  const { mek, phase } = useEncryption();
  // The Seal's id and key exist before the Seal does, so attachments can be
  // encrypted under the key it will be saved with. A recovered draft keeps both.
  const [sealId] = useState(() => initialContent?.sealKey?.id ?? uuidv7());
  const { wrappedNoteKey, noteKey } = useSealKeys(sealId, initialContent?.sealKey?.wrappedNoteKey ?? null, mek);
  const sealKey = wrappedNoteKey ? { id: sealId, wrappedNoteKey } : undefined;
  const form = useNewNoteForm({ type: 'seal', onClose, initialContent, mek, sealKey });
  const createSeal = useCreateSeal();

  const { handleSave, saving, passphraseDialog } = useEncryptedCreate({
    form,
    onClose,
    submit: ({ title, content }, currentMek) => {
      const { color, pattern, tags } = form;
      const fileIds = extractFileIds(content);
      form.save(
        () =>
          createSeal.mutateAsync({
            // With a minted key the Seal is created under that id, so the
            // attachments already under that key link to it.
            ...(wrappedNoteKey && { id: sealId }),
            title,
            color,
            pattern,
            fileIds,
            tags,
            encryptBody: async (id) => (content ? encryptSealForSave(currentMek, content, id, wrappedNoteKey) : null),
          }),
        // Always shown: encrypting and saving a seal is never instant.
        { showProgress: true },
      );
    },
  });

  return (
    <NewNoteModalShell
      form={form}
      saveLabel="Save Seal"
      saveTestId="save-seal-btn"
      onSave={handleSave}
      saving={saving || createSeal.isPending}
      contentLocked={phase === 'locked'}
      extras={passphraseDialog}
    >
      <NoteContentVeil>
        <FileEncryptionProvider mek={mek} seal={{ id: sealId, noteKey }}>
          <TiptapEditor
            content={form.content}
            onChange={form.setContent}
            editable={phase !== 'locked'}
            placeholder="Write your seal…"
            onEditorReady={form.setEditor}
            allowFileUpload
            onUploadingChange={form.setIsUploading}
            fileEncryptionCtx={noteKey ? { sealId, noteKey } : undefined}
            requiresEncryption
            sealId={sealId}
          />
        </FileEncryptionProvider>
      </NoteContentVeil>
    </NewNoteModalShell>
  );
}
