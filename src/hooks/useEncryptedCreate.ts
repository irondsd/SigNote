'use client';

import { useRef, useState } from 'react';
import { toast } from 'sonner';
import type { NewNoteForm, PreparedNote } from '@/hooks/useNewNoteForm';
import { useProtectedAction } from '@/hooks/useProtectedAction';

type Options = {
  form: NewNoteForm;
  onClose: () => void;
  /** Hands the encrypted note to `form.save`. Throwing keeps the editor open. */
  submit: (note: PreparedNote, mek: CryptoKey) => void | Promise<void>;
};

/** The save button of a new Secret or Seal: check the form, get the MEK, encrypt, close. */
export function useEncryptedCreate({ form, onClose, submit }: Options) {
  const [saving, setSaving] = useState(false);
  // What was on screen when save was pressed: the MEK may take a passphrase to arrive.
  const preparedRef = useRef<PreparedNote | null>(null);

  const reportFailure = () =>
    toast.error(`Failed to prepare ${form.type} for saving`, { description: 'Your draft is safe.' });

  const savePrepared = async (mek: CryptoKey) => {
    const prepared = preparedRef.current;
    if (!prepared) return;
    preparedRef.current = null;
    try {
      await submit(prepared, mek);
      onClose();
    } catch {
      reportFailure();
    }
  };
  const { run, passphraseDialog } = useProtectedAction({ save: savePrepared });

  const handleSave = async () => {
    const prepared = form.prepare();
    if (!prepared) return;
    form.recovery.flush();

    preparedRef.current = prepared;
    setSaving(true);
    try {
      await run('save');
    } catch {
      reportFailure();
    } finally {
      setSaving(false);
    }
  };

  return { handleSave, saving, passphraseDialog };
}
