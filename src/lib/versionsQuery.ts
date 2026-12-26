import { queryOptions } from '@tanstack/react-query';

import type { RouterOutputs } from '@/lib/routerOutputs';
import type { Tier } from '@/lib/tiers';
import { trpcClient } from '@/lib/trpcClient';
import { versionsKey } from '@/lib/versionsKey';

export type TierVersions = {
  [T in Tier]: Omit<RouterOutputs[T]['versions']['list'][number], 'generation' | 'fileIds'> & {
    fileIds?: string[] | null;
  };
};
export type PlainVersion = TierVersions['notes'];
export type EncryptedVersion = TierVersions['secrets'];

/** One note's versions as the server has them, oldest first. */
export const versionsQuery = <T extends Tier>(tier: T, id: string, userId?: string | null) =>
  queryOptions({
    queryKey: versionsKey(tier, id, userId),
    // `tier` picks the router and the row type alike, which the compiler can't connect.
    queryFn: ({ signal }) =>
      trpcClient[tier].versions.list.query({ id }, { signal }) as Promise<unknown> as Promise<Array<TierVersions[T]>>,
  });
