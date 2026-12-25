/** @jest-environment jsdom */
import { act, renderHook } from '@testing-library/react';
import { toast } from 'sonner';
import { decryptSecretBody } from '@/lib/crypto';
import type { CachedSecretNote } from '@/lib/tiers';
import { useOpenSecret } from '../useOpenSecret';

jest.mock('sonner', () => ({ toast: { error: jest.fn() } }));
jest.mock('@/lib/crypto', () => ({ decryptSecretBody: jest.fn() }));
// The vault is unlocked: a protected action runs straight away.
jest.mock('@/hooks/useProtectedAction', () => ({
  useProtectedAction: ({ open }: { open: (mek: CryptoKey) => Promise<void> }) => ({
    run: () => open({} as CryptoKey),
    passphraseDialog: null,
  }),
}));

const decrypt = jest.mocked(decryptSecretBody);
const encrypted = { _id: 'a', encryptedBody: { alg: 'A256GCM', iv: 'iv', ciphertext: 'ct' } } as CachedSecretNote;
const bodiless = { _id: 'b', encryptedBody: null } as CachedSecretNote;

beforeEach(() => jest.clearAllMocks());

it('opens a Secret with its decrypted body', async () => {
  decrypt.mockResolvedValue('<p>body</p>');
  const { result } = renderHook(() => useOpenSecret());

  await act(() => result.current.open(encrypted));

  expect(result.current.opened).toEqual({ note: encrypted, content: '<p>body</p>' });
  expect(toast.error).not.toHaveBeenCalled();
});

it('shows an error and opens nothing when the body cannot be decrypted', async () => {
  decrypt.mockRejectedValue(new Error('bad key'));
  const { result } = renderHook(() => useOpenSecret());

  await act(() => result.current.open(encrypted));

  expect(result.current.opened).toBeNull();
  expect(toast.error).toHaveBeenCalledTimes(1);
});

it('opens a Secret that has no body as empty', async () => {
  const { result } = renderHook(() => useOpenSecret());

  await act(() => result.current.open(bodiless));

  expect(result.current.opened).toEqual({ note: bodiless, content: '' });
  expect(decrypt).not.toHaveBeenCalled();
});
