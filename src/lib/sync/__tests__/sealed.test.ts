import { decryptSealBody, decryptSecretBody, importMEK } from '@/lib/crypto';
import { reseal, sealSeal, sealSecret } from '../sealed';

const newMek = () => importMEK(crypto.getRandomValues(new Uint8Array(32)));
const FILE = '0190a0a0-0000-7000-8000-000000000001';

let mek: CryptoKey;
beforeAll(async () => {
  mek = await newMek();
});

describe('sealing', () => {
  it('gives a Secret as ciphertext, with the files it mentions', async () => {
    const { encryptedBody, fileIds, generation } = await sealSecret(mek, '<p>hidden</p>');
    expect(JSON.stringify(encryptedBody)).not.toContain('hidden');
    expect(await decryptSecretBody(mek, encryptedBody!)).toBe('<p>hidden</p>');
    expect(fileIds).toEqual([]);
    expect(generation).toBe(0);
  });

  it('an empty body is no body, but a Seal gets its key', async () => {
    expect((await sealSecret(mek, ' ')).encryptedBody).toBeNull();
    const seal = await sealSeal(mek, '', FILE, null);
    expect(seal.encryptedBody).toBeNull();
    expect(seal.wrappedNoteKey).toBeTruthy();
  });

  it('two devices that write to a Seal without a key choose the same one', async () => {
    const one = await sealSeal(mek, 'one', FILE, null);
    const two = await sealSeal(mek, 'two', FILE, null);
    // Either wrapped key opens both texts, so it does not matter which one is kept.
    expect(await decryptSealBody(mek, one.encryptedBody!, two.wrappedNoteKey, FILE)).toBe('one');
    expect(await decryptSealBody(mek, two.encryptedBody!, one.wrappedNoteKey, FILE)).toBe('two');
  });

  it('keeps the key a Seal has', async () => {
    const { wrappedNoteKey } = await sealSeal(mek, 'one', FILE, null);
    const next = await sealSeal(mek, 'two', FILE, wrappedNoteKey);
    expect(next.wrappedNoteKey).toEqual(wrappedNoteKey);
  });
});

describe('after a key change', () => {
  it('opens a text with the old keys and seals it with the new', async () => {
    const [oldMek, noteId] = [mek, FILE];
    const now = await newMek();

    const secret = await sealSecret(oldMek, 'a secret');
    const text = await reseal({ tier: 'secrets', noteId, oldMek, mek: now, text: { title: 't', ...secret } });
    expect(text.title).toBe('t');
    expect(text).not.toHaveProperty('generation');
    expect(await decryptSecretBody(now, text.encryptedBody!)).toBe('a secret');

    const seal = await sealSeal(oldMek, 'a seal', noteId, null);
    // What the server has for this Seal now, wrapped anew by the device that changed the keys.
    const { wrappedNoteKey } = await sealSeal(now, 'server', noteId, null);
    const sealed = await reseal(
      { tier: 'seals', noteId, oldMek, mek: now, text: { title: 't', ...seal } },
      wrappedNoteKey,
    );
    expect(sealed.wrappedNoteKey).toEqual(wrappedNoteKey);
    expect(await decryptSealBody(now, sealed.encryptedBody!, wrappedNoteKey, noteId)).toBe('a seal');
  });

  it('refuses a wrong old key', async () => {
    const secret = await sealSecret(mek, 'a secret');
    const wrong = await newMek();
    await expect(
      reseal({ tier: 'secrets', noteId: FILE, oldMek: wrong, mek, text: { title: 't', ...secret } }),
    ).rejects.toThrow();
  });
});
