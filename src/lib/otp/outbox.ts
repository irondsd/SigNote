import type { BiometricWrap } from '@/lib/otpBiometric';
import { startingWith, type SyncDatabase } from '@/lib/sync/database';
import type { OtpChange } from './changes';

/**
 * What opens the payloads of changes made before the account's keys were replaced.
 * Like in the vault: never the key's bytes, and with biometrics not even the key.
 */
export type OtpOldKeys = { userId: string; keys: string; key?: CryptoKey; biometric?: BiometricWrap };

type Edit = (now: OtpChange | undefined) => OtpChange | null | undefined;

/** Where the Authenticator's unsent changes are kept. Apart from the vault, which goes when a session ends. */
export type OtpOutbox = ReturnType<typeof openOtpOutbox>;

export function openOtpOutbox({ open }: Pick<SyncDatabase, 'open'>) {
  /** Several entries at once, or none. */
  const updateAll = async (userId: string, changes: [id: string, change: Edit][]): Promise<(OtpChange | null)[]> => {
    const tx = (await open()).transaction('otpChanges', 'readwrite', { durability: 'strict' });
    const results: (OtpChange | null)[] = [];
    for (const [id, change] of changes) {
      const after = change(await tx.store.get([userId, id])) ?? null;
      if (after) void tx.store.put(after);
      else void tx.store.delete([userId, id]);
      results.push(after);
    }
    await tx.done;
    return results;
  };

  return {
    all: async (userId: string): Promise<OtpChange[]> => (await open()).getAll('otpChanges', startingWith(userId)),

    /** Changes one entry in one transaction, and returns it once that is on disk. Null removes it. */
    update: async (userId: string, id: string, change: Edit): Promise<OtpChange | null> =>
      (await updateAll(userId, [[id, change]]))[0],
    updateAll,

    async clear(userId: string): Promise<void> {
      const tx = (await open()).transaction(['otpChanges', 'otpOldKeys'], 'readwrite');
      void tx.objectStore('otpChanges').delete(startingWith(userId));
      void tx.objectStore('otpOldKeys').delete(startingWith(userId));
      await tx.done;
    },

    keepOldKeys: async (keys: OtpOldKeys): Promise<void> => void (await (await open()).put('otpOldKeys', keys)),
    oldKeys: async (userId: string): Promise<OtpOldKeys[]> => (await open()).getAll('otpOldKeys', startingWith(userId)),
    dropOldKeys: async (userId: string, keys: string): Promise<void> =>
      (await open()).delete('otpOldKeys', [userId, keys]),
  };
}
