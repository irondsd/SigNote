/** @jest-environment jsdom */
import { act, renderHook } from '@testing-library/react';

import { useAvailability } from '@/hooks/useAvailability';
import { setOfflineCopyRead } from '@/lib/offlineCopy';

let status = 'authenticated';
jest.mock('next-auth/react', () => ({ useSession: () => ({ status, data: null }) }));

const paused = { data: undefined, isLoading: false };

beforeEach(() => {
  status = 'authenticated';
  setOfflineCopyRead(false);
});

it('waits for the copy on this device before calling anything unavailable', () => {
  const { result } = renderHook(() => useAvailability(paused));
  expect(result.current).toBe('loading');
  act(() => setOfflineCopyRead(true));
  expect(result.current).toBe('unavailable');
});

it('is ready with data, even while a refresh is waiting', () => {
  const { result } = renderHook(() => useAvailability({ data: [], isLoading: false }));
  expect(result.current).toBe('ready');
});

it('is loading while a request runs', () => {
  setOfflineCopyRead(true);
  const { result } = renderHook(() => useAvailability({ data: undefined, isLoading: true }));
  expect(result.current).toBe('loading');
});

it('has nothing to miss when nobody is signed in', () => {
  status = 'unauthenticated';
  const { result } = renderHook(() => useAvailability(paused));
  expect(result.current).toBe('ready');
});
