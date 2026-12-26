import type { ClientTag } from '@/lib/tiers';
import type { AnyQueue, NoteQueue, PendingOp, TagChange, TagOp, TagQueue } from './types';

/**
 * What happens to the unsent changes of one tag, as `queue.ts` has it for a
 * note's. Much simpler: a tag has no text to lose, so the later change wins.
 */

const isUnsent = (op: TagOp | undefined) => op?.state === 'queued';

export type NewTagOp = { change: TagChange; id: string; editedAt: string };

export function addTagOp(queue: TagQueue, { change, id, editedAt }: NewTagOp): TagQueue {
  const { ops } = queue;
  if (ops.some((op) => op.id === id)) return queue;
  const [first] = ops;
  const last = ops.at(-1);
  const op: TagOp = { ...change, id, order: id, editedAt, state: 'queued', failures: 0 };
  const withOps = (next: TagOp[]) => ({ ...queue, ops: next });

  if (change.kind === 'delete') {
    // The server never hears of a tag that came and went on this device.
    return withOps(first?.kind === 'create' && isUnsent(first) ? [] : [...ops.filter((other) => !isUnsent(other)), op]);
  }
  if (change.kind === 'update' && last && isUnsent(last)) {
    if (last.kind === 'create') return withOps([{ ...last, ...change.patch, editedAt }]);
    if (last.kind === 'update') {
      return withOps([...ops.slice(0, -1), { ...last, editedAt, patch: { ...last.patch, ...change.patch } }]);
    }
  }
  return withOps([...ops, op]);
}

export function applyTagOps(tag: ClientTag | null, ops: TagOp[], id: string): ClientTag | null {
  return ops.reduce<ClientTag | null>((current, op) => {
    if (op.kind === 'delete') return null;
    if (op.kind === 'update') return current && { ...current, ...op.patch };
    return current ?? { _id: id, name: op.name, color: op.color, createdAt: op.editedAt };
  }, tag);
}

/** The account's tags with what the server has not heard of. A tag just made is the one used last, so it goes first. */
export function layTagsOver(tags: ClientTag[], queues: readonly TagQueue[]): ClientTag[] {
  if (queues.length === 0) return tags;
  const pending = new Map(queues.map((queue) => [queue.noteId, queue]));
  const listed = tags.flatMap((tag) => {
    const queue = pending.get(tag._id);
    if (!queue) return [tag];
    pending.delete(tag._id);
    return applyTagOps(tag, queue.ops, tag._id) ?? [];
  });
  const added = [...pending.values()].flatMap(
    ({ confirmed, ops, noteId }) => applyTagOps(confirmed, ops, noteId) ?? [],
  );
  return [...added.reverse(), ...listed];
}

/**
 * Takes in the server's answer to an operation. `tag` may have another id than
 * the one asked for: there was one of that name already, and the two become one.
 */
export function settleTag(queue: TagQueue, opId: string, tag: ClientTag | null): TagQueue {
  const op = queue.ops.find(({ id }) => id === opId);
  if (!op) return queue;
  const left = queue.ops.filter((other) => other !== op);
  if (!tag) return { ...queue, confirmed: null, ops: [] };
  const isOther = tag._id !== queue.noteId;
  return {
    ...queue,
    noteId: tag._id,
    confirmed: tag,
    // Deleting the tag made here is no wish to delete the one that was there before.
    ops: isOther && left.some(({ kind }) => kind === 'delete') ? [] : left,
  };
}

/** Without a change the server refuses. Without its creation there is no tag. */
export function dropTagOp(queue: TagQueue, opId: string): TagQueue {
  const op = queue.ops.find(({ id }) => id === opId);
  return { ...queue, ops: op?.kind === 'create' ? [] : queue.ops.filter((other) => other !== op) };
}

export const tagsIn = (op: PendingOp): string[] =>
  op.kind === 'create' ? op.note.tags : op.kind === 'tags' ? op.tags : [];

/** The changes of a note with some tags' ids replaced. */
export function replaceTagIds(queue: NoteQueue, became: ReadonlyMap<string, string>): NoteQueue {
  const current = (ids: string[]) => [...new Set(ids.map((id) => became.get(id) ?? id))];
  if (!queue.ops.some((op) => tagsIn(op).some((id) => became.has(id)))) return queue;
  return {
    ...queue,
    ops: queue.ops.map((op) => {
      if (op.kind === 'tags') return { ...op, tags: current(op.tags) };
      return op.kind === 'create' ? { ...op, note: { ...op.note, tags: current(op.note.tags) } } : op;
    }),
  };
}

/**
 * What to send next: the oldest change first, but a new tag before a note that
 * has it. The server drops ids from a note that it does not know.
 */
export function nextToSend(all: AnyQueue[], isSkipped: (queue: AnyQueue) => boolean): AnyQueue | undefined {
  const waiting = all
    .filter((queue) => queue.ops[0].state !== 'blocked' && !isSkipped(queue))
    .sort((a, b) => (a.ops[0].order < b.ops[0].order ? -1 : 1));
  const newTags = new Map(
    all.flatMap((queue) => (queue.tier === 'tags' && queue.ops[0].kind === 'create' ? [[queue.noteId, queue]] : [])),
  );
  for (const queue of waiting) {
    if (queue.tier === 'tags') return queue;
    const needed = tagsIn(queue.ops[0]).flatMap((id) => newTags.get(id) ?? []);
    if (needed.length === 0) return queue;
    const tag = needed.find((other) => !isSkipped(other));
    if (tag) return tag;
    // Its tag could not be sent, so it waits as well.
  }
  return undefined;
}
