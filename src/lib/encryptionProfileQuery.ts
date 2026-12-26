import { trpcClient } from '@/lib/trpcClient';

/** The public part of the encryption profile: mainly whether there is one. It rarely changes. */
export const encryptionProfileQuery = (userId: string | undefined) => ({
  queryKey: ['encryption-profile', userId],
  queryFn: () => trpcClient.encryption.profile.query(),
  staleTime: Infinity,
});
