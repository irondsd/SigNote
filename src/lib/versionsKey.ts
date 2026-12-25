import type { Tier } from '@/lib/tiers';

export const versionsKey = (tier: Tier, id: string, userId?: string | null) =>
  ['versions', userId ?? 'unscoped', tier, id] as const;
