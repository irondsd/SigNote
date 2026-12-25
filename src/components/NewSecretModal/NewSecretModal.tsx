'use client';

import { NewNoteModalShell } from '@/components/NewModal/NewNoteModalShell';
import { NoteContentVeil } from '@/components/NoteContentVeil/NoteContentVeil';
import { TiptapEditor } from '@/components/TiptapEditor/TiptapEditor';
import { useEncryption } from '@/contexts/EncryptionContext';
import { FileEncryptionProvider } from '@/contexts/FileEncryptionContext';
import { useEncryptedCreate } from '@/hooks/useEncryptedCreate';
import { useNewNoteForm } from '@/hooks/useNewNoteForm';
import { useCreateNote } from '@/hooks/useNoteMutations';
import type { DraftContent } from '@/lib/draft';
import { sealSecret } from '@/lib/sync/sealed';

type NewSecretModalProps = {
  onClose: () => void;
  initialContent?: DraftContent;
};

export function NewSecretModal({ onClose, initialContent }: NewSecretModalProps) {
  const { mek, phase } = useEncryption();
  const form = useNewNoteForm({ type: 'secret', onClose, initialContent, mek });
  const createSecret = useCreateNote('secrets');

  const { handleSave, saving, passphraseDialog } = useEncryptedCreate({
    form,
    onClose,
    submit: async ({ title, content }, currentMek) => {
      const { color, pattern, tags } = form;
      const body = await sealSecret(currentMek, content);
      form.save(() => createSecret.mutateAsync({ title, ...body, color, pattern, tags }));
    },
  });

  return (
    <NewNoteModalShell
      form={form}
      saveLabel="Save Secret"
      saveTestId="save-secret-btn"
      onSave={handleSave}
      saving={saving || createSecret.isPending}
      contentLocked={phase === 'locked'}
      extras={passphraseDialog}
    >
      <NoteContentVeil>
        <FileEncryptionProvider mek={mek}>
          <TiptapEditor
            content={form.content}
            onChange={form.setContent}
            editable={phase !== 'locked'}
            placeholder="Write your secret…"
            onEditorReady={form.setEditor}
            allowFileUpload
            onUploadingChange={form.setIsUploading}
            fileEncryptionCtx={mek ? { mek } : undefined}
            requiresEncryption
          />
        </FileEncryptionProvider>
      </NoteContentVeil>
    </NewNoteModalShell>
  );
}
