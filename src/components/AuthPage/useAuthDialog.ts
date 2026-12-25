import { useState } from 'react';

import type { OtpPhase, OtpSyncState } from '@/contexts/otpVault/types';
import type { AuthDialog } from './AuthDialogs';

/** Everything that decides whether an open dialog may stay open. */
type Access = { identity: string; phase: OtpPhase; syncState: OtpSyncState };

const LOST_SYNC: OtpSyncState[] = ['signed-out', 'offline', 'error'];

/**
 * The open dialog, closed whenever access to the vault changes for the worse.
 *
 * A dialog can hold decrypted records after the visible list is gated: during
 * an account or session change, when sync is lost, and above all on a biometric
 * lock — the export dialog shows a setup seed, which is exactly what an idle
 * lock exists to hide. Only a *change* closes it: exporting while already
 * offline is allowed.
 */
export function useAuthDialog({ identity, phase, syncState }: Access) {
  const [dialog, setDialog] = useState<AuthDialog | null>(null);
  const [seen, setSeen] = useState<Access>({ identity, phase, syncState });

  if (seen.identity !== identity || seen.phase !== phase || seen.syncState !== syncState) {
    setSeen({ identity, phase, syncState });
    if (seen.identity !== identity || phase !== 'ready' || LOST_SYNC.includes(syncState)) setDialog(null);
  }

  return { dialog, openDialog: setDialog, closeDialog: () => setDialog(null) };
}
