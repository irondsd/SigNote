/** @jest-environment jsdom */
import '@/test/idb';

import { toast } from 'sonner';

import { setActiveAccountId } from '@/lib/accountScope';
import { deriveOtpVaultKey } from '@/lib/crypto';
import { loadRecords, loadVault, saveVault, type OtpCachedRecord } from '@/lib/otpStore';
import { otpOutbox } from '@/lib/sync/stores';
import { addOtpChange, keysId, OUTDATED, type OtpInput } from '../changes';
import { forgetOtpChanges, keepOtpKeysForChanges, loadOtpChanges, pendingOtp, watchedOutbox } from '../pending';
import { decryptOtpRecord, encryptOtpRecord, toOtpSecrets } from '../record';
import { lockedOldKeys, pushOtp, reopenWithBiometrics } from '../sync';

/** With the real encryption: changes outliving the keys they were made with. */

const ME = 'me';
const mockServer = { account: 'me', generation: 0, records: new Map<string, OtpCachedRecord>() };

jest.mock('@/lib/otpTrpcClient', () => {
  const answer = (id: string, fields: object) => {
    const before = mockServer.records.get(id);
    const after = { ...before, ...fields, id, revision: (before?.revision ?? 0) + 1, deletedAt: null };
    mockServer.records.set(id, after as OtpCachedRecord);
    return after;
  };
  return {
    otpTrpcClient: {
      encryption: {
        profile: { query: async () => ({ exists: true, profileId: 'p', generation: mockServer.generation }) },
      },
      otp: {
        list: {
          query: async ({ account }: { account: string }) => {
            if (account !== mockServer.account) {
              throw Object.assign(new Error('ACCOUNT_MISMATCH'), { data: { code: 'FORBIDDEN' } });
            }
            return { records: [...mockServer.records.values()], serverTime: Date.now() };
          },
        },
        remove: {
          mutate: async ({ id, expectedRevision }: { id: string; expectedRevision: number }) => {
            const { revision } = mockServer.records.get(id)!;
            if (revision !== expectedRevision) throw new Error(`${id} is at ${revision}, not ${expectedRevision}`);
            return Object.assign(mockServer.records.get(id)!, {
              payload: null,
              revision: revision + 1,
              deletedAt: '2026-02-01T00:00:00.000Z',
            });
          },
        },
        create: {
          mutate: async ({ id, account: _account, ...fields }: { id: string; account: string }) => answer(id, fields),
        },
        update: {
          mutate: async ({
            id,
            expectedRevision: _,
            account: _account,
            payload,
            ...fields
          }: {
            id: string;
            [name: string]: unknown;
          }) => answer(id, { ...fields, ...(payload ? { payload } : {}) }),
        },
      },
    },
    conflictRow: () => undefined,
  };
});
jest.mock('@/lib/otpBiometric', () => ({ unlockWithBiometrics: async ({ key }: { key: CryptoKey }) => key }));
jest.mock('sonner', () => ({ toast: { info: jest.fn(), warning: jest.fn() } }));

const secrets = (issuer: string) => toOtpSecrets({ issuer, account: 'me', secret: 'JBSWY3DPEHPK3PXP' });

async function newKey(): Promise<CryptoKey> {
  const mek = await crypto.subtle.importKey('raw', crypto.getRandomValues(new Uint8Array(32)), 'HKDF', false, [
    'deriveKey',
  ]);
  return deriveOtpVaultKey(mek);
}

const enroll = (key: CryptoKey, generation: number, biometric = false) =>
  saveVault({
    userId: ME,
    ...(biometric ? { biometric: { key } as never } : { key }),
    profileId: 'p',
    generation,
    deviceId: 'd',
    enrolledAt: 1,
    serverTimeOffsetMs: 0,
  });

const change = (id: string, input: OtpInput, generation: number) =>
  watchedOutbox.update(ME, id, (now) =>
    addOtpChange(now, input, {
      userId: ME,
      id,
      base: mockServer.records.get(id) ?? null,
      keys: keysId({ profileId: 'p', generation }),
    }),
  );

const seed = async (key: CryptoKey, id: string, issuer: string) =>
  mockServer.records.set(id, {
    userId: ME,
    id,
    payload: await encryptOtpRecord(key, id, secrets(issuer)),
    payloadVersion: 1,
    position: 1,
    revision: 1,
    archived: false,
    color: null,
    pattern: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
    deletedAt: null,
  });

const namesOnServer = async (key: CryptoKey) => {
  const all = [...mockServer.records.values()];
  return (
    await Promise.all(all.map(async ({ id, payload }) => (await decryptOtpRecord(key, id, payload!)).issuer))
  ).sort();
};

let first: CryptoKey;
let second: CryptoKey;
beforeEach(async () => {
  mockServer.generation = 0;
  mockServer.account = ME;
  mockServer.records.clear();
  setActiveAccountId(ME);
  await forgetOtpChanges(ME);
  first = await newKey();
  second = await newKey();
  await enroll(first, 0);
});

/** The account's keys are replaced on another device, which encrypts every record anew. */
async function rotate(): Promise<void> {
  mockServer.generation = 1;
  for (const [id, before] of mockServer.records) {
    const record = { ...before };
    mockServer.records.set(id, record);
    const plain = await decryptOtpRecord(first, record.id, record.payload!);
    record.payload = await encryptOtpRecord(second, record.id, plain);
    record.revision++;
  }
}

it('sends a new credential without the vault being open', async () => {
  const payload = await encryptOtpRecord(first, 'a', secrets('New'));
  await change('a', { kind: 'create', fields: { payload, position: 1 } }, 0);
  expect(pendingOtp()).toHaveLength(1);
  await pushOtp(ME);
  expect(pendingOtp()).toEqual([]);
  expect(await namesOnServer(first)).toEqual(['New']);
});

describe('after the keys were replaced', () => {
  const editBoth = async () => {
    await seed(first, 'a', 'Before');
    await change(
      'a',
      { kind: 'update', fields: { payload: await encryptOtpRecord(first, 'a', secrets('Edited')) } },
      0,
    );
    const payload = await encryptOtpRecord(first, 'b', secrets('New'));
    await change('b', { kind: 'create', fields: { payload, position: 2 } }, 0);
  };

  it('sends nothing the account can no longer read', async () => {
    await editBoth();
    await rotate();
    await pushOtp(ME);
    expect(pendingOtp().map(({ problem }) => problem)).toEqual([OUTDATED, OUTDATED]);
    expect(await namesOnServer(second)).toEqual(['Before']);
  });

  it('encrypts the changes anew once the device has the new keys', async () => {
    await editBoth();
    await rotate();
    await pushOtp(ME);
    await keepOtpKeysForChanges();
    await enroll(second, 1);
    await pushOtp(ME);
    expect(pendingOtp()).toEqual([]);
    // The key change is not an edit: this is still the same credential.
    expect(await namesOnServer(second)).toEqual(['Edited', 'New']);
    expect(await otpOutbox.oldKeys(ME)).toEqual([]);
  });

  it('keeps both if the credential was also edited', async () => {
    await editBoth();
    await rotate();
    await seed(second, 'a', 'Edited elsewhere');
    await keepOtpKeysForChanges();
    await enroll(second, 1);
    await pushOtp(ME);
    expect(await namesOnServer(second)).toEqual(['Edited', 'Edited elsewhere', 'New']);
  });

  it('still sends what needs no reading', async () => {
    await seed(first, 'a', 'Before');
    await change('a', { kind: 'update', fields: { color: 'teal' } }, 0);
    await rotate();
    await pushOtp(ME);
    expect(pendingOtp()).toEqual([]);
    expect(mockServer.records.get('a')).toMatchObject({ color: 'teal' });
  });

  describe('a deletion from before', () => {
    const editElsewhere = async (key: CryptoKey) =>
      mockServer.records.set('a', {
        ...mockServer.records.get('a')!,
        payload: await encryptOtpRecord(key, 'a', secrets('New seed')),
        revision: mockServer.records.get('a')!.revision + 1,
      });
    beforeEach(async () => {
      await seed(first, 'a', 'Before');
      await change('a', { kind: 'delete' }, 0);
    });
    // The vault of today's keys may be here or not.
    const send = async (isEnrolled: boolean) => {
      if (isEnrolled) await enroll(second, 1);
      await pushOtp(ME);
      expect(pendingOtp()).toEqual([]);
    };

    it.each([true, false])('is carried out if nothing else happened to the credential', async (isEnrolled) => {
      await rotate();
      await send(isEnrolled);
      expect(mockServer.records.get('a')).toMatchObject({ payload: null, deletedAt: expect.any(String) });
    });

    it.each([true, false])('leaves one alone that was changed before the key change', async (isEnrolled) => {
      await editElsewhere(first);
      await rotate();
      await send(isEnrolled);
      expect(await namesOnServer(second)).toEqual(['New seed']);
      expect(toast.info).toHaveBeenCalledWith(expect.stringContaining('was not deleted'), expect.anything());
    });

    it.each([true, false])('leaves one alone that was changed after it', async (isEnrolled) => {
      await rotate();
      await editElsewhere(second);
      await send(isEnrolled);
      expect(await namesOnServer(second)).toEqual(['New seed']);
    });
  });

  it('asks for biometrics where the old key was behind them', async () => {
    await enroll(first, 0, true);
    await editBoth();
    await rotate();
    await keepOtpKeysForChanges();
    expect((await otpOutbox.oldKeys(ME))[0].key).toBeUndefined();
    await enroll(second, 1);
    await pushOtp(ME);
    expect(pendingOtp()).toHaveLength(2);
    expect(await reopenWithBiometrics((await lockedOldKeys(ME))!)).toBe(true);
    expect(await namesOnServer(second)).toEqual(['Edited', 'New']);
    expect(await lockedOldKeys(ME)).toBeUndefined();
  });
});

describe('the old keys', () => {
  it('are not kept if nothing needs them', async () => {
    await seed(first, 'a', 'Before');
    await change('a', { kind: 'update', fields: { color: 'teal' } }, 0);
    await keepOtpKeysForChanges();
    expect(await otpOutbox.oldKeys(ME)).toEqual([]);
  });

  it('are not kept if the device is to have the same again', async () => {
    const payload = await encryptOtpRecord(first, 'a', secrets('New'));
    await change('a', { kind: 'create', fields: { payload, position: 1 } }, 0);
    await keepOtpKeysForChanges([ME], keysId({ profileId: 'p', generation: 0 }));
    expect(await otpOutbox.oldKeys(ME)).toEqual([]);
  });

  it('go with the changes', async () => {
    const payload = await encryptOtpRecord(first, 'a', secrets('New'));
    await change('a', { kind: 'create', fields: { payload, position: 1 } }, 0);
    await keepOtpKeysForChanges();
    expect(await otpOutbox.oldKeys(ME)).toHaveLength(1);
    await forgetOtpChanges(ME);
    expect(await otpOutbox.oldKeys(ME)).toEqual([]);
    expect(pendingOtp()).toEqual([]);
    expect(await loadVault(ME)).not.toBeNull();
  });
});

it('takes and sends nothing while the browser is signed in to another account', async () => {
  await change('a', { kind: 'update', fields: { color: 'teal' } }, 0);
  await seed(second, 'theirs', 'Theirs');
  const before = await loadRecords(ME);
  mockServer.account = 'someone-else';
  await expect(pushOtp(ME)).rejects.toThrow('ACCOUNT_MISMATCH');
  // It is not taken for a change of a credential that is gone.
  expect(pendingOtp()).toHaveLength(1);
  expect(await loadRecords(ME)).toEqual(before);
});

it('shows nothing of another account', async () => {
  const payload = await encryptOtpRecord(first, 'a', secrets('New'));
  await change('a', { kind: 'create', fields: { payload, position: 1 } }, 0);
  setActiveAccountId('someone-else');
  expect(pendingOtp()).toEqual([]);
  await loadOtpChanges('someone-else');
  expect(pendingOtp()).toEqual([]);
});
