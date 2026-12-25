'use client';

import { useQuery } from '@tanstack/react-query';
import { useSession } from 'next-auth/react';
import type { RouterOutputs } from '@/lib/routerOutputs';
import { trpcClient } from '@/lib/trpcClient';

export type SessionRow = RouterOutputs['sessions']['list']['sessions'][number];

export const SESSIONS_QUERY_KEY = ['sessions'] as const;

export const useSessions = () => {
  const { data: session } = useSession();
  const userId = session?.user?.id ?? null;

  return useQuery({
    queryKey: [...SESSIONS_QUERY_KEY, userId],
    queryFn: async () => (await trpcClient.sessions.list.query()).sessions,
    enabled: !!userId,
    staleTime: 30_000,
  });
};
