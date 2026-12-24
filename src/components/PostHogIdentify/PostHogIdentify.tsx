'use client';

import { useIsFetching } from '@tanstack/react-query';
import { useEffect } from 'react';
import { useSession } from 'next-auth/react';
import { scheduleIdle } from '@/lib/scheduleIdle';
import posthog, { startAnalytics } from '@/lib/analytics';

export function PostHogIdentify() {
  const { data: session, status } = useSession();

  // An idle main thread can still be waiting for the first notes response.
  const busy = useIsFetching({ type: 'active' }) > 0;
  useEffect(() => {
    if (!busy && status !== 'loading') return scheduleIdle(() => void startAnalytics());
  }, [busy, status]);

  useEffect(() => {
    if (status === 'authenticated' && session?.user?.id) {
      posthog.identify(session.user.id, {
        name: session.user.name ?? undefined,
      });
    } else if (status === 'unauthenticated') {
      posthog.reset();
    }
  }, [status, session?.user?.id, session?.user?.name]);

  return null;
}
