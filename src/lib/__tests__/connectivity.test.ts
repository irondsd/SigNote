/** @jest-environment jsdom */
import { isOnline, subscribeConnectivity, watchedFetch } from '@/lib/connectivity';
import { ONLINE_HEADER, ONLINE_VALUE } from '@/config/constants';

const answer = (headers: Record<string, string> = { [ONLINE_HEADER]: ONLINE_VALUE }) =>
  ({ headers: { get: (name: string) => headers[name] ?? null } }) as unknown as Response;

const fetchMock = jest.fn();
const settle = () => jest.advanceTimersByTimeAsync(0);
const setNavigatorOnline = (value: boolean) =>
  Object.defineProperty(navigator, 'onLine', { value, configurable: true });

let unsubscribe: (() => void) | undefined;
const listener = jest.fn();
const start = async () => {
  unsubscribe = subscribeConnectivity(listener);
  await settle();
};

beforeEach(() => {
  jest.useFakeTimers();
  fetchMock.mockReset().mockResolvedValue(answer());
  listener.mockReset();
  globalThis.fetch = fetchMock;
  setNavigatorOnline(true);
});

afterEach(() => {
  unsubscribe?.();
  unsubscribe = undefined;
  jest.useRealTimers();
});

it('asks once at the start and then leaves the server alone', async () => {
  await start();
  await jest.advanceTimersByTimeAsync(10 * 60_000);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(isOnline()).toBe(true);
  expect(listener).not.toHaveBeenCalled();
});

it('is offline when the browser claims a network but nothing answers', async () => {
  fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
  await start();
  expect(isOnline()).toBe(false);
  expect(listener).toHaveBeenCalledTimes(1);
});

it('does not take a login page for the server', async () => {
  fetchMock.mockResolvedValue(answer({}));
  await start();
  expect(isOnline()).toBe(false);
});

it('believes "offline" at once, and "online" only after an answer', async () => {
  await start();
  window.dispatchEvent(new Event('offline'));
  expect(isOnline()).toBe(false);

  let respond!: (value: Response) => void;
  fetchMock.mockReturnValue(new Promise((resolve) => (respond = resolve)));
  window.dispatchEvent(new Event('online'));
  await settle();
  expect(isOnline()).toBe(false);
  respond(answer());
  await settle();
  expect(isOnline()).toBe(true);
});

it('ignores an answer that arrives after the network was lost', async () => {
  let respond!: (value: Response) => void;
  fetchMock.mockReturnValueOnce(new Promise((resolve) => (respond = resolve)));
  await start();
  window.dispatchEvent(new Event('offline'));
  respond(answer());
  await settle();
  expect(isOnline()).toBe(false);
});

it('keeps asking while offline, ever more rarely, until it gets an answer', async () => {
  fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
  await start();
  await jest.advanceTimersByTimeAsync(2_000);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  await jest.advanceTimersByTimeAsync(4_000);
  expect(fetchMock).toHaveBeenCalledTimes(3);
  await jest.advanceTimersByTimeAsync(5 * 60_000);
  expect(fetchMock.mock.calls.length).toBeLessThan(15);

  fetchMock.mockResolvedValue(answer());
  await jest.advanceTimersByTimeAsync(30_000);
  expect(isOnline()).toBe(true);
});

it('checks the connection when a request gets no answer', async () => {
  await start();
  fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
  await expect(watchedFetch('/api/trpc/notes.list')).rejects.toThrow('Failed to fetch');
  await settle();
  expect(isOnline()).toBe(false);
});

it('stays online when only that request failed, or when it was cancelled', async () => {
  await start();
  fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  await expect(watchedFetch('/api/trpc/notes.list')).rejects.toThrow();
  await settle();
  expect(isOnline()).toBe(true);
  expect(fetchMock).toHaveBeenCalledTimes(3);

  fetchMock.mockRejectedValueOnce(Object.assign(new Error('aborted'), { name: 'AbortError' }));
  await expect(watchedFetch('/api/trpc/notes.list')).rejects.toThrow('aborted');
  await settle();
  expect(fetchMock).toHaveBeenCalledTimes(4);
});
