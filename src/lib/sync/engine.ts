import { v7 as uuidv7 } from 'uuid';

import type { Tier } from '@/lib/tiers';
import { classifyFailure } from './classifyFailure';
import type { Outbox } from './outbox';
import {
  addOp,
  block,
  createAsEdit,
  discard,
  markFailed,
  markSent,
  outdate,
  recreate,
  rewrite,
  settle,
  supersede,
  unblock,
  type NewOp,
} from './queue';
import type { Answer, Change, NoteQueue, NoteText, PendingOp, Problem, Row, TextSource } from './types';

/**
 * One account's unsent changes: takes them in, keeps them on disk, and sends
 * them in order. Knows neither React nor the query cache.
 */

const FIRST_RETRY_MS = 2_000;
const MAX_RETRY_MS = 5 * 60_000;
/** A server that fails for this many notes in a row is down, not just failing for one. */
const MAX_BROKEN = 3;

export type SyncEvent =
  /** The server's answer to a change, to be shown before the change disappears from the queue. */
  | { type: 'answered'; tier: Tier; noteId: string; op: PendingOp; answer: Answer; landed?: number }
  /** A change that will not go through without the user. */
  | { type: 'blocked'; tier: Tier; noteId: string; problem: Problem }
  /** Changes were sent, and there is nothing more to send for now. */
  | { type: 'caughtUp' };

export type SyncDeps = {
  userId: string;
  outbox: Outbox;
  send: (queue: NoteRef & { userId: string }, op: PendingOp) => Promise<Answer>;
  /** Runs `work` while no other tab does. */
  exclusively?: (work: () => Promise<void>) => Promise<void>;
  isOnline?: () => boolean;
  /** The account's encryption generation, as far as this device knows. */
  generation?: () => number;
  /** Runs in every tab, before the changes in question leave `queues()`. */
  onEvent?: (event: SyncEvent) => void | Promise<void>;
  /** The account's other tabs. */
  channel?: { post: (message: TabMessage) => void; listen: (listener: (message: TabMessage) => void) => () => void };
};
export type TabMessage = { userId: string; event?: SyncEvent };

export type AddInput = {
  tier: Tier;
  noteId: string;
  change: Change;
  /** The note as the lists have it, in case it has to be shown or created again without them. */
  note?: Row | null;
  from?: TextSource;
  /** For an editor that has to refer to this change before it is stored. */
  id?: string;
  /** The generation of the keys that the text of a Secret or Seal was encrypted with. */
  generation?: number;
};

export class PendingChangesError extends Error {
  constructor() {
    super('PENDING_CHANGES');
    this.name = 'PendingChangesError';
  }
}

export type SyncEngine = ReturnType<typeof createSync>;

type NoteRef = Pick<NoteQueue, 'tier' | 'noteId'>;
type Unsaved = NewOp & NoteRef & { note: Row | null; generation?: number };

const isOf =
  ({ tier, noteId }: NoteRef) =>
  (other: NoteRef) =>
    other.tier === tier && other.noteId === noteId;

const nothing: readonly NoteQueue[] = [];

export function createSync({
  userId,
  outbox,
  send,
  exclusively = (work) => work(),
  isOnline = () => true,
  generation = () => 0,
  onEvent,
  channel,
}: SyncDeps) {
  const listeners = new Set<() => void>();
  /** What editors opened before an answer came still refer to. */
  const landed = new Map<string, number>();
  const landedAs = (opId: string) => landed.get(opId);
  let onDisk: readonly NoteQueue[] = nothing;
  /** Shown at once; the disk takes a moment longer. */
  let unsaved: Unsaved[] = [];
  let shown: readonly NoteQueue[] = nothing;
  let stopped = false;
  let reads = 0;
  let lastRead = 0;

  const take = (queue: NoteQueue, { note, generation: madeWith, ...op }: Unsaved): NoteQueue => {
    const current = supersede(queue.ops.length === 0 ? { ...queue, confirmed: note } : queue, generation());
    const next = addOp(current, op, landedAs);
    const isOutdated = op.tier !== 'notes' && madeWith !== undefined && madeWith !== current.generation;
    return isOutdated ? outdate(next, op.id, madeWith) : next;
  };

  const publish = () => {
    let next = onDisk;
    for (const op of unsaved) {
      const { tier, noteId } = op;
      const queue = next.find(isOf(op)) ?? { userId, tier, noteId, confirmed: null, ops: [] };
      next = [...next.filter((other) => other !== queue), take(queue, op)].filter(({ ops }) => ops.length > 0);
    }
    if (next.length === 0) next = nothing;
    if (next === shown) return;
    shown = next;
    for (const listener of [...listeners]) listener();
  };

  /** `saved` is known to be in what is read, and leaves `unsaved` in the same moment. */
  const reload = async (saved?: Unsaved) => {
    const read = ++reads;
    const rows = await outbox.all(userId);
    if (saved) unsaved = unsaved.filter((op) => op !== saved);
    // Reads can overtake each other; an older one must not bring anything back.
    if (read > lastRead) {
      lastRead = read;
      onDisk = rows;
    }
    publish();
  };

  const hear = async (event: SyncEvent) => {
    if (event.type === 'answered' && event.landed !== undefined) landed.set(event.op.id, event.landed);
    // Whatever goes wrong with showing it, the change itself has been dealt with.
    await Promise.resolve(onEvent?.(event)).catch(() => undefined);
  };
  const tell = async (event: SyncEvent) => {
    await hear(event);
    channel?.post({ userId, event });
  };

  const stopListening = channel?.listen((message) => {
    if (message.userId !== userId || stopped) return;
    void (async () => {
      if (message.event) await hear(message.event);
      await reload();
    })().catch(() => undefined);
  });

  // ─── Sending ───────────────────────────────────────────────────────────────

  let retryDelay = FIRST_RETRY_MS;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const retryLater = () => {
    clearTimeout(retry);
    if (stopped) return;
    retry = setTimeout(() => void push().catch(() => undefined), retryDelay);
    retryDelay = Math.min(retryDelay * 2, MAX_RETRY_MS);
  };

  /** Sends what can be sent. Returns whether to try again later. */
  const sendAll = async (): Promise<boolean> => {
    const skipped: NoteRef[] = [];
    let answered = false;
    let tryAgain = false;

    while (!stopped) {
      const [queue] = (await outbox.all(userId))
        .filter((queue) => queue.ops[0].state !== 'blocked' && !skipped.some(isOf(queue)))
        .sort((a, b) => (a.ops[0].order < b.ops[0].order ? -1 : 1));
      // Whoever says that it is offline also says when it is back.
      if (!queue || stopped || !isOnline()) break;

      const { tier, noteId } = queue;
      const marked = await outbox.update(queue, (now) => markSent(supersede(now, generation()), queue.ops[0].id));
      const [op] = marked.ops;
      if (op?.problem?.reason === 'outdated') await tell({ type: 'blocked', tier, noteId, problem: op.problem });
      // Altered by another tab in between, or outdated.
      if (op?.state !== 'sent') continue;
      // Someone else may be signed in by now.
      if (stopped) break;
      // Or the keys have been replaced, and the request would claim to know the new ones.
      if (tier !== 'notes' && marked.generation !== generation()) continue;

      let answer: Answer;
      try {
        answer = await send(queue, op);
      } catch (error) {
        const failure = classifyFailure(error);
        if (failure === 'exists' && op.kind === 'create') {
          await outbox.update(queue, (now) => createAsEdit(now, op.id, uuidv7));
        } else if (failure === 'exists' || failure === 'refused') {
          const problem: Problem = { reason: 'refused', message: (error as Error).message };
          await outbox.update(queue, (now) => block(now, op.id, problem));
          await tell({ type: 'blocked', tier, noteId, problem });
        } else {
          await outbox.update(queue, (now) => markFailed(now, op.id));
          tryAgain = failure !== 'stop';
          skipped.push(queue);
        }
        await reload();
        channel?.post({ userId });
        if (failure === 'broken' && skipped.length < MAX_BROKEN) continue;
        if (failure === 'exists' || failure === 'refused') continue;
        break;
      }

      answered = true;
      retryDelay = FIRST_RETRY_MS;
      await takeIn(queue, op, answer);
    }

    // A tab that was asleep may have missed what the others said.
    await reload();
    if (answered) await tell({ type: 'caughtUp' });
    return tryAgain;
  };

  const takeIn = async (queue: NoteQueue, op: PendingOp, answer: Answer) => {
    const { tier, noteId } = queue;
    let result = settle(queue, op.id, answer, uuidv7);
    const take = (now: NoteQueue) => {
      result = settle(now, op.id, answer, uuidv7);
      return result.queue;
    };
    await outbox.update(queue, take, answer);
    await tell({ type: 'answered', tier, noteId, op, answer, landed: result.landed });
    const [next] = result.queue.ops;
    if (answer.outcome === 'gone' && next?.problem)
      await tell({ type: 'blocked', tier, noteId, problem: next.problem });
    await reload();
  };

  let running: Promise<void> | null = null;
  let again = false;

  /** Resolves when everything that was waiting when it was called has been tried. */
  const push = (): Promise<void> => {
    again = true;
    running ??= (async () => {
      try {
        while (again && !stopped) {
          again = false;
          clearTimeout(retry);
          await exclusively(async () => {
            if (await sendAll()) retryLater();
          });
        }
      } finally {
        running = null;
      }
    })();
    return running;
  };

  // ─── Taking in ─────────────────────────────────────────────────────────────

  /**
   * Resolves once the change is safe: on disk, or, where the disk refuses, with
   * the server. Rejects if it is in neither place, and then it is not shown either.
   */
  const add = async ({ note = null, id = uuidv7(), ...input }: AddInput): Promise<void> => {
    const { tier, noteId } = input;
    const op: Unsaved = { ...input, id, editedAt: new Date().toISOString(), note: unmarked(note) };
    unsaved = [...unsaved, op];
    publish();
    try {
      await outbox.update({ userId, tier, noteId }, (queue) => take(queue, op));
    } catch (error) {
      try {
        await sendDirectly(op);
      } catch {
        throw error;
      } finally {
        unsaved = unsaved.filter((other) => other !== op);
        publish();
      }
      return;
    }
    await reload(op).catch(() => undefined);
    channel?.post({ userId });
    void push().catch(() => undefined);
  };

  const sendDirectly = async (unsavedOp: Unsaved) => {
    const { tier, noteId } = unsavedOp;
    const queue = take({ userId, tier, noteId, confirmed: null, ops: [] }, unsavedOp);
    const [op] = queue.ops;
    if (!op || op.state === 'blocked' || !isOnline()) throw new PendingChangesError();
    const answer = await send(queue, op);
    if (answer.outcome === 'gone') throw new PendingChangesError();
    await tell({ type: 'answered', tier, noteId, op, answer, landed: settle(queue, op.id, answer, uuidv7).landed });
  };

  const alter = async (note: NoteRef, change: (queue: NoteQueue) => NoteQueue) => {
    await outbox.update({ userId, tier: note.tier, noteId: note.noteId }, change);
    await reload();
    channel?.post({ userId });
  };

  return {
    userId,
    add,
    push,
    reload: () => reload(),
    queues: () => shown,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    /** Tries a blocked change once more. */
    async retry(note: NoteRef, opId: string): Promise<void> {
      await alter(note, (queue) => unblock(queue, opId));
      await push();
    },
    /** Creates a note anew that the server does not know any more. */
    async recreate(note: NoteRef, opId: string): Promise<void> {
      await alter(note, (queue) => recreate(queue, opId, uuidv7));
      await push();
    },
    /** Replaces a text that was encrypted with earlier keys. */
    async rewrite(note: NoteRef, opId: string, text: NoteText): Promise<void> {
      await alter(note, (queue) => rewrite(supersede(queue, generation()), opId, text));
      await push();
    },
    /** Gives up a change that has certainly not been applied. */
    discard: (note: NoteRef, opId: string) => alter(note, (queue) => discard(queue, opId)),

    /** Resolves once the server has everything about this note, and rejects if that does not work now. */
    async settled(tier: Tier, noteId: string): Promise<void> {
      const waiting = async () =>
        unsaved.some(isOf({ tier, noteId })) || (await outbox.all(userId)).some(isOf({ tier, noteId }));
      if (!(await waiting())) return;
      await push();
      if (await waiting()) throw new PendingChangesError();
    },

    /** Forgets everything unsent, or that of some tiers. */
    async clear(tiers?: readonly Tier[]): Promise<void> {
      unsaved = unsaved.filter(({ tier }) => tiers && !tiers.includes(tier));
      await outbox.clear(userId, tiers);
      await reload();
      channel?.post({ userId });
    },

    /** Stops sending. What is on disk stays there. */
    stop(): void {
      stopped = true;
      clearTimeout(retry);
      stopListening?.();
    },
  };
}

/** Without what is only true of this device. */
function unmarked(note: Row | null): Row | null {
  if (!note) return null;
  const { pending: _pending, textOp: _textOp, ...row } = note;
  return row;
}
