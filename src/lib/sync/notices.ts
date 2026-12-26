import { toast } from 'sonner';

import posthog from '@/lib/analytics';
import { requestOpenNote } from '@/lib/openNote';
import { TIER_ITEM } from '@/lib/tiers';
import type { SyncEvent } from './engine';

/** Opens the list of changes that need a decision. */
export const REVIEW_CHANGES_EVENT = 'signote-review-changes';

const quoted = (title: string | undefined) => `“${title?.trim() || 'Untitled'}”`;

/** Says what the user could not have expected. Everything going well needs no words. */
export function tellUser(event: SyncEvent): void {
  if (event.type === 'blocked') {
    posthog.capture('sync_blocked', { tier: TIER_ITEM[event.tier], reason: event.problem.reason });
    toast.warning('A change could not be saved to your account', {
      id: `sync-blocked-${event.noteId}`,
      description: 'It is still on this device.',
      duration: Infinity,
      action: { label: 'Review', onClick: () => window.dispatchEvent(new Event(REVIEW_CHANGES_EVENT)) },
    });
    return;
  }
  if (event.type === 'tagRefused') {
    const { op, failure } = event;
    const name = op.kind === 'create' ? op.name : op.kind === 'update' ? op.patch.name : undefined;
    toast.error(name ? `The tag ${quoted(name)} could not be saved` : 'A tag could not be changed', {
      description: failure === 'exists' ? 'There is already a tag with that name.' : undefined,
    });
    return;
  }
  if (event.type === 'notDeleted') {
    posthog.capture('sync_conflict', { tier: TIER_ITEM[event.tier], outcome: 'lost' });
    toast.info(`${quoted(event.title)} was not deleted`, {
      id: `sync-${event.noteId}`,
      description: 'It was edited in another tab in the meantime.',
      duration: 10_000,
    });
    return;
  }
  if (event.type !== 'answered') return;

  const { tier, noteId, op, answer } = event;
  const { outcome, reason, note } = answer;
  if (outcome === 'won' || outcome === 'lost') posthog.capture('sync_conflict', { tier: TIER_ITEM[tier], outcome });

  const id = `sync-${noteId}`;
  if (op.kind === 'delete' && outcome === 'lost') {
    toast.info(`${quoted(note?.title)} was not deleted`, {
      id,
      description: 'It was edited on another device in the meantime.',
      duration: 10_000,
    });
  } else if (outcome === 'won' || outcome === 'lost') {
    toast.info(`${quoted(note?.title)} was also edited on another device`, {
      id,
      description:
        outcome === 'won'
          ? 'Your version is newer. The other one is in the version history.'
          : 'The other version is newer. Yours is in the version history.',
      duration: 20_000,
      action: { label: 'Compare', onClick: () => requestOpenNote({ tier, id: noteId, history: true }) },
    });
  } else if (outcome === 'gone' && op.kind === 'content' && reason === 'expired') {
    toast.info(`${quoted(op.text.title)} has self-destructed`, { id, description: 'Your changes went with it.' });
  }
}
