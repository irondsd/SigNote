import { applyOps } from './applyPending';
import type { Answer, Base, Change, NoteQueue, NoteText, PendingOp, Problem, Row, TextSource } from './types';

/**
 * What happens to the unsent changes of one note: when another is made, and when
 * the server has answered. Pure functions, run inside one storage transaction.
 */

type Kind = Change['kind'];
type OpOf<K extends Kind> = Extract<PendingOp, { kind: K }>;

/** The server has not applied it, so it can still be altered or dropped. */
const isOpen = (op: PendingOp) => op.state !== 'sent';
const isUnsentCreate = (op: PendingOp | undefined): op is OpOf<'create'> => op?.kind === 'create' && isOpen(op);

/** Takes an operation out. What was based on its text is then based on `base`. */
function without(ops: PendingOp[], op: PendingOp, base: Base): PendingOp[] {
  return ops
    .filter(({ id }) => id !== op.id)
    .map((other) => (typeof other.base === 'object' && other.base.after === op.id ? { ...other, base } : other));
}

const withOps = (queue: NoteQueue, ops: PendingOp[]): NoteQueue => ({ ...queue, ops });

export type NewOp = {
  change: Change;
  id: string;
  editedAt: string;
  /** For `content` and `delete`: the text the user had in front of them. */
  from?: TextSource;
};

/** The same place is written by both, so only the later matters. */
const SAME_SLOT: Partial<Record<Kind, Kind[]>> = {
  archived: ['archived', 'snooze'],
  snooze: ['archived', 'snooze'],
  color: ['color'],
  pattern: ['pattern'],
  tags: ['tags'],
  position: ['position'],
  meta: ['meta'],
};

/**
 * Adds a change, merged with what is waiting already.
 *
 * `landed` knows the `contentRev` that changes answered earlier resulted in, for
 * an editor that has been open since before.
 */
export function addOp(
  queue: NoteQueue,
  { change, id, editedAt, from = {} }: NewOp,
  landed: (opId: string) => number | undefined = () => undefined,
): NoteQueue {
  const { ops } = queue;
  if (ops.some((op) => op.id === id)) return queue;

  const baseIn = (current: PendingOp[]): Base => {
    if (from.textOp && current.some((op) => op.id === from.textOp)) return { after: from.textOp };
    // Not knowing is safe: the server then treats it as a conflict and keeps both texts.
    return (from.textOp ? landed(from.textOp) : undefined) ?? from.contentRev ?? 0;
  };
  const op = { ...change, id, order: id, editedAt, state: 'queued' as const, failures: 0 };
  const [first] = ops;
  const last = ops.at(-1);

  switch (change.kind) {
    case 'delete': {
      // The server never hears of a note that came and went on this device.
      if (isUnsentCreate(first)) return withOps(queue, []);
      if (last?.kind === 'restore' && isOpen(last)) return withOps(queue, ops.slice(0, -1));
      const wanted = ops.filter((other) => other.state !== 'blocked');
      const blocked = ops.find((other) => other.id === from.textOp && other.state === 'blocked');
      const base = blocked && typeof blocked.base === 'number' ? blocked.base : baseIn(wanted);
      return withOps(queue, [...wanted, { ...op, ...change, base }]);
    }
    case 'restore':
      if (last?.kind === 'delete' && isOpen(last)) return withOps(queue, ops.slice(0, -1));
      break;
    case 'content': {
      if (isUnsentCreate(first) && from.textOp === first.id) {
        const note = { ...first.note, ...change.text };
        return withOps(queue, [{ ...first, id, editedAt, note, state: 'queued', problem: undefined }, ...ops.slice(1)]);
      }
      // Only what this very editor wrote is replaced. Another tab's text stays, and is sent as well.
      const index = ops.findIndex((other) => other.id === from.textOp);
      const own = ops[index];
      const overtaken = ops.slice(index + 1).some(({ kind }) => kind === 'delete' || kind === 'restore');
      if (own?.kind === 'content' && isOpen(own) && !overtaken) {
        const replaced = { ...op, order: own.order, base: own.base, kind: change.kind };
        return withOps(queue, [
          ...without(ops, own, own.base ?? 0),
          { ...replaced, text: { ...own.text, ...change.text } },
        ]);
      }
      return withOps(queue, [...ops, { ...op, ...change, base: baseIn(ops) }]);
    }
    case 'color':
    case 'pattern':
    case 'tags': {
      if (!isUnsentCreate(first)) break;
      const { kind: _kind, ...value } = change;
      return withOps(queue, [{ ...first, note: { ...first.note, ...value } }, ...ops.slice(1)]);
    }
  }

  const slot = SAME_SLOT[change.kind] ?? [];
  const replaced = ops.find((other) => slot.includes(other.kind) && isOpen(other));
  const merged =
    change.kind === 'meta' && replaced?.kind === 'meta'
      ? { ...change, meta: { ...replaced.meta, ...change.meta } }
      : change;
  return withOps(queue, [
    ...ops.filter((other) => other !== replaced),
    { ...op, ...merged, ...(replaced && { order: replaced.order }) },
  ]);
}

const updateOp = (queue: NoteQueue, opId: string, patch: Partial<Pick<PendingOp, 'state' | 'failures' | 'problem'>>) =>
  withOps(
    queue,
    queue.ops.map((op) => (op.id === opId ? { ...op, ...patch } : op)),
  );

export const markSent = (queue: NoteQueue, opId: string) => updateOp(queue, opId, { state: 'sent' });

/** No usable answer: it may or may not have been applied, and is sent again as it is. */
export const markFailed = (queue: NoteQueue, opId: string) =>
  updateOp(queue, opId, { failures: (queue.ops.find((op) => op.id === opId)?.failures ?? 0) + 1 });

export const block = (queue: NoteQueue, opId: string, problem: Problem) =>
  updateOp(queue, opId, { state: 'blocked', problem });

/** The user wants it tried again. */
export const unblock = (queue: NoteQueue, opId: string) =>
  updateOp(queue, opId, { state: 'queued', problem: undefined, failures: 0 });

/** The user gives a change up. Without its creation, a note's other changes have nothing to apply to. */
export function discard(queue: NoteQueue, opId: string): NoteQueue {
  const op = queue.ops.find(({ id }) => id === opId);
  if (!op) return queue;
  return withOps(queue, op.kind === 'create' ? [] : without(queue.ops, op, op.base ?? 0));
}

const TEXT_FIELDS = ['title', 'content', 'encryptedBody', 'wrappedNoteKey', 'fileIds'] as const;

const textOf = (row: NoteText): NoteText =>
  Object.fromEntries(TEXT_FIELDS.flatMap((field) => (row[field] === undefined ? [] : [[field, row[field]]])));

/** Whether the note holds the text that was sent. Its attachments may have been recorded differently. */
const holds = (note: Row, { fileIds: _fileIds, ...sent }: NoteText) =>
  Object.entries(sent).every(
    ([field, value]) => JSON.stringify(note[field as keyof NoteText]) === JSON.stringify(value),
  );

/** What the user's next edit of this text is based on. */
function baseAfter(op: OpOf<'content' | 'create'>, note: Row | null): number {
  const sent = textOf(op.kind === 'content' ? op.text : op.note);
  // If something else stands there, this device has not shown it. The next edit
  // must then conflict with it, not silently replace it.
  if (note && holds(note, sent)) return note.contentRev ?? 0;
  return typeof op.base === 'number' ? op.base : 0;
}

export type Settled = {
  queue: NoteQueue;
  /** For `content` and `create`: what an edit of that text is now based on. */
  landed?: number;
};

/** Takes in the server's answer to an operation. `newId` makes ids for operations that have to be added. */
export function settle(queue: NoteQueue, opId: string, answer: Answer, newId: () => string): Settled {
  const op = queue.ops.find(({ id }) => id === opId);
  if (!op) return { queue };
  if (answer.outcome === 'gone') return { queue: noteGone(queue, op, answer.reason, newId) };

  const landed = op.kind === 'content' || op.kind === 'create' ? baseAfter(op, answer.note) : undefined;
  const ops = without(queue.ops, op, landed ?? op.base ?? 0);
  // A repeated answer has no note if it has been removed since. The next change will be told why.
  const confirmed = answer.note ?? (ops.length > 0 ? applyOps(queue.confirmed, [op], queue.noteId) : null);
  return { queue: { ...queue, confirmed, ops }, landed };
}

/** Makes operations to put in the place of `op`. */
const replacing =
  (op: PendingOp, newId: () => string) =>
  (change: Change, more: Partial<Pick<PendingOp, 'base' | 'editedAt' | 'state' | 'problem'>> = {}): PendingOp => {
    const id = newId();
    return { ...change, id, order: op.order, editedAt: op.editedAt, state: 'queued', failures: 0, ...more };
  };

/** The note is not there any more. Changing a colour does not bring it back; text the user wrote does. */
function noteGone(queue: NoteQueue, op: PendingOp, reason: Answer['reason'], newId: () => string): NoteQueue {
  const { confirmed, ops, noteId } = queue;
  const final = applyOps(confirmed, ops, noteId);
  const isWanted = ops.some(({ kind }) => kind === 'content' || kind === 'create' || kind === 'restore');
  // What destroyed itself stays gone, edits included. That is a promise.
  if (!final || final.deletedAt || !isWanted || reason === 'expired') return { ...queue, confirmed: null, ops: [] };
  const add = replacing(op, newId);

  // More than one text if several tabs edited the note, not knowing of each other.
  const isReplaced = ({ id }: PendingOp) =>
    ops.some(({ kind, base }) => kind === 'content' && typeof base === 'object' && base.after === id);
  const edits = ops.filter((other) => (other.kind === 'content' || other.kind === 'create') && !isReplaced(other));
  const textAfter = (edit?: PendingOp) => textOf(edit ? applyOps(confirmed, [edit], noteId)! : final);

  // Nobody deleted it, as far as the server knows. If it once had the note, everything was erased.
  if (reason === 'moved' || (reason === 'unknown' && confirmed?.contentRev !== undefined)) {
    const problem: Problem = { reason: reason === 'moved' ? 'moved' : 'erased' };
    const keep = (edit?: PendingOp) =>
      add(
        { kind: 'content', text: textAfter(edit) },
        { base: 0, state: 'blocked', problem, editedAt: edit?.editedAt ?? op.editedAt },
      );
    return withOps(queue, edits.length > 0 ? edits.map(keep) : [keep()]);
  }

  const { color, pattern, tags, position, pinned, expiresAt, burnAfterReading, archived, snoozedUntil } = final;
  const [first, ...others] = edits;
  const text = textAfter(first);
  return {
    ...queue,
    confirmed: null,
    ops: [
      add(
        { kind: 'create', note: { ...text, title: text.title ?? '', color, pattern, tags, position } },
        { editedAt: first?.editedAt ?? op.editedAt },
      ),
      ...others.map((edit) => add({ kind: 'content', text: textAfter(edit) }, { base: 0, editedAt: edit.editedAt })),
      ...(archived
        ? [add(snoozedUntil ? { kind: 'snooze', until: snoozedUntil } : { kind: 'archived', archived })]
        : []),
      ...(pinned || expiresAt || burnAfterReading
        ? [add({ kind: 'meta', meta: { pinned, expiresAt, burnAfterReading } })]
        : []),
    ],
  };
}

/**
 * A note that was to be created is there already: another device brought it back
 * first. What this one has becomes an edit of it.
 */
export function createAsEdit(queue: NoteQueue, opId: string, newId: () => string): NoteQueue {
  const op = queue.ops.find(({ id }) => id === opId);
  if (op?.kind !== 'create') return queue;
  const { color, pattern, tags } = op.note;
  const add = replacing(op, newId);
  const edit = add({ kind: 'content', text: textOf(op.note) }, { base: 0 });
  return withOps(queue, [
    edit,
    ...(color ? [add({ kind: 'color', color })] : []),
    ...(pattern ? [add({ kind: 'pattern', pattern })] : []),
    ...(tags.length > 0 ? [add({ kind: 'tags', tags })] : []),
    ...without(queue.ops, op, { after: edit.id }),
  ]);
}
