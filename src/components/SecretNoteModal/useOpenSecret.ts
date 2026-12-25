'use client';

import { useCallback, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useProtectedAction } from '@/hooks/useProtectedAction';
import { decryptSecretBody } from '@/lib/crypto';
import type { CachedSecretNote } from '@/lib/tiers';

type OpenSecret = { note: CachedSecretNote; content: string };

/**
 * Opens a Secret from a list: gets the MEK however it can, then decrypts.
 *
 * A body that can't be decrypted shows an error and opens nothing: an empty
 * editor in its place could be saved over the real one. `onUndecryptable` is
 * only for what the caller has to undo.
 */
export function useOpenSecret({ onUndecryptable }: { onUndecryptable?: () => void } = {}) {
  const [opened, setOpened] = useState<OpenSecret | null>(null);
  // Which card was clicked: the MEK may take a passphrase to arrive.
  const requestedRef = useRef<CachedSecretNote | null>(null);

  const openRequested = async (mek: CryptoKey) => {
    const note = requestedRef.current;
    requestedRef.current = null;
    if (!note) return;
    if (!note.encryptedBody) {
      setOpened({ note, content: '' });
      return;
    }
    try {
      setOpened({ note, content: await decryptSecretBody(mek, note.encryptedBody) });
    } catch {
      toast.error('Could not decrypt this Secret. Lock and unlock your vault, then try again.');
      onUndecryptable?.();
    }
  };
  const { run, passphraseDialog } = useProtectedAction({ open: openRequested });

  const open = (note: CachedSecretNote) => {
    requestedRef.current = note;
    return run('open');
  };
  const close = useCallback(() => setOpened(null), []);

  return { opened, open, close, passphraseDialog };
}
