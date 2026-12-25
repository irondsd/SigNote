'use client';

import { useEffect, useRef } from 'react';
import { useEncryption } from '@/contexts/EncryptionContext';

type Options = {
  /** An open edit is never thrown away by a lock; its text stays behind the veil. */
  editing: boolean;
  onClose: () => void;
  closeHistory: () => void;
};

/** What a vault lock does to an open Secret or Seal modal. */
export function useCloseOnLock({ editing, onClose, closeHistory }: Options) {
  const { phase, lockSerial } = useEncryption();

  // `lockSerial` goes up on every hard lock. Comparing it with its value at
  // mount keeps a modal opened *after* a lock from closing itself straight away.
  const serialAtMount = useRef(lockSerial);
  useEffect(() => {
    if (lockSerial > serialAtMount.current && !editing) onClose();
  }, [lockSerial, editing, onClose]);

  // Unlocking must not bring history back, even when it was opened mid-edit.
  useEffect(() => {
    if (phase === 'locked') closeHistory();
  }, [phase, closeHistory]);
}
