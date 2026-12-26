import { MAX_VERSIONS, VERSION_COMPRESSION_WINDOW_MS } from '@/config/constants';
import type { Tier } from '@/lib/tiers';
import type { EncryptedPayload } from '@/types/crypto';
import { applyOps } from './applyPending';
import type { NoteQueue, PendingOp, Row } from './types';

/** A version of any tier, as lists show it. */
export type VersionRow = {
  _id: string;
  title: string;
  createdAt: string;
  content?: string;
  encryptedBody?: EncryptedPayload | null;
  fileIds?: string[] | null;
};

const UNSENT = 'unsent:';
/** Whether the server does not have this version yet. It cannot be deleted there, then. */
export const isUnsentVersion = ({ _id }: { _id: string }) => _id.startsWith(UNSENT);

/**
 * A note's history, oldest first, as it will be once the server has the note's
 * unsent changes. `versions` is what the server has; without it only the history
 * of a note made on this device is known.
 *
 * What becomes a version must agree with `edit` in `src/db/tier.ts`.
 */
export function withPendingHistory<V extends VersionRow>(
  versions: V[] | undefined,
  queue: NoteQueue | undefined,
): V[] | undefined {
  if (!queue) return versions;
  const { confirmed, ops, noteId, tier } = queue;
  if (!versions && confirmed) return undefined;
  const dropped = new Set(ops.map((op) => (op.kind === 'dropVersion' ? op.versionId : undefined)));
  const history = (versions ?? []).filter(({ _id }) => !dropped.has(_id));

  let head = confirmed;
  for (const op of ops) {
    const next = applyOps(head, [op], noteId);
    if (head && next && head !== next && op.kind === 'content' && isReplaced(head, op, history.length > 0)) {
      const version = versionOf(tier, head, op);
      // The answer has come, and the change is about to leave the queue.
      const isKnown = history.some(
        ({ createdAt, title }) => createdAt === version.createdAt && title === version.title,
      );
      if (!isKnown) history.push(version as V);
    }
    head = next;
  }
  return history.slice(-MAX_VERSIONS);
}

function isReplaced(head: Row, op: Extract<PendingOp, { kind: 'content' }>, hasHistory: boolean): boolean {
  // Unreadable, and the server has it in another form.
  if (head.outdated !== undefined) return false;
  const { title = head.title, content = head.content, encryptedBody = head.encryptedBody } = op.text;
  if (title === head.title && content === head.content && encryptedBody === head.encryptedBody) return false;
  const stoodFor = new Date(op.editedAt).getTime() - new Date(head.updatedAt).getTime();
  return !!op.keepReplaced || !hasHistory || stoodFor >= VERSION_COMPRESSION_WINDOW_MS;
}

const versionOf = (
  tier: Tier,
  { title, content, encryptedBody, fileIds, updatedAt }: Row,
  op: PendingOp,
): VersionRow => ({
  _id: `${UNSENT}${op.id}`,
  title,
  createdAt: updatedAt,
  fileIds,
  ...(tier === 'notes' ? { content: content ?? '' } : { encryptedBody: encryptedBody ?? null }),
});
