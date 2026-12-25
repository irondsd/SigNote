/**
 * Whether the copy of the account's data kept on this device has been read yet.
 *
 * Offline, a query without data is either still about to get it from that copy or
 * will not get it at all. Only this tells the two apart.
 */
const listeners = new Set<() => void>();
let read = false;

export const isOfflineCopyRead = (): boolean => read;

export function setOfflineCopyRead(next: boolean): void {
  if (read === next) return;
  read = next;
  for (const listener of [...listeners]) listener();
}

export function subscribeOfflineCopy(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
