import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSession } from 'next-auth/react';
import { refetchAfterWrite } from '@/lib/refetchAfterWrite';
import { trpc } from '@/lib/trpc';
import { trpcClient } from '@/lib/trpcClient';
import { toast } from 'sonner';

export type TierCounts = { active: number; archived: number };

export type ProfileData = {
  displayName: string;
  createdAt: string;
  email: string | null;
  counts: {
    notes: TierCounts;
    secrets: TierCounts;
    seals: TierCounts;
    auth: TierCounts;
  };
  hasEncryptionProfile: boolean;
  encryptionProfileCreatedAt: string | null;
};

// Share the tags transport so the first notes batch never waits for the
// sidebar. The profile key prefix keeps renames in sync with both views.
export const useDisplayName = () => {
  const { data: session } = useSession();
  const userId = session?.user?.id;
  const { client } = trpc.useUtils();

  return useQuery({
    queryKey: ['profile', userId, 'displayName'],
    queryFn: () => client.profile.displayName.query(),
    enabled: userId !== undefined,
  });
};

export const useProfile = () => {
  const { data: session } = useSession();
  const userId = session?.user?.id;

  return useQuery({
    queryKey: ['profile', userId],
    queryFn: async () => (await trpcClient.profile.get.query()) as unknown as ProfileData,
    enabled: userId !== undefined,
  });
};

export const useUpdateDisplayName = () => {
  const queryClient = useQueryClient();
  const { data: session } = useSession();
  const userId = session?.user?.id;

  return useMutation({
    mutationFn: (displayName: string) => {
      if (displayName.trim() === '') return Promise.reject(new Error('Display name cannot be empty'));
      if (displayName.length > 50) return Promise.reject(new Error('Display name must be 50 characters or fewer'));

      return trpcClient.profile.setDisplayName.mutate({ displayName });
    },
    onSuccess: () => refetchAfterWrite(queryClient, ['profile', userId]),
    onError: () => {
      toast.error('Failed to update display name. Please try again.');
    },
  });
};
