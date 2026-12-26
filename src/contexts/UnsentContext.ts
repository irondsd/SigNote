'use client';

import { createContext, useContext } from 'react';

/**
 * How many changes the server does not have yet, for pages that must not import
 * the code that keeps them because it can reach the vault's keys (`pageBoundary.test.ts`).
 */
export const UnsentContext = createContext<{ unsent: number; send: () => Promise<void> }>({
  unsent: 0,
  send: async () => {},
});
export const useUnsent = () => useContext(UnsentContext);
