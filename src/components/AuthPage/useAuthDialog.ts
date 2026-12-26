import { useState } from 'react';

import type { OtpPhase, OtpSyncState } from '@/contexts/otpVault/types';
import type { AuthDialog } from './AuthDialogs';

/** Everything that decides whether an open dialog may stay open. */
type Access = { identity: string; phase: OtpPhase; syncState: OtpSyncState };

/**
 * The open dialog, closed whenever access to the vault changes for the worse.
 *
 * A dialog can hold decrypted records after the visible list is gated: during
 * an account or session change, and above all on a biometric lock — the export
 * dialog shows a setup seed, which is exactly what an idle lock exists to hide.
 * Losing the connection is no reason: what is typed can be saved without one.
 */
export function useAuthDialog({ identity, phase, syncState }: Access) {
  const [dialog, setDialog] = useState<AuthDialog | null>(null);
  const [seen, setSeen] = useState<Access>({ identity, phase, syncState });

  if (seen.identity !== identity || seen.phase !== phase || seen.syncState !== syncState) {
    setSeen({ identity, phase, syncState });
    if (seen.identity !== identity || phase !== 'ready' || syncState === 'signed-out') setDialog(null);
  }

  return { dialog, openDialog: setDialog, closeDialog: () => setDialog(null) };
}
