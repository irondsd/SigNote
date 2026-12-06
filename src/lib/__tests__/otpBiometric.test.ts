import { decryptAesGcm, deriveOtpVaultKey, deriveOtpVaultKeyBits, encryptAesGcm, importMEK } from '@/lib/crypto';
import { BiometricError, unwrapVaultKey, wrapVaultKey, type PrfResult } from '@/lib/otpBiometric';

const USER = 'user-alice';

const mek = () => importMEK(crypto.getRandomValues(new Uint8Array(32)));

const prfResult = (prf = crypto.getRandomValues(new Uint8Array(32))): PrfResult => ({
  credentialId: 'cred-1',
  rpId: 'localhost',
  salt: crypto.getRandomValues(new Uint8Array(32)),
  prf,
});

describe('deriveOtpVaultKeyBits', () => {
  it('is the same key as deriveOtpVaultKey', async () => {
    const m = await mek();
    const { importOtpVaultKey } = await import('@/lib/crypto');
    const fromBits = await importOtpVaultKey(await deriveOtpVaultKeyBits(m));
    const derived = await deriveOtpVaultKey(m);

    // Interchangeable both ways: a device enrolled with biometrics must read
    // every record a plain enrollment (or another device) wrote.
    expect(await decryptAesGcm(derived, await encryptAesGcm(fromBits, 'seed'))).toBe('seed');
    expect(await decryptAesGcm(fromBits, await encryptAesGcm(derived, 'seed'))).toBe('seed');
    expect(fromBits.extractable).toBe(false);
  });
});

describe('wrapVaultKey / unwrapVaultKey', () => {
  it('round-trips to the working key with the same PRF output', async () => {
    const m = await mek();
    const prfBytes = crypto.getRandomValues(new Uint8Array(32));
    const wrap = await wrapVaultKey({
      keyBits: await deriveOtpVaultKeyBits(m),
      prf: prfResult(prfBytes.slice()),
      userId: USER,
    });

    const key = await unwrapVaultKey(wrap, prfBytes.slice(), USER);
    expect(key.extractable).toBe(false);
    expect(await decryptAesGcm(key, await encryptAesGcm(await deriveOtpVaultKey(m), 'seed'))).toBe('seed');
  });

  it('stores nothing that decrypts without the PRF output', async () => {
    const keyBits = await deriveOtpVaultKeyBits(await mek());
    const wrap = await wrapVaultKey({ keyBits: keyBits.slice(), prf: prfResult(), userId: USER });

    expect(Object.keys(wrap).sort()).toEqual(['credentialId', 'iv', 'rpId', 'salt', 'wrappedKey']);
    expect(JSON.stringify(wrap)).not.toContain(Buffer.from(keyBits).toString('base64'));
  });

  it('refuses a different PRF output', async () => {
    const wrap = await wrapVaultKey({
      keyBits: await deriveOtpVaultKeyBits(await mek()),
      prf: prfResult(),
      userId: USER,
    });
    const attempt = unwrapVaultKey(wrap, crypto.getRandomValues(new Uint8Array(32)), USER);
    await expect(attempt).rejects.toBeInstanceOf(BiometricError);
    await expect(attempt).rejects.toMatchObject({ kind: 'unwrap-failed' });
  });

  it('binds the wrap to its account and passkey', async () => {
    const prfBytes = crypto.getRandomValues(new Uint8Array(32));
    const wrap = await wrapVaultKey({
      keyBits: await deriveOtpVaultKeyBits(await mek()),
      prf: prfResult(prfBytes.slice()),
      userId: USER,
    });

    await expect(unwrapVaultKey(wrap, prfBytes.slice(), 'user-bob')).rejects.toMatchObject({
      kind: 'unwrap-failed',
    });
    await expect(unwrapVaultKey({ ...wrap, credentialId: 'cred-2' }, prfBytes.slice(), USER)).rejects.toMatchObject({
      kind: 'unwrap-failed',
    });
  });

  it('zeroes the PRF output it was handed', async () => {
    const prf = prfResult();
    await wrapVaultKey({ keyBits: await deriveOtpVaultKeyBits(await mek()), prf, userId: USER });
    expect(prf.prf.every((b) => b === 0)).toBe(true);
  });
});
