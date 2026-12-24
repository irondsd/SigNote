import type { PostHog } from 'posthog-js';

type Client = Pick<PostHog, 'capture' | 'identify' | 'reset' | 'captureException'>;
type Action = (client: Client) => void;

let client: Client | undefined;
let pending: Action[] | undefined = [];
let started = false;
const token = process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN;

// Keep identity changes and events in order across the asynchronous import.
// If analytics is disabled or fails to load, never retain events indefinitely.
function send(action: Action, changesIdentity = false) {
  if (!token || typeof window === 'undefined') return;
  if (client) action(client);
  else if (pending) {
    // If a stalled download fills the queue, prioritize identity changes.
    if (pending.length >= 100) {
      if (!changesIdentity) return;
      pending.length = 0;
    }
    pending.push(action);
  }
}

export async function startAnalytics() {
  if (!token || started) return;
  started = true;
  try {
    const { initialize } = await import('./posthogClient');
    client = initialize(token);
    for (const action of pending ?? []) action(client);
  } catch {
    // Analytics is optional, including while offline.
  } finally {
    pending = undefined;
  }
}

const analytics = {
  capture: (...args: Parameters<Client['capture']>) => send((sdk) => sdk.capture(...args)),
  identify: (...args: Parameters<Client['identify']>) => send((sdk) => sdk.identify(...args), true),
  reset: () => send((sdk) => sdk.reset(), true),
  captureException: (...args: Parameters<Client['captureException']>) => send((sdk) => sdk.captureException(...args)),
};

export default analytics;
