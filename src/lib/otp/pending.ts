import { activeAccountScope } from '@/lib/accountScope';
import { listVaultUserIds, loadVault } from '@/lib/otpStore';
import { otpOutbox } from '@/lib/sync/stores';
import { keysId, type OtpChange } from './changes';

/** The Authenticator's unsent changes, for whoever shows them. Sending them is in `sync.ts`. */

const CHANNEL = 'signote-otp-changes';

const NOTHING: readonly OtpChange[] = [];
let shown: { userId: string; changes: readonly OtpChange[] } | null = null;
let reads = 0;
const listeners = new Set<() => void>();

let channel: BroadcastChannel | null = null;
/** Opened when first needed, and then for as long as the tab lives. */
function otherTabs(): BroadcastChannel | null {
  if (channel || typeof BroadcastChannel === 'undefined') return channel;
  channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = ({ data }: MessageEvent<{ userId: string }>) => {
    if (data.userId === shown?.userId) void loadOtpChanges(data.userId);
  };
  return channel;
}

export async function loadOtpChanges(userId: string): Promise<void> {
  otherTabs();
  const read = ++reads;
  const changes = await otpOutbox.all(userId);
  if (read !== reads) return;
  if (shown?.userId === userId && shown.changes.length === 0 && changes.length === 0) return;
  shown = { userId, changes: changes.length > 0 ? changes : NOTHING };
  for (const listener of [...listeners]) listener();
}

/** What waits for the signed-in account. */
export const pendingOtp = (): readonly OtpChange[] => otpChangesOf(activeAccountScope().userId);
export const otpChangesOf = (userId: string | null): readonly OtpChange[] =>
  shown && shown.userId === userId ? shown.changes : NOTHING;

export function subscribeOtp(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The outbox, telling every tab about what it changes. */
export const watchedOutbox: Pick<typeof otpOutbox, 'all' | 'update' | 'updateAll'> = {
  all: otpOutbox.all,
  update: async (userId, id, change) => (await watchedOutbox.updateAll(userId, [[id, change]]))[0],
  async updateAll(userId, changes) {
    const after = await otpOutbox.updateAll(userId, changes);
    await loadOtpChanges(userId);
    otherTabs()?.postMessage({ userId });
    return after;
  },
};

export async function forgetOtpChanges(userId: string): Promise<void> {
  await otpOutbox.clear(userId);
  await loadOtpChanges(userId);
  otherTabs()?.postMessage({ userId });
}

/**
 * Before this device drops its Authenticator keys without the user asking for it:
 * keeps those that unsent changes still need. With them in a vault of today, the
 * changes can be encrypted anew. Not those in `except`, which the device gets again.
 */
export async function keepOtpKeysForChanges(userIds?: string[], except?: string): Promise<void> {
  for (const userId of userIds ?? (await listVaultUserIds())) {
    const vault = await loadVault(userId);
    if (!vault || (!vault.key && !vault.biometric)) continue;
    const keys = keysId(vault);
    if (keys === except) continue;
    const isNeeded = (await otpOutbox.all(userId)).some((change) => change.fields.payload && change.keys === keys);
    if (isNeeded) await otpOutbox.keepOldKeys({ userId, keys, key: vault.key, biometric: vault.biometric });
  }
}

/** Sends what is waiting; set by the page that has the vault open, which can do more than `sync.ts` alone. */
let sender: (() => Promise<void>) | null = null;
export const setOtpSender = (next: typeof sender): void => {
  sender = next;
};
export const otpSender = () => sender;
