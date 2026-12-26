import type { NoteColor, NotePattern } from '@/config/noteStyles';
import type { trpcClient } from '@/lib/trpcClient';
import type { ClientTag, Tier } from '@/lib/tiers';
import type { Answer, NoteQueue, PendingOp, TagOp, TagQueue } from './types';

/** Long, because giving up on a large note over a slow connection would mean never sending it. */
const ANSWER_TIMEOUT_MS = 60_000;

type Api = Pick<typeof trpcClient, Tier>;

/** Sends one change to the procedure it belongs to. */
export async function sendOp(
  api: Api,
  { userId, tier, noteId: id }: Pick<NoteQueue, 'userId' | 'tier' | 'noteId'>,
  change: PendingOp,
  missingFiles: string[] = [],
): Promise<Answer> {
  const signal = AbortSignal.timeout(ANSWER_TIMEOUT_MS);
  const op = {
    id: change.id,
    editedAt: change.editedAt,
    sentAt: new Date().toISOString(),
    account: userId,
    ...(missingFiles.length > 0 && { files: missingFiles }),
  };
  // The next change is only sent after the one it is based on was answered, which sets the number.
  const contentOp = { ...op, baseContentRev: typeof change.base === 'number' ? change.base : 0 };
  // The tiers' procedures differ only in the body they take, and the queue holds what the tier's editor made.
  const notes = api[tier] as Api['notes'];

  const send = (): Promise<unknown> => {
    switch (change.kind) {
      case 'create': {
        const { color, pattern, position: _position, ...note } = change.note;
        const style = { color: color as NoteColor | null, pattern: pattern as NotePattern | null };
        return notes.create.mutate({ id, ...note, ...style, op }, { signal });
      }
      case 'content':
        return notes.update.mutate(
          { id, ...change.text, op: { ...contentOp, keepReplaced: change.keepReplaced } },
          { signal },
        );
      case 'dropVersion':
        return notes.versions.delete.mutate({ id, versionId: change.versionId, op }, { signal });
      case 'delete':
        return notes.delete.mutate({ id, op: contentOp }, { signal });
      case 'restore':
        return notes.restore.mutate({ id, op }, { signal });
      case 'archived':
        return notes.setArchived.mutate({ id, archived: change.archived, op }, { signal });
      case 'snooze':
        return notes.setSnooze.mutate({ id, until: change.until, op }, { signal });
      case 'color':
        return notes.setColor.mutate({ id, color: change.color as NoteColor | null, op }, { signal });
      case 'pattern':
        return notes.setPattern.mutate({ id, pattern: change.pattern as NotePattern | null, op }, { signal });
      case 'tags':
        return notes.setTags.mutate({ id, tags: change.tags, op }, { signal });
      case 'position':
        return notes.setPosition.mutate({ id, position: change.position, op }, { signal });
      case 'meta':
        return notes.setMeta.mutate({ id, ...change.meta, op }, { signal });
    }
  };
  // With an `op` every mutation answers like this, which the procedures' types leave out.
  return (await send()) as Answer;
}

/** Sends one change of a tag. Resolves to the tag as it is now, or null if there is none. */
export async function sendTagOp(
  api: Pick<typeof trpcClient, 'tags'>,
  { userId, noteId: id, confirmed }: Pick<TagQueue, 'userId' | 'noteId' | 'confirmed'>,
  change: TagOp,
): Promise<ClientTag | null> {
  const signal = AbortSignal.timeout(ANSWER_TIMEOUT_MS);
  const op = { id: change.id, editedAt: change.editedAt, sentAt: new Date().toISOString(), account: userId };
  switch (change.kind) {
    case 'create':
      return api.tags.create.mutate({ id, name: change.name, color: change.color, op }, { signal });
    case 'update':
      return api.tags.update.mutate({ id, ...change.patch, base: confirmed?.updatedAt, op }, { signal });
    case 'delete':
      await api.tags.delete.mutate({ id, op }, { signal });
      return null;
  }
}
