import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSession } from 'next-auth/react';
import { refetchAfterWrite } from '@/lib/refetchAfterWrite';
import { trpcClient } from '@/lib/trpcClient';

export const useIdentities = () => {
  const { data: session } = useSession();
  const userId = session?.user?.id;

  return useQuery({
    queryKey: ['identities', userId],
    queryFn: () => trpcClient.identities.list.query(),
    enabled: !!userId,
  });
};

export const useUnlinkIdentity = () => {
  const queryClient = useQueryClient();
  const { data: session } = useSession();
  const userId = session?.user?.id;

  return useMutation({
    mutationFn: (provider: string) => trpcClient.identities.unlink.mutate({ provider: provider as 'siwe' | 'google' }),
    onSuccess: () => {
      void refetchAfterWrite(queryClient, ['identities', userId]);
      // Unlinking can release the address that identity proved, which flips the
      // Email row from read-only to removable.
      void refetchAfterWrite(queryClient, ['email-method', userId]);
    },
  });
};
