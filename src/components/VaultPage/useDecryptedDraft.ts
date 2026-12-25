'use client';

import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useDraftRestore } from '@/contexts/DraftRestoreContext';
import { useEncryption } from '@/contexts/EncryptionContext';
import type { EncryptionGuard } from '@/hooks/useEncryptionGuard';
import { decryptDraftContent } from '@/lib/crypto';
import { clearDraft, plaintextOf, type DraftContent } from '@/lib/draft';

/**
 * The draft being restored, once it is readable.
 *
 * A Secret or Seal draft is ciphertext, so opening its editor needs the MEK. It
 * is asked for the way every other guarded action does — which after a soft
 * lock means not asking at all, because the device share rebuilds the MEK on
 * its own. Only a hard lock reaches the passphrase.
 */
export function useDecryptedDraft(execute: EncryptionGuard['execute']): DraftContent | null {
  const { mek, phase, lockType, rehydrate } = useEncryption();
  const { draftRestore, setDraftRestore } = useDraftRestore();
  const [restored, setRestored] = useState<DraftContent | null>(null);
  const promptedFor = useRef<string | null>(null);
  const vaultLoading = phase === 'loading';

  useEffect(() => {
    if (!draftRestore) {
      setRestored(null);
      promptedFor.current = null;
      return;
    }
    const plain = plaintextOf(draftRestore);
    if (plain) {
      setRestored(plain);
      return;
    }

    // The toast offers Continue as soon as the page mounts, which can be before
    // the session has resolved. Unlock material requested then is sent with no
    // bound account and refused by the generation fence when it arrives, so
    // wait until the vault state is known — as the reload rehydration does.
    if (vaultLoading) return;

    let live = true;
    const open = async (key: CryptoKey) => {
      try {
        const content = await decryptDraftContent(key, draftRestore.enc!);
        if (live) setRestored({ ...draftRestore, content });
      } catch {
        // A draft that will not open belongs to another account, or to an
        // encryption profile that has since been reset. Neither is
        // recoverable, and leaving it would re-offer it on every visit.
        clearDraft(draftRestore.draftId);
        toast.error('That draft could not be recovered.');
        setDraftRestore(null);
      }
    };

    if (mek) {
      void open(mek);
    } else if (promptedFor.current !== (draftRestore.draftId ?? null)) {
      promptedFor.current = draftRestore.draftId ?? null;
      // Rehydration lands as a new `mek`, which re-runs this effect.
      if (lockType === 'soft') void rehydrate().catch(() => execute(open));
      else void execute(open);
    }
    return () => {
      live = false;
    };
    // `execute` changes identity with the MEK; re-running on that alone would ask twice.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftRestore, lockType, mek, vaultLoading]);

  return restored;
}
