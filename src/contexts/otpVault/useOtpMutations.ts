import { useCallback, useMemo, type RefObject } from 'react';
import type { inferRouterInputs } from '@trpc/server';
import { v7 as uuidv7 } from 'uuid';

import { nextAuthPosition, renumberPositions } from '@/lib/otp/order';
import { encryptOtpRecord } from '@/lib/otp/record';
import { replaceRecords, type OtpCachedRecord } from '@/lib/otpStore';
import { conflictRow, otpTrpcClient } from '@/lib/otpTrpcClient';
import type { AppRouter } from '@/server/routers/_app';
import { toCached, type WireRecord } from './records';
import type { AuthRecord, OtpMutations } from './types';

type RecordPatch = Omit<inferRouterInputs<AppRouter>['otp']['update'], 'id' | 'expectedRevision'>;

type OtpMutationDeps = {
  vaultUserId: string | null;
  cached: OtpCachedRecord[];
  records: AuthRecord[];
  keyRef: RefObject<CryptoKey | null>;
  trustedRef: RefObject<boolean>;
  vaultUserIdRef: RefObject<string | null>;
  /** Decrypts and shows a new encrypted cache. */
  refresh: (next: OtpCachedRecord[]) => Promise<void>;
};

/**
 * Every write goes to the server first and the local cache second. v1 queues
 * nothing: offline the authenticator is read-only, so there is no local write
 * that could later disagree with the server.
 */
export function useOtpMutations(deps: OtpMutationDeps): OtpMutations {
  const { vaultUserId, cached, records, keyRef, trustedRef, vaultUserIdRef, refresh } = deps;

  /** The vault a write started on. A result is stored for that account, and
   *  shown only while it is still the one on screen. */
  const openVault = useCallback(
    () => (vaultUserId ? { userId: vaultUserId, key: keyRef.current, persist: trustedRef.current } : null),
    [vaultUserId, keyRef, trustedRef],
  );

  const commit = useCallback(
    async (vault: NonNullable<ReturnType<typeof openVault>>, next: OtpCachedRecord[]) => {
      if (vault.persist) await replaceRecords(vault.userId, next);
      if (vaultUserIdRef.current !== vault.userId || keyRef.current !== vault.key) return;
      await refresh(next);
    },
    [refresh, keyRef, vaultUserIdRef],
  );

  const applyRow = useCallback(
    async (row: WireRecord) => {
      const vault = openVault();
      if (!vault) return;
      // In place. Filtering the record out and pushing it back on the end
      // reorders the array, and with a stable sort that moved the card to the
      // end of any group sharing its position — which is what made recolouring
      // a card appear to send it to the bottom of the list.
      const updated = toCached(vault.userId, row);
      const next = cached.some((r) => r.id === row.id)
        ? cached.map((r) => (r.id === row.id ? updated : r))
        : [...cached, updated];
      await commit(vault, next);
    },
    [cached, openVault, commit],
  );

  /** Re-reads the row on a conflict so a losing write self-heals instead of
   *  leaving the card showing something the server does not have. */
  const update = useCallback(
    async (id: string, patch: RecordPatch) => {
      const current = cached.find((r) => r.id === id);
      if (!current) throw new Error('That record is no longer here');
      try {
        await applyRow(await otpTrpcClient.otp.update.mutate({ id, expectedRevision: current.revision, ...patch }));
      } catch (err) {
        const conflict = conflictRow<WireRecord>(err);
        if (conflict) await applyRow(conflict);
        throw err;
      }
    },
    [cached, applyRow],
  );

  return useMemo<OtpMutations>(() => {
    const requireKey = () => {
      if (!keyRef.current) throw new Error('The authenticator is not unlocked');
      return keyRef.current;
    };

    return {
      create: async ({ secrets, color, pattern }) => {
        const key = requireKey();
        // The id is generated here so the payload can be sealed under it before
        // it is ever sent, which is what makes the AAD binding possible.
        const id = uuidv7();
        const row = await otpTrpcClient.otp.create.mutate({
          id,
          payload: await encryptOtpRecord(key, id, secrets),
          payloadVersion: secrets.v,
          position: nextAuthPosition(records),
          ...(color !== undefined ? { color } : {}),
          ...(pattern !== undefined ? { pattern } : {}),
        });
        await applyRow(row);
      },
      updateSecrets: async (id, secrets) => {
        const key = requireKey();
        await update(id, { payload: await encryptOtpRecord(key, id, secrets) });
      },
      setStyle: update,
      setArchived: (id, archived) => update(id, { archived }),
      setPosition: (id, position) => update(id, { position }),
      renumber: async (ordered) => {
        const vault = openVault();
        if (!vault) return;
        const snapshot = await otpTrpcClient.otp.reorder.mutate({ items: renumberPositions(ordered) });
        await commit(
          vault,
          snapshot.records.map((r) => toCached(vault.userId, r)),
        );
      },
      remove: async (id) => {
        const current = cached.find((r) => r.id === id);
        if (!current) return;
        await applyRow(await otpTrpcClient.otp.remove.mutate({ id, expectedRevision: current.revision }));
      },
    };
  }, [cached, records, keyRef, openVault, commit, applyRow, update]);
}
