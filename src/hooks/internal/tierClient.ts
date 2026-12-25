import type { NoteColor, NotePattern } from '@/config/noteStyles';
import { trpcClient } from '@/lib/trpcClient';
import type { Tier } from '@/lib/tiers';

/** The metadata a note update may carry, whatever its tier. */
export type CommonUpdate = {
  archived?: boolean;
  /** Sent with `archived`: a date snoozes the note, `null` ends its snooze. */
  snoozedUntil?: string | null;
  deleted?: boolean;
  color?: string | null;
  pattern?: string | null;
  position?: number;
  pinned?: boolean;
  expiresAt?: string | null;
  burnAfterReading?: boolean;
  tags?: string[];
};

/**
 * The cache holds colors and patterns as loose strings. The pickers only ever
 * yield valid ones and the server re-validates, so narrowing here is safe.
 */
export const asStyles = ({ color, pattern }: { color?: string | null; pattern?: string | null }) => ({
  color: color as NoteColor | null | undefined,
  pattern: pattern as NotePattern | null | undefined,
});

/**
 * Maps an update onto the discrete tRPC procedures. The first field present
 * wins, in the order below; the UI only ever changes one thing at a time.
 * Returns the call's promise, or `null` when no metadata field was present, so
 * the caller falls through to the tier's own content `update` (title/body).
 */
export function dispatchCommonUpdate(tier: Tier, id: string, data: CommonUpdate): Promise<unknown> | null {
  const procedures = trpcClient[tier];

  if (typeof data.deleted === 'boolean') {
    return data.deleted ? procedures.delete.mutate({ id }) : procedures.restore.mutate({ id });
  }
  // Before `archived`: a snooze change carries `archived` too (for the optimistic
  // cache), and `setSnooze` is the procedure that owns both fields.
  if ('snoozedUntil' in data) {
    return procedures.setSnooze.mutate({ id, until: data.snoozedUntil ?? null });
  }
  if (typeof data.archived === 'boolean') {
    return procedures.setArchived.mutate({ id, archived: data.archived });
  }
  if ('color' in data) {
    return procedures.setColor.mutate({ id, color: asStyles(data).color ?? null });
  }
  if ('pattern' in data) {
    return procedures.setPattern.mutate({ id, pattern: asStyles(data).pattern ?? null });
  }
  if ('tags' in data) {
    return procedures.setTags.mutate({ id, tags: data.tags ?? [] });
  }
  if (typeof data.position === 'number') {
    return procedures.setPosition.mutate({ id, position: data.position });
  }
  if ('pinned' in data || 'expiresAt' in data || 'burnAfterReading' in data) {
    return procedures.setMeta.mutate({
      id,
      ...('pinned' in data && { pinned: data.pinned }),
      ...('expiresAt' in data && { expiresAt: data.expiresAt ?? null }),
      ...('burnAfterReading' in data && { burnAfterReading: data.burnAfterReading }),
    });
  }

  return null;
}
