const CHANNEL = 'signote-auth';

type LogoutMessage = { type: 'logout'; preserveDraft: boolean; sender: string };

/**
 * A `BroadcastChannel` message skips only the channel *object* that posted it,
 * so a listener elsewhere in the same tab receives it too. This id is what
 * keeps a tab from acting on its own announcement: signing out twice lets the
 * late duplicate clear the cookie of whoever has signed in since.
 */
const tabId = Math.random().toString(36).slice(2) + Date.now().toString(36);

/** Tell every other tab that this one has signed out. */
export function announceLogout({ preserveDraft = false }: { preserveDraft?: boolean } = {}): void {
  try {
    const channel = new BroadcastChannel(CHANNEL);
    channel.postMessage({ type: 'logout', preserveDraft, sender: tabId } satisfies LogoutMessage);
    channel.close();
  } catch {
    // BroadcastChannel unavailable (e.g. very old browser); harmless.
  }
}

/** Runs `listener` when another tab signs out. Returns the unsubscribe. */
export function onLogoutElsewhere(listener: (message: { preserveDraft: boolean }) => void): () => void {
  const channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = (event: MessageEvent<Partial<LogoutMessage> | undefined>) => {
    if (event.data?.type !== 'logout' || event.data.sender === tabId) return;
    listener({ preserveDraft: event.data.preserveDraft === true });
  };
  return () => channel.close();
}
