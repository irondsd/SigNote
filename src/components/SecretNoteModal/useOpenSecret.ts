'use client';

import { useCallback, useRef, useState } from 'react';
import { useProtectedAction } from '@/hooks/useProtectedAction';
import { decryptSecretBody } from '@/lib/crypto';
import type { CachedSecretNote } from '@/lib/tiers';

type OpenSecret = { note: CachedSecretNote; content: string };

/**
 * Opens a Secret from a list: gets the MEK however it can, then decrypts.
 *
 * `onUndecryptable` runs instead of opening when the body can't be decrypted.
 * Without it the Secret opens with an empty body.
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
      if (onUndecryptable) onUndecryptable();
      else setOpened({ note, content: '' });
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
