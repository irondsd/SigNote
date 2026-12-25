import { activeAccountScope } from '@/lib/accountScope';
import { isOnline, subscribeConnectivity } from '@/lib/connectivity';
import { requestPersistentStorage } from '@/lib/otpStore';
import { TIERS, type Tier } from '@/lib/tiers';
import { trpcClient } from '@/lib/trpcClient';
import { getQueryClient } from '@/utils/getQueryClient';
import { createSync, type AddInput, type SyncDeps, type SyncEngine, type TabMessage } from './engine';
import { openOutbox } from './outbox';
import { knownNote, showAnswer } from './queryLists';
import { sendOp } from './transport';
import { tellUser } from './notices';
import type { NoteQueue } from './types';

/** The app's one engine: that of the signed-in account. */

const NAME = 'signote-sync';

const outbox = openOutbox(NAME);
const listeners = new Set<() => void>();
let engine: SyncEngine | null = null;

const exclusively =
  (userId: string): SyncDeps['exclusively'] =>
  async (work) => {
    // Without locks two tabs may both send a change. The server recognises the second one.
    if (typeof navigator === 'undefined' || !navigator.locks) return work();
    await navigator.locks.request(`${NAME}:${userId}`, work);
  };

function openChannel(): SyncDeps['channel'] {
  if (typeof BroadcastChannel === 'undefined') return undefined;
  const channel = new BroadcastChannel(NAME);
  return {
    post: (message) => channel.postMessage(message),
    listen(listener) {
      channel.onmessage = (event: MessageEvent<TabMessage>) => listener(event.data);
      return () => channel.close();
    },
  };
}

function engineFor(userId: string): SyncEngine {
  if (engine?.userId === userId) return engine;
  engine?.stop();
  const next = createSync({
    userId,
    outbox,
    send: (queue, op) => sendOp(trpcClient, queue, op),
    exclusively: exclusively(userId),
    isOnline,
    channel: openChannel(),
    async onEvent(event) {
      const queryClient = getQueryClient();
      if (event.type === 'answered') await showAnswer(queryClient, userId, event);
      if (event.type === 'caughtUp') {
        for (const tier of TIERS) void queryClient.invalidateQueries({ queryKey: [tier] });
      }
      tellUser(event);
    },
  });
  next.subscribe(() => listeners.forEach((listener) => listener()));
  engine = next;
  return next;
}

/** Reads what is waiting for this account and keeps sending it. Returns how to stop. */
export function startSync(userId: string): () => void {
  const current = engineFor(userId);
  const push = () => void current.push().catch(() => undefined);
  const onVisible = () => {
    if (document.visibilityState === 'visible') push();
  };
  const unsubscribe = subscribeConnectivity(() => {
    if (isOnline()) push();
  });
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('focus', push);
  void current
    .reload()
    .catch(() => undefined)
    .then(push);

  return () => {
    unsubscribe();
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('focus', push);
    current.stop();
    if (engine === current) {
      engine = null;
      listeners.forEach((listener) => listener());
    }
  };
}

const NOTHING: readonly NoteQueue[] = [];
export const pendingQueues = (): readonly NoteQueue[] => engine?.queues() ?? NOTHING;

export function subscribePending(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function activeEngine(): SyncEngine {
  const { userId } = activeAccountScope();
  if (!userId) throw new Error('NOT_SIGNED_IN');
  return engineFor(userId);
}

let askedForStorage = false;

/** Makes a change. Resolves once it is safe on this device or with the server; see `SyncEngine.add`. */
export async function addChange({ note, ...input }: AddInput): Promise<void> {
  await activeEngine().add({ ...input, note: knownNote(getQueryClient(), input.tier, input.noteId) ?? note });
  if (askedForStorage || isOnline()) return;
  // Now something is here that is nowhere else.
  askedForStorage = true;
  void requestPersistentStorage();
}

/** Resolves once the server has every change of the note, for work the server does with it. */
export const settleNote = (tier: Tier, noteId: string): Promise<void> => activeEngine().settled(tier, noteId);

export const pushChanges = (): Promise<void> => activeEngine().push();
export const retryChange = (queue: NoteQueue, opId: string): Promise<void> => activeEngine().retry(queue, opId);
export const discardChange = (queue: NoteQueue, opId: string): Promise<void> => activeEngine().discard(queue, opId);

/** Everything unsent of this account, for good. */
export async function forgetChanges(userId: string): Promise<void> {
  if (engine?.userId === userId) await engine.clear();
  else await outbox.clear(userId);
}
