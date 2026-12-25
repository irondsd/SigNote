import { toast } from 'sonner';

import { EditAuthDialog } from '@/components/AuthDialogs/EditAuthDialog';
import { ExportAuthDialog } from '@/components/AuthDialogs/ExportAuthDialog';
import { NewAuthModal } from '@/components/NewAuthModal/NewAuthModal';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { useOtpVault } from '@/contexts/OtpVaultContext';
import type { AuthRecord } from '@/contexts/otpVault/types';

/** Which dialog is open over the list, and on which credential. */
export type AuthDialog = { kind: 'new' } | { kind: 'edit' | 'export' | 'delete'; record: AuthRecord };

type AuthDialogsProps = {
  dialog: AuthDialog | null;
  onClose: () => void;
};

export function AuthDialogs({ dialog, onClose }: AuthDialogsProps) {
  const vault = useOtpVault();
  const deleting = dialog?.kind === 'delete' ? dialog.record : null;

  const confirmDelete = () => {
    if (!deleting) return;
    vault
      .remove(deleting.id)
      .then(() => toast.success('Credential deleted'))
      .catch(() => toast.error('Could not delete the credential'));
    onClose();
  };

  return (
    <>
      {dialog?.kind === 'new' && <NewAuthModal onClose={onClose} />}

      {dialog?.kind === 'edit' && dialog.record.secrets && (
        <EditAuthDialog
          secrets={dialog.record.secrets}
          onSave={(next) => vault.updateSecrets(dialog.record.id, next)}
          onClose={onClose}
        />
      )}

      {dialog?.kind === 'export' && dialog.record.secrets && (
        <ExportAuthDialog secrets={dialog.record.secrets} onClose={onClose} />
      )}

      <AlertDialog open={!!deleting} onOpenChange={(open) => !open && onClose()}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this credential?</AlertDialogTitle>
            <AlertDialogDescription>
              The setup key for {deleting?.secrets?.issuer || deleting?.secrets?.account || 'this credential'} is
              deleted from every device. It cannot be recovered — you would have to set the credential up again with the
              service.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={confirmDelete}>Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
