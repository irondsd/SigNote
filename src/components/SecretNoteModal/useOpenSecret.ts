'use client';

import { useCallback, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useProtectedAction } from '@/hooks/useProtectedAction';
import { decryptSecretBody } from '@/lib/crypto';
import type { CachedSecretNote } from '@/lib/tiers';

type Options = { history?: boolean };
type OpenSecret = { note: CachedSecretNote; content: string } & Options;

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
  const requestedRef = useRef<({ note: CachedSecretNote } & Options) | null>(null);

  const openRequested = async (mek: CryptoKey) => {
    const requested = requestedRef.current;
    requestedRef.current = null;
    if (!requested) return;
    const { note } = requested;
    if (!note.encryptedBody) {
      setOpened({ ...requested, content: '' });
      return;
    }
    try {
      setOpened({ ...requested, content: await decryptSecretBody(mek, note.encryptedBody) });
    } catch {
      toast.error('Could not decrypt this Secret. Lock and unlock your vault, then try again.');
      onUndecryptable?.();
    }
  };
  const { run, passphraseDialog } = useProtectedAction({ open: openRequested });

  const open = (note: CachedSecretNote, options?: Options) => {
    requestedRef.current = { note, ...options };
    return run('open');
  };
  const close = useCallback(() => setOpened(null), []);

  return { opened, open, close, passphraseDialog };
}
