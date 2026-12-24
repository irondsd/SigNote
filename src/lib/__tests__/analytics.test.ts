/** @jest-environment jsdom */

const mockInitialize = jest.fn();
jest.mock('../posthogClient', () => ({ initialize: mockInitialize }));

const originalToken = process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN;
beforeEach(() => {
  jest.resetModules();
  mockInitialize.mockReset();
  process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN = 'local-test';
});
afterEach(() => {
  if (originalToken === undefined) delete process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN;
  else process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN = originalToken;
});

test('loads once and preserves identity and event order across a deferred import', async () => {
  const events: string[] = [];
  mockInitialize.mockReturnValue({
    identify: (id: string) => events.push(id),
    capture: (event: string) => events.push(event),
    reset: () => events.push('reset'),
  });
  const { default: analytics, startAnalytics } = await import('../analytics');
  analytics.identify('first');
  analytics.capture('note_created');
  expect(mockInitialize).not.toHaveBeenCalled();
  const loading = startAnalytics();
  analytics.reset();
  analytics.identify('second');
  await Promise.all([loading, startAnalytics()]);
  analytics.capture('note_updated');
  expect(mockInitialize).toHaveBeenCalledTimes(1);
  expect(events).toEqual(['first', 'note_created', 'reset', 'second', 'note_updated']);
});

test('missing analytics configuration skips initialization', async () => {
  delete process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN;
  const { default: analytics, startAnalytics } = await import('../analytics');
  analytics.capture('note_created');
  await startAnalytics();
  expect(mockInitialize).not.toHaveBeenCalled();
});

test('a failed analytics import or initialization leaves app actions usable', async () => {
  mockInitialize.mockImplementation(() => {
    throw new Error('offline');
  });
  const { default: analytics, startAnalytics } = await import('../analytics');
  await startAnalytics();
  expect(() => analytics.capture('note_created')).not.toThrow();
});

test('a full event buffer still honors a sign-out before the next event', async () => {
  const sdk = { capture: jest.fn(), reset: jest.fn() };
  mockInitialize.mockReturnValue(sdk);
  const { default: analytics, startAnalytics } = await import('../analytics');
  for (let i = 0; i < 101; i++) analytics.capture('note_created');
  analytics.reset();
  analytics.capture('sign_in_started');
  await startAnalytics();
  expect(sdk.reset).toHaveBeenCalledTimes(1);
  expect(sdk.capture).toHaveBeenCalledTimes(1);
  expect(sdk.capture).toHaveBeenCalledWith('sign_in_started');
  expect(sdk.reset.mock.invocationCallOrder[0]).toBeLessThan(sdk.capture.mock.invocationCallOrder[0]);
});
