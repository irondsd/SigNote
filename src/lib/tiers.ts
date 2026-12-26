import type { TagColor } from '@/config/noteStyles';
import type { RouterOutputs } from './routerOutputs';

/**
 * The three note tiers. The name doubles as the tRPC router key, the route
 * segment, and the root of the tier's query keys.
 */
export const TIERS = ['notes', 'secrets', 'seals'] as const;
export type Tier = (typeof TIERS)[number];

export const isTier = (value: unknown): value is Tier => (TIERS as readonly unknown[]).includes(value);

/** What one item of the tier is called in analytics events and toasts. */
export const TIER_ITEM = { notes: 'note', secrets: 'secret', seals: 'seal' } as const satisfies Record<Tier, string>;

type ServerNote<T extends Tier> = RouterOutputs[T]['create'];

/**
 * A tier's row as the query cache holds it. `userId` and `generation` belong to
 * the server's answer, not to the note, so optimistic rows may lack them — and
 * lists persisted by an older version may predate snoozing, the record of which
 * attachments a body mentions, or change numbers.
 */
type Cached<T extends Tier> = Omit<
  ServerNote<T>,
  'userId' | 'generation' | 'snoozedUntil' | 'fileIds' | 'rev' | 'contentRev'
> & {
  snoozedUntil?: string | null;
  fileIds?: string[] | null;
  rev?: number;
  contentRev?: number;
  /** Not the server's: changes of this note that are still on this device only. See `lib/sync`. */
  pending?: PendingMark;
  /** The unsent change the shown text comes from. */
  textOp?: string;
};

/** `sending` for the first time, `waiting` after that failed, or stuck until the user decides. */
export type PendingMark = 'sending' | 'waiting' | 'attention';

export type TierNotes = { [T in Tier]: Cached<T> };
export type CachedNote = TierNotes['notes'];
export type CachedSecretNote = TierNotes['secrets'];
export type CachedSealNote = TierNotes['seals'];

/** What the client uses of a tag. */
export type ClientTag = {
  _id: string;
  name: string;
  color: TagColor;
  createdAt: string;
  /** When the name or color was last changed. A tag only this device has lacks it. */
  updatedAt?: string;
};
