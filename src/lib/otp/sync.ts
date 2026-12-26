import { isOnline } from '@/lib/connectivity';
import { unlockWithBiometrics } from '@/lib/otpBiometric';
import { loadVault, putRecords, replaceRecords, type OtpCachedRecord } from '@/lib/otpStore';
import { conflictRow, otpTrpcClient } from '@/lib/otpTrpcClient';
import type { RouterInputs, RouterOutputs } from '@/lib/routerOutputs';
import { otpOutbox } from '@/lib/sync/stores';
import { keysId, OUTDATED, type OtpChange, type OtpFields } from './changes';
import { tellAboutOtp } from './notices';
import type { OtpOutbox, OtpOldKeys } from './outbox';
import { otpSender, pendingOtp, watchedOutbox } from './pending';
import { decryptOtpRecord, encryptOtpRecord } from './record';
import { sendOtpChanges } from './send';

/** The Authenticator's unsent changes on their way to the server. */

type WireRecord = RouterOutputs['otp']['list']['records'][number];
export const toCached = (userId: string, record: WireRecord): OtpCachedRecord => ({ ...record, userId });

/** What was opened with biometrics stays so until the page is left. */
const reopened = new Map<string, CryptoKey>();

type OtpSession = {
  userId: string;
  /** The account's keys today, and the one of them that opens the records, if at hand. */
  keys: string;
  key: CryptoKey | null;
  /** As the server just had them. */
  records: OtpCachedRecord[];
  outbox?: Pick<OtpOutbox, 'all' | 'update'>;
  /** What a record is called, if it can be read. */
  nameOf?: (id: string) => string | undefined;
  /** Whoever shows the records hears of each answer before its change is forgotten. */
  onAnswer?: (records: OtpCachedRecord[]) => void;
  isCurrent?: () => boolean;
};

/**
 * Fetching the records and sending changes to them belong together: a list fetched
 * while another tab is sending would show its change undone.
 */
export const exclusively = async <T>(userId: string, work: () => Promise<T>): Promise<T> => {
  // Without locks two tabs may both send a change. Its record then shows that it has arrived.
  if (typeof navigator === 'undefined' || !navigator.locks) return work();
  return navigator.locks.request(`signote-otp:${userId}`, work);
};

/**
 * Sends everything that is waiting. Call it with `exclusively`. Returns the records
 * as they are after that, also with what was not sent.
 */
export async function sendOtp(session: OtpSession): Promise<{ records: OtpCachedRecord[]; error?: unknown }> {
  const { userId, keys, key, nameOf, onAnswer, isCurrent, outbox = watchedOutbox } = session;
  const records = new Map(session.records.map((record) => [record.id, record]));
  if ((await outbox.all(userId)).length === 0) return { records: session.records };
  const cached = (record: WireRecord) => toCached(userId, record);
  const { create, update, remove, reorder } = otpTrpcClient.otp;

  try {
    if (key && outbox === watchedOutbox) await reopenChanges(userId, keys, key, records);
    await sendOtpChanges({
      userId,
      keys,
      records,
      outbox,
      isCurrent,
      api: {
        create: async (id, fields) =>
          cached(await create.mutate({ id, ...fields, account: userId } as RouterInputs['otp']['create'])),
        update: async (id, expectedRevision, { payload, payloadVersion: _made, ...style }: OtpFields) =>
          cached(
            await update.mutate({ id, expectedRevision, payload: payload ?? undefined, ...style, account: userId }),
          ),
        remove: async (id, expectedRevision) => cached(await remove.mutate({ id, expectedRevision, account: userId })),
        reorder: async (items) => (await reorder.mutate({ items, account: userId })).records.map(cached),
      },
      conflictOf(error) {
        const row = conflictRow<WireRecord>(error);
        return row && cached(row);
      },
      async keep(answered) {
        // Without a disk there is no copy to keep up to date.
        await putRecords(userId, answered).catch(() => undefined);
        onAnswer?.(answered);
      },
      reseal: async (payload, from, to) => key && encryptOtpRecord(key, to, await decryptOtpRecord(key, from, payload)),
      tell: (notice) => tellAboutOtp(notice, nameOf?.(notice.id)),
    });
    return { records: [...records.values()] };
  } catch (error) {
    return { records: [...records.values()], error };
  }
}

/** Encrypts what was made with replaced keys anew, as far as those are still here. */
async function reopenChanges(
  userId: string,
  keys: string,
  key: CryptoKey,
  records: Map<string, OtpCachedRecord>,
): Promise<void> {
  for (const old of await otpOutbox.oldKeys(userId)) {
    const isOurs = (change: OtpChange) => change.keys === old.keys && !!change.fields.payload;
    const waiting = old.keys === keys ? [] : (await otpOutbox.all(userId)).filter(isOurs);
    const oldKey = old.key ?? reopened.get(old.keys);
    if (oldKey) for (const change of waiting) await reopen(change, oldKey, keys, key, records.get(change.id));
    if (oldKey || waiting.length === 0) await otpOutbox.dropOldKeys(userId, old.keys);
  }
}

async function reopen(
  change: OtpChange,
  oldKey: CryptoKey,
  keys: string,
  key: CryptoKey,
  record: OtpCachedRecord | undefined,
): Promise<void> {
  const { id, userId, base, fields } = change;
  const read = async (from: CryptoKey, payload: OtpFields['payload']) =>
    payload ? JSON.stringify(await decryptOtpRecord(from, id, payload).catch(() => null)) : undefined;
  const secrets = await decryptOtpRecord(oldKey, id, fields.payload!);
  // The key change encrypted the server's record anew, so that only its content tells whether it was edited.
  const theirs = await read(key, record?.payload);
  const isKnown = theirs !== undefined && [JSON.stringify(secrets), await read(oldKey, base?.payload)].includes(theirs);
  const payload = await encryptOtpRecord(key, id, secrets);
  await watchedOutbox.update(userId, id, (now) =>
    now?.version === change.version
      ? {
          ...now,
          keys,
          sent: [],
          problem: undefined,
          base: isKnown ? record! : base,
          fields: { ...now.fields, payload },
        }
      : now,
  );
}

/** What biometrics can open again. */
export const lockedOldKeys = async (userId: string): Promise<OtpOldKeys | undefined> =>
  (await otpOutbox.oldKeys(userId)).find(({ key, biometric }) => !key && biometric);

/** Call straight from a tap, with nothing awaited before: iOS wants it so. Resolves to whether nothing is left behind. */
export async function reopenWithBiometrics({ userId, keys, biometric }: OtpOldKeys): Promise<boolean> {
  reopened.set(keys, await unlockWithBiometrics(biometric!, userId));
  await pushOtp(userId);
  return !pendingOtp().some(({ problem }) => problem === OUTDATED);
}

/** Sends what is waiting, from any page. Without the vault open, all that needs no reading. */
export async function pushOtp(userId: string): Promise<void> {
  if (!isOnline() || (await otpOutbox.all(userId)).length === 0) return;
  const send = otpSender();
  if (send) return send();
  await exclusively(userId, () => sendWithoutVault(userId));
}

async function sendWithoutVault(userId: string): Promise<void> {
  const [{ records }, profile] = await Promise.all([
    // Refused if another account is signed in by now, and with it the rest.
    otpTrpcClient.otp.list.query({ account: userId }),
    otpTrpcClient.encryption.profile.query(),
  ]);
  if (!profile.exists || !profile.profileId) return;
  const keys = keysId({ profileId: profile.profileId, generation: profile.generation });
  const vault = await loadVault(userId);
  const isUsable = !!vault && keysId(vault) === keys;
  const known = records.map((record) => toCached(userId, record));
  if (isUsable) await replaceRecords(userId, known).catch(() => undefined);
  const { error } = await sendOtp({ userId, keys, key: (isUsable && vault.key) || null, records: known });
  if (error) throw error;
}
