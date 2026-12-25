'use client';

import { useEncryption } from '@/contexts/EncryptionContext';
import { useEncryptionGuard, type EncryptedAction } from '@/hooks/useEncryptionGuard';
import { useRehydratingEncryptionAction } from '@/hooks/useRehydratingEncryptionAction';

/**
 * Named actions that need the MEK. `run(name)` gets it whichever way applies:
 * already unlocked, silently rebuilt after a soft lock, or by asking for the
 * passphrase — in which case `passphraseDialog` must be on the page.
 *
 * Use `execute` for a one-off action that isn't worth naming; it asks for the
 * passphrase without trying the silent path first.
 */
export function useProtectedAction<Action extends string>(actions: Record<Action, EncryptedAction>) {
  const { mek, lockType, rehydrate } = useEncryption();
  const guard = useEncryptionGuard();
  const run = useRehydratingEncryptionAction({ mek, lockType, rehydrate, execute: guard.execute, actions });
  return { ...guard, run };
}
