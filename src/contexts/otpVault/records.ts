import { compareAuthRecords } from '@/lib/otp/order';
import { decryptOtpRecord, type OtpSecrets } from '@/lib/otp/record';
import type { OtpCachedRecord } from '@/lib/otpStore';
import type { RouterOutputs } from '@/lib/routerOutputs';
import type { AuthRecord } from './types';

export type WireRecord = RouterOutputs['otp']['list']['records'][number];

export const toCached = (userId: string, record: WireRecord): OtpCachedRecord => ({ ...record, userId });

async function decryptRecord(
  key: CryptoKey,
  id: string,
  payload: NonNullable<OtpCachedRecord['payload']>,
): Promise<OtpSecrets | null> {
  try {
    return await decryptOtpRecord(key, id, payload);
  } catch {
    // Wrong key, or a payload bound to a different id. Shown as an unreadable
    // card rather than silently vanishing.
    return null;
  }
}

/**
 * The rendered list. Tombstones stay in the cache so a later snapshot can still
 * reconcile them, but they are never part of what the UI shows.
 */
export async function decryptAll(key: CryptoKey, cached: OtpCachedRecord[]): Promise<AuthRecord[]> {
  const decrypted = await Promise.all(
    cached.map(async (record): Promise<AuthRecord | null> => {
      const { id, revision, position, archived, color, pattern, updatedAt, payload, deletedAt } = record;
      if (deletedAt !== null || payload === null) return null;
      const secrets = await decryptRecord(key, id, payload);
      return { id, revision, position, archived, color, pattern, updatedAt, secrets };
    }),
  );
  return decrypted.filter((record) => record !== null).sort(compareAuthRecords);
}

const DEFAULT_PERIOD_SECONDS = 30;

/** Whether the device clock is out by more than half the shortest code period. */
export function isClockSuspect(records: AuthRecord[], serverTimeOffsetMs: number): boolean {
  const periods = records.flatMap((record) => record.secrets?.period ?? []);
  const shortest = periods.length > 0 ? Math.min(...periods) : DEFAULT_PERIOD_SECONDS;
  return Math.abs(serverTimeOffsetMs) > (shortest * 1000) / 2;
}
