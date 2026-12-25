'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useEncryption } from '@/contexts/EncryptionContext';
import { PassphraseModal } from '@/components/PassphraseModal/PassphraseModal';

export type EncryptedAction = (mek: CryptoKey) => Promise<void>;

type PendingAction = {
  action: EncryptedAction;
  resolve: () => void;
  reject: (reason: unknown) => void;
};

export type EncryptionGuard = {
  /**
   * Run an action that needs the MEK, asking for the passphrase first if the
   * vault is locked. Resolves once the action is done, or once the user closes
   * the prompt without unlocking.
   */
  execute: (action: EncryptedAction) => Promise<void>;
  /** The passphrase prompt while one is needed. Render it somewhere. */
  passphraseDialog: ReactNode;
  isMekAvailable: boolean;
};

export function useEncryptionGuard(): EncryptionGuard {
  const { mek } = useEncryption();
  const [showPassphrase, setShowPassphrase] = useState(false);
  const pendingRef = useRef<PendingAction | null>(null);

  const execute = useCallback(
    async (action: EncryptedAction): Promise<void> => {
      if (mek) return action(mek);
      setShowPassphrase(true);
      return new Promise<void>((resolve, reject) => {
        pendingRef.current = { action, resolve, reject };
      });
    },
    [mek],
  );

  // Unlocking publishes the MEK, which is what releases the pending action.
  useEffect(() => {
    const pending = pendingRef.current;
    if (!mek || !pending) return;
    pendingRef.current = null;
    pending.action(mek).then(pending.resolve, pending.reject);
  }, [mek]);

  const handleClose = () => {
    setShowPassphrase(false);
    pendingRef.current?.resolve();
    pendingRef.current = null;
  };

  return {
    execute,
    passphraseDialog: showPassphrase ? (
      <PassphraseModal onSuccess={() => setShowPassphrase(false)} onClose={handleClose} />
    ) : null,
    isMekAvailable: !!mek,
  };
}
