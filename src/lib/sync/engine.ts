import { v7 as uuidv7 } from 'uuid';

import { FILES_MISSING } from '@/config/fileConstants';
import type { ClientTag, Tier } from '@/lib/tiers';
import { applyOps } from './applyPending';
import { classifyFailure, type Failure } from './classifyFailure';
import type { Outbox } from './outbox';
import {
  addOp,
  block,
  createAsEdit,
  discard,
  markFailed,
  markSent,
  outdate,
  overlooks,
  recreate,
  rewrite,
  settle,
  supersede,
  unblock,
  type NewOp,
} from './queue';
import { addTagOp, dropTagOp, nextToSend } from './tagQueue';
import {
  isNoteQueue,
  isTagQueue,
  type Answer,
  type AnyQueue,
  type Change,
  type NoteQueue,
  type NoteText,
  type PendingOp,
  type Problem,
  type Row,
  type TagChange,
  type TagOp,
  type TagQueue,
  type TextSource,
} from './types';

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
  /** A deletion that was not carried out: the note has a text here that whoever deleted it had not seen. */
  | { type: 'notDeleted'; tier: Tier; noteId: string; title?: string }
  /** What the server has of a tag now, or null. It goes by its own id, which may not be `id`. */
  | { type: 'tagAnswered'; id: string; tag: ClientTag | null }
  /** A change of a tag that the server did not take. It is dropped. */
  | { type: 'tagRefused'; op: TagOp; failure: 'exists' | 'refused' }
  /** Changes were sent, and there is nothing more to send for now. */
  | { type: 'caughtUp' };

export type SyncDeps = {
  userId: string;
  outbox: Outbox;
  /** With `missingFiles` the server is to apply it only if it has those, or has applied it already. */
  send: (queue: NoteRef & { userId: string }, op: PendingOp, missingFiles?: string[]) => Promise<Answer>;
  /** Gets a change's attachments to the server, which has to have them first. */
  files?: {
    send: (op: PendingOp) => Promise<void>;
    /** The ones among them that only this device may have. */
    notSettled: (op: PendingOp) => Promise<string[]>;
    /** A note on the server mentions them now. */
    settled: (op: PendingOp) => Promise<void>;
    /** The server has nothing of the note any more, and is to get it once more. */
    neededAgain: (op: PendingOp) => Promise<void>;
  };
  sendTag?: (queue: Pick<TagQueue, 'userId' | 'noteId' | 'confirmed'>, op: TagOp) => Promise<ClientTag | null>;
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
type AnyRef = Pick<AnyQueue, 'tier' | 'noteId'>;
type UnsavedNote = NewOp & NoteRef & { note: Row | null; generation?: number };
type UnsavedTag = {
  tier: 'tags';
  noteId: string;
  change: TagChange;
  id: string;
  editedAt: string;
  tag: ClientTag | null;
};
type Unsaved = UnsavedNote | UnsavedTag;

const isOf =
  ({ tier, noteId }: AnyRef) =>
  (other: AnyRef) =>
    other.tier === tier && other.noteId === noteId;

const nothing: readonly AnyQueue[] = [];
const noNotes: readonly NoteQueue[] = [];
const noTags: readonly TagQueue[] = [];

export function createSync({
  userId,
  outbox,
  send,
  sendTag = () => Promise.reject(new Error('NO_TAGS')),
  files,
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
  let onDisk: readonly AnyQueue[] = nothing;
  /** Shown at once; the disk takes a moment longer. */
  let unsaved: Unsaved[] = [];
  let shown: readonly AnyQueue[] = nothing;
  let shownNotes = noNotes;
  let shownTags = noTags;
  /** Tags made here that turned out to exist already, by the id they had. */
  let aliases: ReadonlyMap<string, string> = new Map();
  let stopped = false;
  let reads = 0;
  let lastRead = 0;

  const takeTag = (queue: TagQueue, { tag, ...op }: UnsavedTag): TagQueue =>
    addTagOp(queue.ops.length === 0 ? { ...queue, confirmed: tag } : queue, op);

  const take = (queue: NoteQueue, { note, generation: madeWith, ...op }: UnsavedNote): NoteQueue => {
    const now = generation();
    const current = supersede(queue.ops.length === 0 ? { ...queue, confirmed: datedBy(note, now) } : queue, now);
    const next = addOp(current, op, landedAs);
    const isOutdated = op.tier !== 'notes' && madeWith !== undefined && madeWith !== current.generation;
    return isOutdated ? outdate(next, op.id, madeWith) : next;
  };

  const publish = () => {
    let next = onDisk;
    for (const op of unsaved) {
      const blank = { userId, noteId: op.noteId, confirmed: null, ops: [] };
      const queue = next.find(isOf(op));
      const after =
        op.tier === 'tags'
          ? takeTag((queue as TagQueue) ?? { ...blank, tier: op.tier }, op)
          : take((queue as NoteQueue) ?? { ...blank, tier: op.tier }, op);
      next = [...next.filter((other) => other !== queue), after].filter(({ ops }) => ops.length > 0);
    }
    if (next.length === 0) next = nothing;
    if (next === shown) return;
    shown = next;
    // Whoever looks at the one kind is not disturbed by the other.
    const same = <T>(before: readonly T[], after: T[], none: readonly T[]) => {
      if (after.length === 0) return none;
      return after.length === before.length && after.every((queue, index) => queue === before[index]) ? before : after;
    };
    shownNotes = same(shownNotes, next.filter(isNoteQueue), noNotes);
    shownTags = same(shownTags, next.filter(isTagQueue), noTags);
    for (const listener of [...listeners]) listener();
  };

  /** `saved` is known to be in what is read, and leaves `unsaved` in the same moment. */
  const reload = async (saved?: Unsaved) => {
    const read = ++reads;
    const rows = await outbox.all(userId);
    const known = await outbox.tagAliases(userId);
    if (saved) unsaved = unsaved.filter((op) => op !== saved);
    // Reads can overtake each other; an older one must not bring anything back.
    if (read > lastRead) {
      lastRead = read;
      onDisk = rows;
      if (known.length !== aliases.size) aliases = new Map(known.map(({ id, became }) => [id, became]));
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
    const skipped: AnyRef[] = [];
    let answered = false;
    let tryAgain = false;
    /** After a failure: whether to go on with the others. */
    const goOnAfter = (failure: Failure, queue: AnyRef) => {
      tryAgain = failure !== 'stop';
      skipped.push(queue);
      return failure === 'broken' && skipped.length < MAX_BROKEN;
    };

    while (!stopped) {
      const queue = nextToSend(await outbox.all(userId), (queue) => skipped.some(isOf(queue)));
      // Whoever says that it is offline also says when it is back.
      if (!queue || stopped || !isOnline()) break;

      if (isTagQueue(queue)) {
        const failure = await sendNextOfTag(queue);
        if (failure && failure !== 'exists' && failure !== 'refused') {
          if (goOnAfter(failure, queue)) continue;
          break;
        }
        answered = true;
        retryDelay = FIRST_RETRY_MS;
        continue;
      }

      const { tier, noteId } = queue;
      /** Whether to go on with the others. */
      const failed = async (op: PendingOp, error: unknown): Promise<boolean> => {
        const failure = classifyFailure(error);
        if (failure === 'exists' && op.kind === 'create') {
          await outbox.update(queue, (now) => createAsEdit(now, op.id, uuidv7));
        } else if (failure === 'exists' || failure === 'refused') {
          const problem: Problem = { reason: 'refused', message: (error as Error).message };
          await outbox.update(queue, (now) => block(now, op.id, problem));
          await tell({ type: 'blocked', tier, noteId, problem });
        } else {
          await outbox.update(queue, (now) => markFailed(now, op.id));
        }
        await reload();
        channel?.post({ userId });
        return failure === 'exists' || failure === 'refused' || goOnAfter(failure, queue);
      };

      let refusedUpload: unknown;
      try {
        await files?.send(queue.ops[0]);
      } catch (error) {
        refusedUpload = error;
        // The note may be there already, and then a full account must not stop it from being asked about.
        const isRefused = classifyFailure(error) === 'refused';
        if (!isRefused || queue.ops[0].state !== 'sent') {
          if (await failed(queue.ops[0], error)) continue;
          break;
        }
      }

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
        answer = await send(queue, op, refusedUpload ? await files?.notSettled(op) : undefined);
      } catch (error) {
        // It had never arrived. What stands in its way is why its files were refused.
        const isWithoutFiles = refusedUpload && (error as Error).message === FILES_MISSING;
        if (await failed(op, isWithoutFiles ? refusedUpload : error)) continue;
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

  /** Returns why it failed, if so. */
  const sendNextOfTag = async (queue: TagQueue): Promise<Failure | null> => {
    const patch = (opId: string, change: (op: TagOp) => Partial<TagOp>) =>
      outbox.updateTag(queue, (now) => ({
        ...now,
        ops: now.ops.map((op) => (op.id === opId ? ({ ...op, ...change(op) } as TagOp) : op)),
      }));
    const marked = await patch(queue.ops[0].id, () => ({ state: 'sent' }));
    const [op] = marked.ops;
    // Altered by another tab in between, or someone else is signed in by now.
    if (op?.state !== 'sent' || stopped) return null;
    try {
      const tag = await sendTag(queue, op);
      await outbox.settleTag(userId, queue.noteId, op.id, tag);
      await tell({ type: 'tagAnswered', id: queue.noteId, tag });
      await reload();
      return null;
    } catch (error) {
      const failure = classifyFailure(error);
      if (failure === 'exists' || failure === 'refused') {
        await outbox.updateTag(queue, (now) => dropTagOp(now, op.id));
        await tell({ type: 'tagRefused', op, failure });
      } else {
        await patch(op.id, ({ failures }) => ({ failures: failures + 1 }));
      }
      await reload();
      channel?.post({ userId });
      return failure;
    }
  };

  const takeIn = async (queue: NoteQueue, op: PendingOp, answer: Answer) => {
    const { tier, noteId } = queue;
    let result = settle(queue, op.id, answer, uuidv7);
    const take = (now: NoteQueue) => {
      result = settle(now, op.id, answer, uuidv7);
      return result.queue;
    };
    await outbox.update(queue, take, answer);
    if (answer.outcome !== 'gone') await files?.settled(op).catch(() => undefined);
    else for (const left of result.queue.ops) await files?.neededAgain(left).catch(() => undefined);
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
    const op: UnsavedNote = { ...input, id, editedAt: new Date().toISOString(), note: unmarked(note) };
    let kept: NoteQueue | undefined;
    await keep(
      op,
      () =>
        outbox.update({ userId, tier, noteId }, (queue) => {
          kept = op.change.kind === 'delete' && overlooks(queue, op.from) ? queue : undefined;
          return take(queue, op);
        }),
      () => sendDirectly(op),
    );
    if (kept)
      await hear({ type: 'notDeleted', tier, noteId, title: applyOps(kept.confirmed, kept.ops, noteId)?.title });
  };

  /** The same for a tag. `tag` is the tag as it is without the change. */
  const addTag = async (noteId: string, change: TagChange, tag: ClientTag | null): Promise<void> => {
    const editedAt = new Date().toISOString();
    const op: UnsavedTag = { tier: 'tags', noteId: aliases.get(noteId) ?? noteId, change, id: uuidv7(), editedAt, tag };
    await keep(
      op,
      () => outbox.updateTag({ userId, noteId: op.noteId }, (queue) => takeTag(queue, op)),
      async () => {
        const queue = takeTag({ userId, tier: 'tags', noteId: op.noteId, confirmed: null, ops: [] }, op);
        if (!isOnline()) throw new PendingChangesError();
        const known = await sendTag(queue, queue.ops[0]);
        if (known && known._id !== op.noteId) aliases = new Map([...aliases, [op.noteId, known._id]]);
        await tell({ type: 'tagAnswered', id: op.noteId, tag: known });
      },
    );
  };

  const keep = async (op: Unsaved, toDisk: () => Promise<unknown>, toServer: () => Promise<void>): Promise<void> => {
    unsaved = [...unsaved, op];
    publish();
    try {
      await toDisk();
    } catch (error) {
      try {
        await toServer();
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

  const sendDirectly = async (unsavedOp: UnsavedNote) => {
    const { tier, noteId } = unsavedOp;
    const queue = take({ userId, tier, noteId, confirmed: null, ops: [] }, unsavedOp);
    const [op] = queue.ops;
    if (!op || op.state === 'blocked' || !isOnline()) throw new PendingChangesError();
    await files?.send(op);
    const answer = await send(queue, op);
    if (answer.outcome === 'gone') throw new PendingChangesError();
    await files?.settled(op).catch(() => undefined);
    await tell({ type: 'answered', tier, noteId, op, answer, landed: settle(queue, op.id, answer, uuidv7).landed });
  };

  const alter = async (note: NoteRef, change: (queue: NoteQueue) => NoteQueue): Promise<NoteQueue> => {
    const altered = await outbox.update({ userId, tier: note.tier, noteId: note.noteId }, change);
    await reload();
    channel?.post({ userId });
    return altered;
  };

  return {
    userId,
    add,
    addTag,
    push,
    reload: () => reload(),
    /** The notes with unsent changes. */
    queues: () => shownNotes,
    tagQueues: () => shownTags,
    tagAliases: () => aliases,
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
      const { ops } = await alter(note, (queue) => recreate(queue, opId, uuidv7));
      for (const op of ops) await files?.neededAgain(op).catch(() => undefined);
      await push();
    },
    /** Replaces a text that was encrypted with earlier keys. */
    async rewrite(note: NoteRef, opId: string, text: NoteText): Promise<void> {
      await alter(note, (queue) => rewrite(supersede(queue, generation()), opId, text));
      await push();
    },
    /** Gives up a change that has certainly not been applied. */
    async discard(note: NoteRef, opId: string): Promise<void> {
      await alter(note, (queue) => discard(queue, opId));
    },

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
      unsaved = unsaved.filter(({ tier }) => tiers && !(tiers as readonly string[]).includes(tier));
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

/** The keys may have been replaced since the note was shown, as when a deletion is undone. */
function datedBy(note: Row | null, generation: number): Row | null {
  if (note?.keys === undefined) return note;
  const { keys, ...row } = note;
  return keys === generation ? row : { ...row, outdated: keys };
}
