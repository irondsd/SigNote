/** @jest-environment jsdom */
import '@/test/idb';

import { setActiveAccountId } from '@/lib/accountScope';
import { deriveOtpVaultKey } from '@/lib/crypto';
import { loadVault, saveVault, type OtpCachedRecord } from '@/lib/otpStore';
import { otpOutbox } from '@/lib/sync/stores';
import { addOtpChange, keysId, OUTDATED, type OtpInput } from '../changes';
import { forgetOtpChanges, keepOtpKeysForChanges, loadOtpChanges, pendingOtp, watchedOutbox } from '../pending';
import { decryptOtpRecord, encryptOtpRecord, toOtpSecrets } from '../record';
import { lockedOldKeys, pushOtp, reopenWithBiometrics } from '../sync';

/** With the real encryption: changes outliving the keys they were made with. */

const ME = 'me';
const mockServer = { generation: 0, records: new Map<string, OtpCachedRecord>() };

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
        list: { query: async () => ({ records: [...mockServer.records.values()], serverTime: Date.now() }) },
        create: { mutate: async ({ id, ...fields }: { id: string }) => answer(id, fields) },
        update: {
          mutate: async ({ id, expectedRevision: _, payload, ...fields }: { id: string; [name: string]: unknown }) =>
            answer(id, { ...fields, ...(payload ? { payload } : {}) }),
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
  for (const record of mockServer.records.values()) {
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

it('shows nothing of another account', async () => {
  const payload = await encryptOtpRecord(first, 'a', secrets('New'));
  await change('a', { kind: 'create', fields: { payload, position: 1 } }, 0);
  setActiveAccountId('someone-else');
  expect(pendingOtp()).toEqual([]);
  await loadOtpChanges('someone-else');
  expect(pendingOtp()).toEqual([]);
});
