import type { Tier } from '@/lib/tiers';

/** A wish from elsewhere in the app to open a note; the grid that shows it grants it. */
export type OpenNoteRequest = { tier: Tier; id: string; history?: boolean };

const listeners = new Set<() => void>();
let request: OpenNoteRequest | null = null;

export const openNoteRequest = () => request;

export function requestOpenNote(next: OpenNoteRequest | null): void {
  request = next;
  for (const listener of [...listeners]) listener();
}

export function subscribeOpenNote(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
