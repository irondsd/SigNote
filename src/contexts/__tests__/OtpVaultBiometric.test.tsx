/** @jest-environment jsdom */
import '@/test/idb';

import { useState } from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';

import { OtpVaultProvider, useOtpVault } from '@/contexts/OtpVaultContext';
import { BIOMETRIC_LOCK_AFTER_HIDDEN_MS } from '@/contexts/otpVault/useBiometricAutoLock';
import { encryptOtpRecord, type OtpSecrets } from '@/lib/otp/record';
import { replaceRecords, saveVault } from '@/lib/otpStore';
import type { BiometricWrap } from '@/lib/otpBiometric';

const ALICE = 'user-alice';

const listQuery = jest.fn();
const profileQuery = jest.fn();
const unlockWithBiometrics = jest.fn();

jest.mock('next-auth/react', () => ({
  useSession: () => ({ status: 'authenticated', data: { user: { id: 'user-alice' } } }),
}));

jest.mock('@/lib/otpTrpcClient', () => ({
  otpTrpcClient: {
    otp: { list: { query: () => listQuery() } },
    encryption: { profile: { query: () => profileQuery() } },
  },
  handleOtpUnauthorized: async () => false,
  conflictRow: () => null,
}));

jest.mock('@/lib/otpBiometric', () => ({
  unlockWithBiometrics: (...args: unknown[]) => unlockWithBiometrics(...args),
}));

const WRAP: BiometricWrap = { credentialId: 'cred', rpId: 'localhost', salt: 'AA==', iv: 'AA==', wrappedKey: 'AA==' };

const SECRETS: OtpSecrets = {
  v: 1,
  type: 'totp',
  issuer: 'GitHub',
  account: 'me',
  secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
  algorithm: 'SHA1',
  digits: 6,
  period: 30,
} as OtpSecrets;

function Probe() {
  const { phase, records, biometric, unlock, lock } = useOtpVault();
  const [error, setError] = useState('');
  return (
    <div>
      <span data-testid="phase">{phase}</span>
      <span data-testid="count">{records.length}</span>
      <span data-testid="biometric">{String(biometric)}</span>
      <span data-testid="unlock-error">{error}</span>
      <button onClick={() => unlock().catch((err: Error) => setError(err.message))}>unlock</button>
      <button onClick={lock}>lock</button>
    </div>
  );
}

const phase = () => screen.getByTestId('phase').textContent;

async function biometricVault(): Promise<CryptoKey> {
  const key = (await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
    'encrypt',
    'decrypt',
  ])) as CryptoKey;
  const id = 'rec-1';
  const payload = await encryptOtpRecord(key, id, SECRETS);
  const row = {
    userId: ALICE,
    id,
    payload,
    payloadVersion: 1,
    position: 1,
    revision: 1,
    archived: false,
    color: null,
    pattern: null,
    updatedAt: new Date().toISOString(),
    deletedAt: null,
  };
  await saveVault({
    userId: ALICE,
    biometric: WRAP,
    profileId: 'profile-1',
    generation: 0,
    deviceId: 'device-1',
    enrolledAt: 1,
    serverTimeOffsetMs: 0,
  });
  await replaceRecords(ALICE, [row]);
  const { userId: _u, ...wire } = row;
  void _u;
  listQuery.mockResolvedValue({ records: [wire], serverTime: Date.now() });
  return key;
}

beforeEach(() => {
  listQuery.mockReset();
  profileQuery.mockReset();
  unlockWithBiometrics.mockReset();
  profileQuery.mockResolvedValue({ exists: true, profileId: 'profile-1', generation: 0 });
  localStorage.clear();
});

it('opens locked, with nothing decrypted, when the key is behind biometrics', async () => {
  await biometricVault();
  render(
    <OtpVaultProvider>
      <Probe />
    </OtpVaultProvider>,
  );

  await waitFor(() => expect(phase()).toBe('locked'));
  expect(screen.getByTestId('count').textContent).toBe('0');
  expect(screen.getByTestId('biometric').textContent).toBe('true');
  // Locked means no sync either: there is no key to read a snapshot with.
  expect(listQuery).not.toHaveBeenCalled();
});

it('unlocks to the cached codes, and locks back to nothing', async () => {
  const key = await biometricVault();
  unlockWithBiometrics.mockResolvedValue(key);
  render(
    <OtpVaultProvider>
      <Probe />
    </OtpVaultProvider>,
  );
  await waitFor(() => expect(phase()).toBe('locked'));

  await act(async () => screen.getByText('unlock').click());
  await waitFor(() => expect(phase()).toBe('ready'));
  expect(screen.getByTestId('count').textContent).toBe('1');
  expect(unlockWithBiometrics).toHaveBeenCalledWith(WRAP, ALICE);

  act(() => screen.getByText('lock').click());
  expect(phase()).toBe('locked');
  expect(screen.getByTestId('count').textContent).toBe('0');
});

it('stays locked when the biometric check is refused', async () => {
  await biometricVault();
  unlockWithBiometrics.mockRejectedValue(new Error('NotAllowedError'));
  render(
    <OtpVaultProvider>
      <Probe />
    </OtpVaultProvider>,
  );
  await waitFor(() => expect(phase()).toBe('locked'));

  await act(async () => screen.getByText('unlock').click());
  await waitFor(() => expect(screen.getByTestId('unlock-error').textContent).toBe('NotAllowedError'));
  expect(phase()).toBe('locked');
  expect(screen.getByTestId('count').textContent).toBe('0');
});

it('locks after the app spends long enough in the background', async () => {
  const key = await biometricVault();
  unlockWithBiometrics.mockResolvedValue(key);
  render(
    <OtpVaultProvider>
      <Probe />
    </OtpVaultProvider>,
  );
  await waitFor(() => expect(phase()).toBe('locked'));
  await act(async () => screen.getByText('unlock').click());
  await waitFor(() => expect(phase()).toBe('ready'));

  let visibility: DocumentVisibilityState = 'visible';
  jest.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  const now = Date.now();
  const clock = jest.spyOn(Date, 'now');

  // A quick trip away — paste a code into another app and come back.
  clock.mockReturnValue(now);
  visibility = 'hidden';
  act(() => void document.dispatchEvent(new Event('visibilitychange')));
  clock.mockReturnValue(now + 5_000);
  visibility = 'visible';
  act(() => void document.dispatchEvent(new Event('visibilitychange')));
  expect(phase()).toBe('ready');

  // Away past the limit.
  clock.mockReturnValue(now + 10_000);
  visibility = 'hidden';
  act(() => void document.dispatchEvent(new Event('visibilitychange')));
  clock.mockReturnValue(now + 10_000 + BIOMETRIC_LOCK_AFTER_HIDDEN_MS);
  visibility = 'visible';
  act(() => void document.dispatchEvent(new Event('visibilitychange')));
  expect(phase()).toBe('locked');
  expect(screen.getByTestId('count').textContent).toBe('0');

  clock.mockRestore();
});
