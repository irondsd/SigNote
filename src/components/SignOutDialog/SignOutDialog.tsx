'use client';

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';

type SignOutDialogProps = {
  count: number;
  state: 'asking' | 'sending' | 'failed';
  onSend: () => void;
  onDiscard: () => void;
  onCancel: () => void;
};

export function SignOutDialog({ count, state, onSend, onDiscard, onCancel }: SignOutDialogProps) {
  const changes = count === 1 ? '1 change' : `${count} changes`;
  return (
    <AlertDialog open onOpenChange={(open) => !open && onCancel()}>
      <AlertDialogContent data-testid="sign-out-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>{changes} not saved to your account yet</AlertDialogTitle>
          <AlertDialogDescription>
            {state === 'failed'
              ? 'Sending did not work. If you sign out now, what is left will be lost.'
              : 'So far this is only on this device, and signing out removes it from here.'}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Stay signed in</AlertDialogCancel>
          <Button variant="destructive" onClick={onDiscard} disabled={state === 'sending'}>
            Discard and sign out
          </Button>
          <Button onClick={onSend} disabled={state === 'sending'}>
            {state === 'sending' ? 'Sending…' : state === 'failed' ? 'Try again' : 'Send and sign out'}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
