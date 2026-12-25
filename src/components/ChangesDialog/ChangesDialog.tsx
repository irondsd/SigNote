'use client';

import { useState } from 'react';
import { toast } from 'sonner';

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
import { useCreateNote } from '@/hooks/useNoteMutations';
import { usePendingQueues } from '@/hooks/usePendingChanges';
import { applyOps } from '@/lib/sync/applyPending';
import { discardChange, retryChange } from '@/lib/sync/client';
import type { NoteQueue, PendingOp, Problem } from '@/lib/sync/types';
import { sanitizeNoteHtml } from '@/lib/sanitizeNoteHtml';

const REASONS: Record<Problem['reason'], string> = {
  refused: 'The server did not accept this change.',
  moved: 'This note was moved to Secrets on another device. Your edit is not encrypted, so it was not sent there.',
  erased: 'This note no longer exists in your account.',
};

function plainText(html: string): string {
  const element = document.createElement('div');
  // Blocks would otherwise run into each other.
  element.innerHTML = sanitizeNoteHtml(html).replace(/<\/(p|li|h\d|pre|blockquote)>|<br\s*\/?>/g, '$&\n');
  return element.textContent?.trim() ?? '';
}

const titleIn = (op: PendingOp) =>
  op.kind === 'content' ? op.text.title : op.kind === 'create' ? op.note.title : undefined;
const bodyIn = (op: PendingOp) =>
  op.kind === 'content' ? op.text.content : op.kind === 'create' ? op.note.content : undefined;

function BlockedChange({ queue, op }: { queue: NoteQueue; op: PendingOp }) {
  const [busy, setBusy] = useState(false);
  const createNote = useCreateNote();
  const title = titleIn(op) ?? applyOps(queue.confirmed, queue.ops, queue.noteId)?.title ?? '';
  const body = bodyIn(op);
  const reason = op.problem?.reason ?? 'refused';

  const act = async (work: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await work();
    } catch {
      toast.error('That did not work. Nothing was removed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <li className="rounded-md border border-border p-3 text-sm" data-testid="blocked-change">
      <p className="font-medium">{title.trim() || 'Untitled'}</p>
      <p className="mt-1 text-muted-foreground">{REASONS[reason]}</p>
      {body !== undefined && (
        <p className="mt-2 max-h-28 overflow-y-auto whitespace-pre-wrap break-words">{plainText(body)}</p>
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        {reason === 'refused' ? (
          <Button size="sm" disabled={busy} onClick={() => void act(() => retryChange(queue, op.id))}>
            Try again
          </Button>
        ) : (
          body !== undefined && (
            <Button
              size="sm"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  await createNote.mutateAsync({ title, content: body });
                  await discardChange(queue, op.id);
                })
              }
            >
              Save as a new note
            </Button>
          )
        )}
        {body !== undefined && (
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              void act(async () => {
                await navigator.clipboard.writeText(`${title}\n\n${plainText(body)}`.trim());
                toast.success('Copied');
              })
            }
          >
            Copy text
          </Button>
        )}
        <Button
          size="sm"
          variant="destructive"
          disabled={busy}
          onClick={() => void act(() => discardChange(queue, op.id))}
        >
          Discard
        </Button>
      </div>
    </li>
  );
}

/** Changes that will not reach the account unless the user decides something. */
export function ChangesDialog({ onClose }: { onClose: () => void }) {
  const blocked = usePendingQueues().flatMap((queue) =>
    queue.ops.filter(({ state }) => state === 'blocked').map((op) => ({ queue, op })),
  );
  return (
    <AlertDialog open onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent data-testid="changes-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>
            {blocked.length > 0 ? 'Not saved to your account' : 'Everything is taken care of'}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {blocked.length > 0
              ? 'These changes are kept on this device until you decide what to do with them.'
              : 'No change needs your attention any more.'}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {blocked.length > 0 && (
          <ul className="flex max-h-[60vh] flex-col gap-3 overflow-y-auto">
            {blocked.map(({ queue, op }) => (
              <BlockedChange key={op.id} queue={queue} op={op} />
            ))}
          </ul>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel>Close</AlertDialogCancel>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
