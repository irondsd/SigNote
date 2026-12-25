import { activeAccountScope } from '@/lib/accountScope';
import { clearAllStoredMaterial, type StoredMaterial } from '@/lib/encryptionMaterialStore';
import { isOnline, subscribeConnectivity } from '@/lib/connectivity';
import { requestPersistentStorage } from '@/lib/otpStore';
import { scheduleIdle } from '@/lib/scheduleIdle';
import { TIERS, type Tier } from '@/lib/tiers';
import { trpcClient } from '@/lib/trpcClient';
import { getQueryClient } from '@/utils/getQueryClient';
import { createSync, type AddInput, type SyncDeps, type SyncEngine, type TabMessage } from './engine';
import { createPuller, type Puller } from './pull';
import { knownNote, showAnswer } from './queryLists';
import { everyOp } from './queue';
import { recentDays, setRecentOnly } from './recentDays';
import { outbox, replica, SYNC_NAME as NAME } from './stores';
import { sendOp } from './transport';
import { vaultGeneration } from './sealed';
import { tellUser } from './notices';
import type { NoteQueue, NoteText } from './types';

/** The app's one engine: that of the signed-in account. */

/** The least time between two looks at the change feed that nothing in particular calls for. */
const PULL_INTERVAL_MS = 15_000;

const listeners = new Set<() => void>();
let engine: SyncEngine | null = null;
let puller: { userId: string; pull: Puller; at: number } | null = null;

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
    generation: vaultGeneration,
    channel: openChannel(),
    async onEvent(event) {
      const queryClient = getQueryClient();
      if (event.type === 'answered') await showAnswer(queryClient, userId, event);
      if (event.type === 'caughtUp') {
        void pullChanges();
        for (const tier of TIERS) void queryClient.invalidateQueries({ queryKey: [tier] });
      }
      tellUser(event);
    },
  });
  next.subscribe(() => listeners.forEach((listener) => listener()));
  engine = next;
  return next;
}

const isActive = (userId: string) => activeAccountScope().userId === userId;

function pullerFor(userId: string) {
  if (puller?.userId === userId) return puller;
  puller = {
    userId,
    at: 0,
    pull: createPuller({
      userId,
      replica,
      fetchPage: (cursor) => trpcClient.sync.pull.query({ cursor }),
      isOnline,
      isActive: () => isActive(userId),
      recentDays,
      async unlessBusy(work) {
        // Without locks two tabs may both ask. The copy takes each page only once.
        if (typeof navigator === 'undefined' || !navigator.locks) return work();
        await navigator.locks.request(`${NAME}:pull:${userId}`, { ifAvailable: true }, (lock) =>
          lock ? work() : undefined,
        );
      },
    }),
  };
  return puller;
}

/** Brings this device's copy up to date. What cannot be fetched now is fetched on the next occasion. */
export async function pullChanges(): Promise<void> {
  const { userId } = activeAccountScope();
  if (!userId) return;
  const current = pullerFor(userId);
  current.at = Date.now();
  await current.pull().catch(() => undefined);
}

/** Changes how much this device keeps, and makes it so at once. */
export async function keepRecentOnly(only: boolean): Promise<void> {
  setRecentOnly(only);
  await pullChanges();
}

function pullIfDue(): void {
  const { userId } = activeAccountScope();
  if (userId && Date.now() - pullerFor(userId).at >= PULL_INTERVAL_MS) void pullChanges();
}

/**
 * Keeps this device and the account the same: sends what is waiting, and gets
 * what is new. Returns how to stop.
 */
export function startSync(userId: string): () => void {
  const current = engineFor(userId);
  const push = () => void current.push().catch(() => undefined);
  const onReturn = () => {
    if (document.visibilityState !== 'visible') return;
    push();
    pullIfDue();
  };
  const unsubscribe = subscribeConnectivity(() => {
    if (!isOnline()) return;
    push();
    void pullChanges();
  });
  document.addEventListener('visibilitychange', onReturn);
  window.addEventListener('focus', onReturn);
  // What is on screen comes first.
  const cancelFirstPull = scheduleIdle(() => void pullChanges());
  void current
    .reload()
    .catch(() => undefined)
    .then(push);

  return () => {
    unsubscribe();
    cancelFirstPull();
    document.removeEventListener('visibilitychange', onReturn);
    window.removeEventListener('focus', onReturn);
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
  const { tier, change, generation } = input;
  const text = change.kind === 'create' ? change.note : change.kind === 'content' ? change.text : {};
  // The last line of defence for what these tiers promise.
  if (tier !== 'notes' && (text.content !== undefined || (text.encryptedBody && generation === undefined))) {
    throw new Error('UNSEALED_TEXT');
  }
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
export const recreateNote = (queue: NoteQueue, opId: string): Promise<void> => activeEngine().recreate(queue, opId);
export async function discardChange(queue: NoteQueue, opId: string): Promise<void> {
  await activeEngine().discard(queue, opId);
  await dropUnusedKeys(queue.userId);
}

/** Everything unsent of this account, or of some tiers, for good. The copy goes too, and is fetched again if there is a use for it. */
export async function forgetChanges(userId: string, tiers?: readonly Tier[]): Promise<void> {
  await replica.clear(userId);
  if (engine?.userId === userId) await engine.clear(tiers);
  else await outbox.clear(userId, tiers);
}

// ─── After a key change ──────────────────────────────────────────────────────

const isOutdated = ({ problem }: NoteQueue['ops'][number]) => problem?.reason === 'outdated';

/**
 * Before this device drops the old keys' material: keeps it for as long as there
 * are changes only it can open. It takes the old passphrase as well.
 */
export async function keepKeysForChanges(userId: string, material: StoredMaterial | null): Promise<void> {
  if (!material) return;
  const generations = (await outbox.all(userId)).flatMap((queue) =>
    queue.tier === 'notes'
      ? []
      : everyOp(queue).flatMap((op) => {
          const text = op.kind === 'create' ? op.note : op.kind === 'content' ? op.text : null;
          return text?.encryptedBody ? [op.problem?.generation ?? queue.generation ?? 0] : [];
        }),
  );
  if (generations.length === 0) return;
  const generation = Math.max(...generations);
  if (!(await outbox.oldKeys(userId, generation))) await outbox.keepOldKeys({ userId, generation, material });
}

/**
 * When a session has ended. What an account allowed this device to keep stays as
 * long as its unsent changes do: the session may have ended because another
 * device is replacing the keys, and then nothing else opens them.
 */
export async function clearMaterialAfterSignOut(): Promise<void> {
  await clearAllStoredMaterial(await outbox.sealedOwners().catch(() => []));
}

export const oldKeysFor = (userId: string, generation: number) => outbox.oldKeys(userId, generation);

/** Replaces an outdated text by the same one under the current keys. */
export async function rewriteChange(queue: NoteQueue, opId: string, text: NoteText): Promise<void> {
  await activeEngine().rewrite(queue, opId, text);
  await dropUnusedKeys(queue.userId);
}

async function dropUnusedKeys(userId: string): Promise<void> {
  const left = (await outbox.all(userId)).some((queue) => everyOp(queue).some(isOutdated));
  if (!left) await outbox.dropOldKeys(userId);
}
