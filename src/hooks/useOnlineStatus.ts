'use client';

import { useSyncExternalStore } from 'react';

import { isOnline, subscribeConnectivity } from '@/lib/connectivity';

export function useOnlineStatus(): boolean {
  return useSyncExternalStore(subscribeConnectivity, isOnline, () => true);
}
