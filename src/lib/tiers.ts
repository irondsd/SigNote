import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '@/server/routers/_app';

/**
 * The three note tiers. The name doubles as the tRPC router key, the route
 * segment, and the root of the tier's query keys.
 */
export const TIERS = ['notes', 'secrets', 'seals'] as const;
export type Tier = (typeof TIERS)[number];

export const isTier = (value: unknown): value is Tier => (TIERS as readonly unknown[]).includes(value);

/** What one item of the tier is called in analytics events and toasts. */
export const TIER_ITEM = { notes: 'note', secrets: 'secret', seals: 'seal' } as const satisfies Record<Tier, string>;

type ServerNote<T extends Tier> = inferRouterOutputs<AppRouter>[T]['create'];

/**
 * A tier's row as the query cache holds it. `userId` and `generation` belong to
 * the server's answer, not to the note, so optimistic rows may lack them — and
 * lists persisted by an older version may predate snoozing.
 */
type Cached<T extends Tier> = Omit<ServerNote<T>, 'userId' | 'generation' | 'snoozedUntil'> & {
  snoozedUntil?: string | null;
};

export type TierNotes = { [T in Tier]: Cached<T> };
export type CachedNote = TierNotes['notes'];
export type CachedSecretNote = TierNotes['secrets'];
export type CachedSealNote = TierNotes['seals'];
