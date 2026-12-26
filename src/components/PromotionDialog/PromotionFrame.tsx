import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';

export type PromotionDialogProps = {
  onCancel: () => void;
  onDone: () => void;
  onPromote: (mek: CryptoKey, onProgress: (message: string) => void) => Promise<unknown>;
};

export function promotionErrorMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : '';
  if (message === 'Incorrect passphrase') return 'Incorrect passphrase. Please try again.';
  return message || fallback;
}

export function PromotionFrame({
  title,
  description,
  icon,
  busy,
  progress,
  error,
  submitLabel,
  submitDisabled,
  onCancel,
  onSubmit,
  children,
}: {
  title: string;
  description: string;
  icon: React.ReactNode;
  busy: boolean;
  progress: string;
  error: string;
  submitLabel: string;
  submitDisabled?: boolean;
  onCancel: () => void;
  onSubmit: (event: React.FormEvent) => void;
  children?: React.ReactNode;
}) {
  const isOnline = useOnlineStatus();
  // While it is busy, whatever fails says so itself.
  const message =
    isOnline || busy
      ? error
      : 'You’re offline. Moving a note needs a connection, because its whole history and all its files are encrypted again.';
  return (
    <AlertDialog open onOpenChange={(open) => !open && !busy && onCancel()}>
      <AlertDialogContent
        className="z-[221] max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] overflow-y-auto sm:max-w-md"
        overlayClassName="z-[220] bg-black/25"
        onEscapeKeyDown={(event) => busy && event.preventDefault()}
      >
        <form onSubmit={onSubmit} className="contents">
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-primary/10 text-primary" aria-hidden="true">
              {icon}
            </AlertDialogMedia>
            <AlertDialogTitle>{title}</AlertDialogTitle>
            <AlertDialogDescription>{description}</AlertDialogDescription>
          </AlertDialogHeader>

          {children}

          {busy && (
            <div className="flex items-center gap-3 rounded-lg bg-muted px-3 py-2.5 text-sm" role="status">
              <span className="size-4 animate-spin rounded-full border-2 border-primary/25 border-t-primary motion-reduce:animate-none" />
              <span>{progress}</span>
            </div>
          )}
          {message && (
            <p className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive" role="alert">
              {message}
            </p>
          )}

          <AlertDialogFooter>
            <AlertDialogCancel type="button" onClick={onCancel} disabled={busy}>
              Cancel
            </AlertDialogCancel>
            <Button type="submit" disabled={busy || submitDisabled || !isOnline}>
              {busy ? 'Moving…' : submitLabel}
            </Button>
          </AlertDialogFooter>
        </form>
      </AlertDialogContent>
    </AlertDialog>
  );
}
