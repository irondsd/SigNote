import { activeAccountScope } from '@/lib/accountScope';
import { clearAllStoredMaterial, type StoredMaterial } from '@/lib/encryptionMaterialStore';
import { isOnline, subscribeConnectivity } from '@/lib/connectivity';
import { requestPersistentStorage } from '@/lib/otpStore';
import { scheduleIdle } from '@/lib/scheduleIdle';
import { TIERS, type ClientTag, type Tier } from '@/lib/tiers';
import { trpcClient } from '@/lib/trpcClient';
import { extractFileIds } from '@/lib/fileIds';
import { getQueryClient } from '@/utils/getQueryClient';
import { forgetOtpChanges, loadOtpChanges, pendingOtp } from '@/lib/otp/pending';
import { createSync, type AddInput, type SyncDeps, type SyncEngine, type TabMessage } from './engine';
import { createPuller, type Puller } from './pull';
import { knownNote, showAnswer, showTagAnswer, tagListKey } from './queryLists';
import { everyOp } from './queue';
import { recentDays, setRecentOnly } from './recentDays';
import { files, forgetCopy, outbox, replica, SYNC_NAME as NAME } from './stores';
import { filesIn, filesNotSettled, sendFilesOf } from './uploads';
import { filesInHistories, keepRecentHistories } from './histories';
import { sendOp, sendTagOp } from './transport';
import { vaultGeneration } from './sealed';
import { tellUser } from './notices';
import { isNoteQueue, type NoteQueue, type NoteText, type Row, type TagChange, type TagQueue } from './types';

/** The app's one engine: that of the signed-in account. */

/** The least time between two looks at the change feed that nothing in particular calls for. */
const PULL_INTERVAL_MS = 15_000;
const TIDY_INTERVAL_MS = 10 * 60_000;
const OTP_RETRY_MS = 60_000;

const listeners = new Set<() => void>();
let engine: SyncEngine | null = null;
let tidiedAt = 0;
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
    send: (queue, op, missingFiles) => sendOp(trpcClient, queue, op, missingFiles),
    sendTag: (queue, op) => sendTagOp(trpcClient, queue, op),
    files: {
      send: (op) => sendFilesOf(op, { files, userId, generation: vaultGeneration }),
      notSettled: (op) => filesNotSettled(op, files, userId),
      settled: (op) => files.settled(userId, filesIn(op)),
      neededAgain: (op) => files.neededAgain(userId, filesIn(op)),
    },
    exclusively: exclusively(userId),
    isOnline,
    generation: vaultGeneration,
    channel: openChannel(),
    async onEvent(event) {
      const queryClient = getQueryClient();
      if (event.type === 'answered') await showAnswer(queryClient, userId, event);
      if (event.type === 'tagAnswered') await showTagAnswer(queryClient, event);
      if (event.type === 'caughtUp') {
        void pullChanges();
        void queryClient.invalidateQueries({ queryKey: tagListKey });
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
      fetchPage: (request) => trpcClient.sync.pull.query(request),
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
  await tidyUp(userId).catch(() => undefined);
}

/** The attachments that unsent changes mention. */
async function filesWaiting(userId: string): Promise<string[]> {
  return (await outbox.all(userId)).filter(isNoteQueue).flatMap((queue) => everyOp(queue).flatMap(filesIn));
}

/** Forgets attachments added for a text that was given up. Returns the ones nothing here waits to send. */
export async function dropFiles(ids: string[]): Promise<string[]> {
  const { userId } = activeAccountScope();
  if (!userId) return ids;
  const waiting = new Set(await filesWaiting(userId));
  const unused = ids.filter((id) => !waiting.has(id));
  await files.drop(userId, unused);
  return unused;
}

/** What follows from a complete copy, now and then. */
async function tidyUp(userId: string): Promise<void> {
  if (Date.now() - tidiedAt < TIDY_INTERVAL_MS || !(await replica.state(userId))?.complete) return;
  tidiedAt = Date.now();
  const rows = (
    await Promise.all(TIERS.map(async (tier) => (await replica.rows(userId, tier)).map((row) => ({ ...row, tier }))))
  ).flat();
  await sweepFiles(userId, rows);
  await keepRecentHistories(getQueryClient(), userId, rows, () => isActive(userId) && isOnline());
}

/** Forgets the attachments that nothing on this device mentions any more, such as those of a note that destroyed itself. */
async function sweepFiles(userId: string, rows: Row[]): Promise<void> {
  if (!(await files.any(userId))) return;
  const mentioned = new Set([
    ...rows.flatMap(({ content, fileIds }) => [...(fileIds ?? []), ...extractFileIds(content ?? '')]),
    ...filesInHistories(getQueryClient(), userId, extractFileIds),
    ...(await filesWaiting(userId)),
  ]);
  // A Secret or Seal saved before it recorded what it mentions.
  const isUnsure = rows.some(({ encryptedBody, fileIds }) => !!encryptedBody && !fileIds);
  await files.sweep(userId, ({ id, encryption }) => mentioned.has(id) || (isUnsure && !!encryption));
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
  let retry: ReturnType<typeof setTimeout> | undefined;
  const pushOtp = () => {
    clearTimeout(retry);
    pushOtpChanges(userId).catch(() => {
      if (engine === current) retry = setTimeout(pushOtp, OTP_RETRY_MS);
    });
  };
  const push = () => {
    void current.push().catch(() => undefined);
    pushOtp();
  };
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
  void Promise.allSettled([current.reload(), loadOtpChanges(userId)]).then(push);

  return () => {
    unsubscribe();
    cancelFirstPull();
    clearTimeout(retry);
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
const NO_TAGS: readonly TagQueue[] = [];
const NO_ALIASES: ReadonlyMap<string, string> = new Map();
export const pendingQueues = (): readonly NoteQueue[] => engine?.queues() ?? NOTHING;
export const pendingTags = (): readonly TagQueue[] => engine?.tagQueues() ?? NO_TAGS;
/** Whether anything here is nowhere else. */
export const hasUnsentChanges = (): boolean => pendingQueues().length + pendingTags().length + pendingOtp().length > 0;
/** The ids that tags made here go by now, where that is another one. */
export const tagAliases = (): ReadonlyMap<string, string> => engine?.tagAliases() ?? NO_ALIASES;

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
  askForStorage();
}

/** Changes a tag. `tag` is the one the server has, or null for a new one. */
export async function addTagChange(id: string, change: TagChange, tag: ClientTag | null): Promise<void> {
  await activeEngine().addTag(id, change, tag);
  askForStorage();
}

function askForStorage(): void {
  if (askedForStorage || isOnline()) return;
  // Now something is here that is nowhere else.
  askedForStorage = true;
  void requestPersistentStorage();
}

/** Resolves once the server has every change of the note, for work the server does with it. */
export const settleNote = (tier: Tier, noteId: string): Promise<void> => activeEngine().settled(tier, noteId);

export async function pushChanges(): Promise<void> {
  const current = activeEngine();
  await Promise.all([current.push(), pushOtpChanges(current.userId)]);
}

/** Rejects if it did not work. The code for it is only loaded when there is something to send. */
async function pushOtpChanges(userId: string): Promise<void> {
  if (pendingOtp().length === 0 || !isOnline()) return;
  await (await import('@/lib/otp/sync')).pushOtp(userId);
}

export const retryChange = (queue: NoteQueue, opId: string): Promise<void> => activeEngine().retry(queue, opId);
export const recreateNote = (queue: NoteQueue, opId: string): Promise<void> => activeEngine().recreate(queue, opId);
export async function discardChange(queue: NoteQueue, opId: string): Promise<void> {
  await activeEngine().discard(queue, opId);
  await dropUnusedKeys(queue.userId);
}

/** Everything unsent of this account, or of some tiers, for good. The copy goes too, and is fetched again if there is a use for it. */
export async function forgetChanges(userId: string, tiers?: readonly Tier[]): Promise<void> {
  await forgetCopy(userId);
  await files.clear(userId, { encryptedOnly: tiers !== undefined });
  // Whatever goes, the Authenticator goes with it: it hangs on the encryption profile.
  await forgetOtpChanges(userId);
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
  const generations = (await outbox.all(userId)).filter(isNoteQueue).flatMap((queue) =>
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
  const left = (await outbox.all(userId)).some((queue) => isNoteQueue(queue) && everyOp(queue).some(isOutdated));
  if (!left) await outbox.dropOldKeys(userId);
}
