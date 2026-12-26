import { useCallback, useMemo, type RefObject } from 'react';
import { v7 as uuidv7 } from 'uuid';

import { MAX_OTP_RECORDS_PER_USER } from '@/config/constants';
import { addOtpChange, type OtpChange, type OtpFields, type OtpInput } from '@/lib/otp/changes';
import { nextAuthPosition, renumberPositions } from '@/lib/otp/order';
import { watchedOutbox } from '@/lib/otp/pending';
import { encryptOtpRecord } from '@/lib/otp/record';
import { exclusively, sendOtp } from '@/lib/otp/sync';
import type { OtpCachedRecord } from '@/lib/otpStore';
import type { AuthRecord, OtpMutations } from './types';

type OtpMutationDeps = {
  records: AuthRecord[];
  keyRef: RefObject<CryptoKey | null>;
  /** The records as the server last had them. */
  cachedRef: RefObject<OtpCachedRecord[]>;
  /** The account on screen and which keys it has now. Null without a vault. */
  openVault: () => { userId: string; keys: string } | null;
  /** Shows the records, from the server if given, with what is waiting. */
  refresh: (next?: OtpCachedRecord[]) => Promise<void>;
  sync: () => Promise<void>;
};

/**
 * Every write goes to this device first and is sent from there, like changes to
 * notes. A promise resolves once the change is safe, with or without a connection.
 */
export function useOtpMutations(deps: OtpMutationDeps): OtpMutations {
  const { records, keyRef, cachedRef, openVault, refresh, sync } = deps;

  const change = useCallback(
    async (inputs: { id: string; input: OtpInput }[]) => {
      const vault = openVault();
      if (!vault) throw new Error('The authenticator is not unlocked');
      const { userId, keys } = vault;
      const edits = inputs.map(({ id, input }): Parameters<typeof watchedOutbox.updateAll>[1][number] => {
        const base = cachedRef.current.find((record) => record.id === id) ?? null;
        return [id, (now) => addOtpChange(now, input, { userId, id, base, keys })];
      });
      try {
        await watchedOutbox.updateAll(userId, edits);
      } catch (error) {
        // This device cannot keep it, so it has to go to the server at once.
        const waiting = new Map<string, OtpChange>();
        const outbox: NonNullable<Parameters<typeof sendOtp>[0]['outbox']> = {
          all: async () => [...waiting.values()],
          async update(_userId, id, edit) {
            const after = edit(waiting.get(id)) ?? null;
            if (after) waiting.set(id, after);
            else waiting.delete(id);
            return after;
          },
        };
        for (const [id, edit] of edits) await outbox.update(userId, id, edit);
        const sent = await exclusively(userId, () =>
          sendOtp({ userId, keys, key: keyRef.current, records: cachedRef.current, outbox }),
        );
        await refresh(sent.records);
        if (sent.error || waiting.size > 0) throw sent.error ?? error;
        return;
      }
      await refresh();
      void sync();
    },
    [cachedRef, keyRef, openVault, refresh, sync],
  );

  return useMemo<OtpMutations>(() => {
    const requireKey = () => {
      if (!keyRef.current) throw new Error('The authenticator is not unlocked');
      return keyRef.current;
    };
    const update = (id: string, fields: OtpFields) => change([{ id, input: { kind: 'update', fields } }]);

    return {
      create: async ({ secrets, color = null, pattern = null }) => {
        const key = requireKey();
        if (records.length >= MAX_OTP_RECORDS_PER_USER) {
          throw new Error(`An account can hold at most ${MAX_OTP_RECORDS_PER_USER} authenticator records`);
        }
        // The id is generated here so the payload can be sealed under it before
        // it is ever sent, which is what makes the AAD binding possible.
        const id = uuidv7();
        const payload = await encryptOtpRecord(key, id, secrets);
        const position = nextAuthPosition(records);
        const fields = { payload, payloadVersion: secrets.v, position, archived: false, color, pattern };
        await change([{ id, input: { kind: 'create', fields } }]);
      },
      updateSecrets: async (id, secrets) => {
        await update(id, { payload: await encryptOtpRecord(requireKey(), id, secrets) });
      },
      setStyle: update,
      setArchived: (id, archived) => update(id, { archived }),
      setPosition: (id, position) => update(id, { position }),
      renumber: (ordered) =>
        change(
          renumberPositions(ordered).map(({ id, position }) => ({
            id,
            input: { kind: 'update', fields: { position } },
          })),
        ),
      remove: (id) => change([{ id, input: { kind: 'delete' } }]),
    };
  }, [change, keyRef, records]);
}
