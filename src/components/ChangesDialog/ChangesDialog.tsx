'use client';

import { useEffect, useId, useState, type FormEvent } from 'react';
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
import { PassphraseField } from '@/components/PromotionDialog/PassphraseField';
import { useOneTimeVaultKey } from '@/hooks/useOneTimeVaultKey';
import { usePendingOtp, usePendingQueues } from '@/hooks/usePendingChanges';
import { OUTDATED, type OtpChange } from '@/lib/otp/changes';
import type { OtpOldKeys } from '@/lib/otp/outbox';
import { watchedOutbox } from '@/lib/otp/pending';
import { lockedOldKeys, pushOtp, reopenWithBiometrics } from '@/lib/otp/sync';
import { applyOps } from '@/lib/sync/applyPending';
import { discardChange, recreateNote, retryChange } from '@/lib/sync/client';
import { canReopen, followToSecrets, keepAsNewSecret, reopenChange, textOfChange } from '@/lib/sync/rescue';
import type { NoteQueue, PendingOp, Problem } from '@/lib/sync/types';
import { sanitizeNoteHtml } from '@/lib/sanitizeNoteHtml';

const REASONS: Record<Problem['reason'], string> = {
  refused: 'The server did not accept this change.',
  moved: 'This note was moved up a tier on another device. Your edit was made for the old place, so it was not sent.',
  erased: 'This note no longer exists in your account.',
  outdated: 'Your encryption keys were replaced on another device before this was sent.',
};

/** What the server says about a file that comes with the text, and what helps. */
const REFUSALS: Record<string, string> = {
  'Storage quota exceeded':
    'Your storage is full, so the files in this note could not be saved. Delete some you no longer need, then try again.',
  'File too large': 'A file in this note is too large. Take it out of the text, then save again.',
  'File type not allowed':
    'A file in this note is of a kind that cannot be saved. Take it out of the text, then save again.',
};

function plainText(html: string): string {
  const element = document.createElement('div');
  // Blocks would otherwise run into each other.
  element.innerHTML = sanitizeNoteHtml(html).replace(/<\/(p|li|h\d|pre|blockquote)>|<br\s*\/?>/g, '$&\n');
  return element.textContent?.trim() ?? '';
}

type Rescue = { label: string; run: () => Promise<void> } | { label: string; needs: 'key' | 'oldKey' } | null;

/** What can be done with a blocked change besides giving it up. */
function useRescue(queue: NoteQueue, op: PendingOp): Rescue {
  const reason = op.problem?.reason ?? 'refused';
  const [reopenable, setReopenable] = useState(false);
  useEffect(() => {
    let active = true;
    if (reason === 'outdated') void canReopen(queue, op).then((can) => active && setReopenable(can));
    return () => {
      active = false;
    };
  }, [op, queue, reason]);

  switch (reason) {
    case 'refused':
      return { label: 'Try again', run: () => retryChange(queue, op.id) };
    case 'erased':
      return { label: 'Save it again', run: () => recreateNote(queue, op.id) };
    case 'moved':
      return queue.tier === 'notes'
        ? { label: 'Add to the Secret', needs: 'key' }
        : { label: 'Save as a new Secret', run: () => keepAsNewSecret(queue, op) };
    case 'outdated':
      return reopenable ? { label: 'Open with the old passphrase', needs: 'oldKey' } : null;
  }
}

/** Runs what a button does, one at a time, and says so if it fails. */
function useAct() {
  const [busy, setBusy] = useState(false);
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
  return { busy, act };
}

function BlockedChange({ queue, op }: { queue: NoteQueue; op: PendingOp }) {
  const { busy, act } = useAct();
  const [askingKey, setAskingKey] = useState(false);
  const rescue = useRescue(queue, op);
  const text = textOfChange(op);
  const title = text?.title ?? applyOps(queue.confirmed, queue.ops, queue.noteId)?.title ?? '';
  const body = queue.tier === 'notes' ? text?.content : undefined;
  const reason = op.problem?.reason ?? 'refused';

  return (
    <li className="rounded-md border border-border p-3 text-sm" data-testid="blocked-change">
      <p className="font-medium">{title.trim() || 'Untitled'}</p>
      <p className="mt-1 text-muted-foreground">
        {REFUSALS[op.problem?.message ?? ''] ?? REASONS[reason]}
        {reason === 'outdated' && !rescue && ' This device no longer has what is needed to read it.'}
      </p>
      {body !== undefined && (
        <p className="mt-2 max-h-28 overflow-y-auto whitespace-pre-wrap break-words">{plainText(body)}</p>
      )}
      {askingKey && rescue && 'needs' in rescue ? (
        <RescueForm
          queue={queue}
          op={op}
          needsOldKey={rescue.needs === 'oldKey'}
          onCancel={() => setAskingKey(false)}
        />
      ) : (
        <div className="mt-3 flex flex-wrap gap-2">
          {rescue && (
            <Button
              size="sm"
              disabled={busy}
              onClick={() => ('run' in rescue ? void act(rescue.run) : setAskingKey(true))}
            >
              {rescue.label}
            </Button>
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
      )}
    </li>
  );
}

/** Asks for what it takes to encrypt a change with the keys of today. */
function RescueForm({
  queue,
  op,
  needsOldKey,
  onCancel,
}: {
  queue: NoteQueue;
  op: PendingOp;
  needsOldKey: boolean;
  onCancel: () => void;
}) {
  const oldId = useId();
  const currentId = useId();
  const vaultKey = useOneTimeVaultKey();
  const [oldPassphrase, setOldPassphrase] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const isComplete = (!needsOldKey || oldPassphrase) && (!vaultKey.needsPassphrase || passphrase);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const mek = await vaultKey.acquire(passphrase);
      if (needsOldKey) await reopenChange(queue, op, { oldPassphrase, mek });
      else await followToSecrets(queue, op, mek);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'That did not work. Nothing was removed.');
      setBusy(false);
    }
  };

  return (
    <form className="mt-3 grid gap-3" onSubmit={(event) => void submit(event)}>
      {needsOldKey && (
        <PassphraseField
          id={oldId}
          label="Passphrase before the key change"
          value={oldPassphrase}
          onChange={setOldPassphrase}
          autoComplete="current-password"
          disabled={busy}
          autoFocus
        />
      )}
      {vaultKey.needsPassphrase && (
        <PassphraseField
          id={currentId}
          label={needsOldKey ? 'Passphrase now' : 'Passphrase'}
          value={passphrase}
          onChange={setPassphrase}
          autoComplete="current-password"
          disabled={busy}
          autoFocus={!needsOldKey}
        />
      )}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button size="sm" type="submit" disabled={busy || !vaultKey.isReady || !isComplete}>
          {busy ? 'Encrypting…' : 'Encrypt and send'}
        </Button>
        <Button size="sm" type="button" variant="outline" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

/** A change to a credential. Which one is only known where its keys are, so it goes without a name. */
function BlockedOtpChange({ change }: { change: OtpChange }) {
  const { userId, id, problem } = change;
  const { busy, act } = useAct();
  const [oldKeys, setOldKeys] = useState<OtpOldKeys>();
  const isOutdated = problem === OUTDATED;
  useEffect(() => {
    let active = true;
    if (isOutdated) {
      lockedOldKeys(userId).then(
        (found) => active && setOldKeys(found),
        () => undefined,
      );
    }
    return () => {
      active = false;
    };
  }, [isOutdated, userId]);

  return (
    <li className="rounded-md border border-border p-3 text-sm" data-testid="blocked-change">
      <p className="font-medium">Authenticator credential</p>
      <p className="mt-1 text-muted-foreground">
        {REASONS[isOutdated ? 'outdated' : 'refused']}
        {isOutdated &&
          !oldKeys &&
          ' Set up the Authenticator on this device again; if it is still here after that, the device no longer has what is needed to read it.'}
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        {oldKeys && (
          <Button size="sm" disabled={busy} onClick={() => void act(() => reopenWithBiometrics(oldKeys))}>
            Open with biometrics
          </Button>
        )}
        {!isOutdated && (
          <Button size="sm" disabled={busy} onClick={() => void act(() => pushOtp(userId))}>
            Try again
          </Button>
        )}
        <Button
          size="sm"
          variant="destructive"
          disabled={busy}
          onClick={() => void act(() => watchedOutbox.update(userId, id, () => null))}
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
  const blockedOtp = usePendingOtp().filter(({ problem }) => problem);
  const isAnyBlocked = blocked.length + blockedOtp.length > 0;
  return (
    <AlertDialog open onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent data-testid="changes-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>
            {isAnyBlocked ? 'Not saved to your account' : 'Everything is taken care of'}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {isAnyBlocked
              ? 'These changes are kept on this device until you decide what to do with them.'
              : 'No change needs your attention any more.'}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {isAnyBlocked && (
          <ul className="flex max-h-[60vh] flex-col gap-3 overflow-y-auto">
            {blocked.map(({ queue, op }) => (
              <BlockedChange key={op.id} queue={queue} op={op} />
            ))}
            {blockedOtp.map((change) => (
              <BlockedOtpChange key={change.id} change={change} />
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
