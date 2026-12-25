/**
 * Whether the app can reach its server: the one answer the banner, the queries,
 * the session check and the Authenticator all use.
 *
 * `navigator.onLine` alone is not enough. False means there is no network, but
 * true only means there is one: dead Wi-Fi and a hotel's login page both count.
 * So "offline" is taken from the browser at once, and "online" only from an
 * answer. Nothing is asked while all is well, apart from once at the start; a
 * request that fails to get through (`watchedFetch`) is what raises the doubt.
 */
import { ONLINE_HEADER, ONLINE_PATH, ONLINE_VALUE } from '@/config/constants';

const PROBE_TIMEOUT_MS = 8_000;
const FIRST_RETRY_MS = 2_000;
const MAX_RETRY_MS = 30_000;

const listeners = new Set<() => void>();
let online = true;
let stop: (() => void) | null = null;
let probe: object | null = null;
let retry: ReturnType<typeof setTimeout> | undefined;
let retryDelay = FIRST_RETRY_MS;

const browserSaysOnline = () => typeof navigator === 'undefined' || navigator.onLine !== false;

/** Also safe before anything has subscribed, when the browser's word is all there is. */
export const isOnline = (): boolean => (stop ? online : browserSaysOnline());

function setOnline(next: boolean): void {
  if (online === next) return;
  online = next;
  for (const listener of [...listeners]) listener();
}

async function reachServer(): Promise<boolean> {
  if (typeof fetch !== 'function') return browserSaysOnline();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    // HEAD because the service worker only answers GETs: an answer from its
    // cache would prove nothing.
    const response = await fetch(ONLINE_PATH, { method: 'HEAD', cache: 'no-store', signal: controller.signal });
    return response.headers.get(ONLINE_HEADER) === ONLINE_VALUE;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

function check(): void {
  if (probe) return;
  clearTimeout(retry);
  const current = {};
  probe = current;
  void reachServer().then((reached) => {
    // Overtaken by an `offline` or `online` event, or nobody is listening.
    if (probe !== current) return;
    probe = null;
    if (reached) retryDelay = FIRST_RETRY_MS;
    else retryLater();
    setOnline(reached);
  });
}

function retryLater(): void {
  clearTimeout(retry);
  retry = setTimeout(() => {
    // A tab nobody looks at stops asking; `visibilitychange` picks it up again.
    if (document.visibilityState === 'visible') check();
  }, retryDelay);
  retryDelay = Math.min(retryDelay * 2, MAX_RETRY_MS);
}

function start(): () => void {
  const onOffline = () => {
    probe = null;
    retryDelay = FIRST_RETRY_MS;
    retryLater();
    setOnline(false);
  };
  const onOnline = () => {
    probe = null;
    retryDelay = FIRST_RETRY_MS;
    check();
  };
  const onVisible = () => {
    if (!online && document.visibilityState === 'visible') check();
  };
  window.addEventListener('offline', onOffline);
  window.addEventListener('online', onOnline);
  document.addEventListener('visibilitychange', onVisible);

  online = browserSaysOnline();
  retryDelay = FIRST_RETRY_MS;
  if (online) check();
  else retryLater();

  return () => {
    window.removeEventListener('offline', onOffline);
    window.removeEventListener('online', onOnline);
    document.removeEventListener('visibilitychange', onVisible);
    clearTimeout(retry);
    probe = null;
  };
}

/** Calls `listener` whenever `isOnline()` changes. Returns the unsubscribe. */
export function subscribeConnectivity(listener: () => void): () => void {
  listeners.add(listener);
  stop ??= start();
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    stop?.();
    stop = null;
  };
}

/** `fetch` for our own API: a request that gets no answer makes the app check its connection. */
export const watchedFetch: typeof fetch = async (input, init) => {
  try {
    return await fetch(input, init);
  } catch (error) {
    if ((error as Error | undefined)?.name !== 'AbortError' && stop && online) check();
    throw error;
  }
};
