/**
 * Whether this device keeps all notes for offline use, or only recent ones.
 * A choice about the device and its space, so it does not leave it.
 */
const KEY = 'signote:offlineRecentDays';
export const RECENT_DAYS = 90;

/** Undefined for everything. */
export function recentDays(): number | undefined {
  try {
    const days = Number(localStorage.getItem(KEY));
    return Number.isInteger(days) && days > 0 ? days : undefined;
  } catch {
    return undefined;
  }
}

export function setRecentOnly(only: boolean): void {
  try {
    if (only) localStorage.setItem(KEY, String(RECENT_DAYS));
    else localStorage.removeItem(KEY);
  } catch {
    // Without storage there is no copy to limit either.
  }
}
