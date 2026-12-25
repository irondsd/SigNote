'use client';

import { useState, type ReactNode } from 'react';
import { useSession } from 'next-auth/react';
import { toast } from 'sonner';

import { usePendingSummary } from '@/hooks/usePendingChanges';
import { isOnline } from '@/lib/connectivity';
import { forgetChanges, pendingQueues, pushChanges } from '@/lib/sync/client';
import { SignOutDialog } from './SignOutDialog';

/** Stands between the user and signing out while something here is nowhere else. */
export function useSignOutGuard(): { guardSignOut: (signOut: () => void) => void; signOutDialog: ReactNode } {
  const { data: session } = useSession();
  const { waiting, blocked } = usePendingSummary();
  const [pendingSignOut, setPendingSignOut] = useState<{ run: () => void } | null>(null);
  const [state, setState] = useState<'asking' | 'sending' | 'failed'>('asking');

  const guardSignOut = (signOut: () => void) => {
    // The server has to end the session. Until it has, nothing here may go.
    if (!isOnline()) {
      toast.info('Signing out needs a connection', { description: 'Nothing on this device was changed.' });
      return;
    }
    if (pendingQueues().length === 0) {
      signOut();
      return;
    }
    setState('asking');
    setPendingSignOut({ run: signOut });
  };

  const finish = async () => {
    if (session) await forgetChanges(session.user.id).catch(() => undefined);
    setPendingSignOut(null);
    pendingSignOut?.run();
  };

  const send = async () => {
    setState('sending');
    await pushChanges().catch(() => undefined);
    if (pendingQueues().length > 0) setState('failed');
    else await finish();
  };

  return {
    guardSignOut,
    signOutDialog: pendingSignOut && (
      <SignOutDialog
        count={waiting + blocked}
        state={state}
        onSend={() => void send()}
        onDiscard={() => void finish()}
        onCancel={() => setPendingSignOut(null)}
      />
    ),
  };
}
