'use client';

import {
  ENC_PBKDF2_ITERATIONS,
  ENC_PBKDF2_LENGTH,
  ENC_SESSION_KEY,
  ENC_VERSION,
  HKDF_INFO_DRAFT,
  HKDF_INFO_FILE_ENC,
  HKDF_INFO_OTP_VAULT,
  HKDF_INFO_SEAL_KEY_PREFIX,
  HKDF_INFO_SECRET_BODY,
  HKDF_INFO_VAULT_KEY_ID,
  HKDF_INFO_VERIFY_KEY,
  KEY_CHECK_PLAINTEXT,
  getSealFileAad,
  getSealKeyString,
} from '@/config/constants';
import { type EncryptedPayload, type KdfParams } from '@/types/crypto';

// ─── Encoding helpers ────────────────────────────────────────────────────────

export function toBase64(buf: ArrayBuffer | Uint8Array): string {
  const bytes = new Uint8Array(buf instanceof ArrayBuffer ? buf : buf);
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 8192)));
  }
  return btoa(chunks.join(''));
}

export function fromBase64(b64: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)) as Uint8Array<ArrayBuffer>;
}

export function encodeUtf8(str: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(str) as Uint8Array<ArrayBuffer>;
}

export function decodeUtf8(buf: ArrayBuffer): string {
  return new TextDecoder().decode(buf);
}

// ─── Core primitives ─────────────────────────────────────────────────────────

export function xor32(a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> {
  if (a.length !== 32 || b.length !== 32) throw new Error('xor32: both inputs must be 32 bytes');
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = a[i] ^ b[i];
  return out;
}

export async function deriveDeviceShare(
  passphrase: string,
  saltB64: string,
  kdfParams: KdfParams,
): Promise<Uint8Array> {
  const salt = fromBase64(saltB64);
  const keyMaterial = await crypto.subtle.importKey('raw', encodeUtf8(passphrase), 'PBKDF2', false, ['deriveBits']);

  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      hash: kdfParams.hash,
      salt,
      iterations: kdfParams.iterations,
    },
    keyMaterial,
    kdfParams.length * 8, // bits
  );

  return new Uint8Array(bits);
}

/** Import raw MEK bytes as an HKDF base key */
export async function importMEK(mekBytes: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', mekBytes, 'HKDF', false, ['deriveKey', 'deriveBits']);
}

// ─── HKDF derivations ────────────────────────────────────────────────────────

async function hkdfDeriveAesKey(baseMek: CryptoKey, info: string): Promise<CryptoKey> {
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(32), // empty salt — info provides domain separation
      info: encodeUtf8(info),
    },
    baseMek,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function deriveSecretBodyKey(mek: CryptoKey): Promise<CryptoKey> {
  return hkdfDeriveAesKey(mek, HKDF_INFO_SECRET_BODY);
}

async function deriveVerifyKey(mek: CryptoKey): Promise<CryptoKey> {
  return hkdfDeriveAesKey(mek, HKDF_INFO_VERIFY_KEY);
}

export async function deriveSealWrapKey(mek: CryptoKey, sealId: string): Promise<CryptoKey> {
  return hkdfDeriveAesKey(mek, getSealKeyString(sealId));
}

/**
 * The authenticator's working key. Domain-separated from the note tiers on
 * purpose: this key is the one that gets persisted on a trusted device, and
 * possession of it must not reveal the MEK or reach Secrets, Seals or files
 * (security invariant 3). HKDF is one-way and `hkdfDeriveAesKey` already
 * returns a non-extractable AES-GCM key, which is exactly the shape needed.
 *
 * It survives a passphrase change and a recovery-file restore, because both
 * keep the MEK and recompute `serverShare` instead. Only an encryption-profile
 * reset replaces the MEK, and that invalidates every enrolled device by design.
 */
export async function deriveOtpVaultKey(mek: CryptoKey): Promise<CryptoKey> {
  return hkdfDeriveAesKey(mek, HKDF_INFO_OTP_VAULT);
}

/**
 * The same key as {@link deriveOtpVaultKey}, as raw bytes.
 *
 * Exists for one caller: biometric unlock, which has to encrypt the key under
 * a passkey-derived key before storing it, and a non-extractable key cannot be
 * encrypted. The caller zeroes the bytes once they are wrapped.
 */
export async function deriveOtpVaultKeyBits(mek: CryptoKey): Promise<Uint8Array> {
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(32),
      info: encodeUtf8(HKDF_INFO_OTP_VAULT),
    },
    mek,
    256,
  );
  return new Uint8Array(bits);
}

/** Imports {@link deriveOtpVaultKeyBits} output as the non-extractable working key. */
export async function importOtpVaultKey(bits: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', bits as BufferSource, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

/**
 * Stable, portable identity for a vault's MEK.
 *
 * This is deliberately a one-way, domain-separated HKDF output rather than a
 * hash of an encryption payload: payload IVs are random, while an identifier
 * must survive passphrase changes, recovery and migration to another SigNote
 * deployment. It is not an encryption key and is safe to store beside the
 * profile and inside an encrypted backup manifest.
 */
export async function deriveVaultKeyId(mek: CryptoKey): Promise<string> {
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(32),
      info: encodeUtf8(HKDF_INFO_VAULT_KEY_ID),
    },
    mek,
    256,
  );
  return toBase64(bits).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// ─── AES-GCM primitives ──────────────────────────────────────────────────────

export async function encryptAesGcm(key: CryptoKey, plaintext: string, aad?: string): Promise<EncryptedPayload> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const additionalData = aad ? encodeUtf8(aad) : undefined;

  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, ...(additionalData && { additionalData }) },
    key,
    encodeUtf8(plaintext),
  );

  return {
    alg: 'A256GCM',
    iv: toBase64(iv),
    ciphertext: toBase64(ciphertext),
  };
}

export async function decryptAesGcm(key: CryptoKey, payload: EncryptedPayload, aad?: string): Promise<string> {
  const iv = fromBase64(payload.iv);
  const ciphertext = fromBase64(payload.ciphertext);
  const additionalData = aad ? encodeUtf8(aad) : undefined;

  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, ...(additionalData && { additionalData }) },
    key,
    ciphertext,
  );

  return decodeUtf8(plaintext);
}

export async function encryptBytesAesGcm(
  key: CryptoKey,
  plaintextBytes: Uint8Array<ArrayBuffer>,
  aad?: string,
): Promise<EncryptedPayload> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const additionalData = aad ? encodeUtf8(aad) : undefined;

  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, ...(additionalData && { additionalData }) },
    key,
    plaintextBytes,
  );

  return {
    alg: 'A256GCM',
    iv: toBase64(iv),
    ciphertext: toBase64(ciphertext),
  };
}

export async function decryptBytesAesGcm(
  key: CryptoKey,
  payload: EncryptedPayload,
  aad?: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const iv = fromBase64(payload.iv);
  const ciphertext = fromBase64(payload.ciphertext);
  const additionalData = aad ? encodeUtf8(aad) : undefined;

  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, ...(additionalData && { additionalData }) },
    key,
    ciphertext,
  );

  return new Uint8Array(plaintext);
}

// ─── Key check ───────────────────────────────────────────────────────────────

export async function createKeyCheck(mek: CryptoKey): Promise<EncryptedPayload> {
  const verifyKey = await deriveVerifyKey(mek);
  return encryptAesGcm(verifyKey, KEY_CHECK_PLAINTEXT);
}

/** Returns true if passphrase is correct (key check decrypts to known constant) */
export async function verifyKeyCheck(mek: CryptoKey, keyCheck: EncryptedPayload): Promise<boolean> {
  try {
    const verifyKey = await deriveVerifyKey(mek);
    const plaintext = await decryptAesGcm(verifyKey, keyCheck);
    return plaintext === KEY_CHECK_PLAINTEXT;
  } catch {
    return false;
  }
}

// ─── Draft encryption ────────────────────────────────────────────────────────

/**
 * Key for the local draft checkpoints an open editor writes to `localStorage`.
 *
 * Domain-separated like every other working key, and derived *once* when an
 * editor opens — while the MEK is still there. The editor then keeps
 * checkpointing through a soft or hard lock without it, so auto-lock never
 * costs the user their typing.
 *
 * Only the body is encrypted with it: `secret_notes.title` and
 * `seal_notes.title` are plaintext columns on the server, so a draft is
 * protected exactly as well as the row it is about to become.
 */
export async function deriveDraftKey(mek: CryptoKey): Promise<CryptoKey> {
  return hkdfDeriveAesKey(mek, HKDF_INFO_DRAFT);
}

export async function encryptDraftContent(key: CryptoKey, plaintext: string): Promise<EncryptedPayload> {
  return encryptAesGcm(key, plaintext);
}

export async function decryptDraftContent(mek: CryptoKey, payload: EncryptedPayload): Promise<string> {
  return decryptAesGcm(await deriveDraftKey(mek), payload);
}

// ─── Secret body encryption ──────────────────────────────────────────────────

export async function encryptSecretBody(mek: CryptoKey, plaintext: string): Promise<EncryptedPayload> {
  const secretBodyKey = await deriveSecretBodyKey(mek);
  return encryptAesGcm(secretBodyKey, plaintext);
}

export async function decryptSecretBody(mek: CryptoKey, payload: EncryptedPayload): Promise<string> {
  const secretBodyKey = await deriveSecretBodyKey(mek);
  return decryptAesGcm(secretBodyKey, payload);
}

// ─── Seal body encryption ────────────────────────────────────────────────────

type SealEncryptResult = {
  encryptedBody: EncryptedPayload;
  wrappedNoteKey: EncryptedPayload;
};

/** A fresh random Note Encryption Key (NEK). The caller zeroes it when done. */
export function generateSealKey(): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(32));
}

/**
 * The key a Seal without one gets. It follows from the MEK and the Seal's id, so
 * that two devices which both write the first text, not knowing of each other,
 * use the same key: only one wrapper is stored, and it has to open both texts.
 * The caller zeroes it when done.
 */
export async function deriveFirstSealKey(mek: CryptoKey, sealId: string): Promise<Uint8Array<ArrayBuffer>> {
  const info = encodeUtf8(`${HKDF_INFO_SEAL_KEY_PREFIX}:${sealId}`);
  return new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info }, mek, 256),
  );
}

/** That key, wrapped. */
export async function mintFirstSealKey(mek: CryptoKey, sealId: string): Promise<EncryptedPayload> {
  const nek = await deriveFirstSealKey(mek, sealId);
  try {
    return await wrapSealKey(mek, sealId, nek);
  } finally {
    nek.fill(0);
  }
}

/** Wraps a raw NEK under this Seal's wrapping key, bound to the Seal id. */
export async function wrapSealKey(
  mek: CryptoKey,
  sealId: string,
  nek: Uint8Array<ArrayBuffer>,
): Promise<EncryptedPayload> {
  return encryptBytesAesGcm(await deriveSealWrapKey(mek, sealId), nek, getSealKeyString(sealId));
}

/**
 * Unwraps a Seal's NEK into a non-extractable working key. This is the key
 * both the body and the Seal's attachments are encrypted under; the raw bytes
 * are zeroed before returning.
 */
export async function importSealKey(
  mek: CryptoKey,
  sealId: string,
  wrappedNoteKey: EncryptedPayload,
): Promise<CryptoKey> {
  const aad = getSealKeyString(sealId);
  const nek = await decryptBytesAesGcm(await deriveSealWrapKey(mek, sealId), wrappedNoteKey, aad);
  try {
    if (nek.length !== 32) throw new Error('Invalid Seal key');
    return await crypto.subtle.importKey('raw', nek, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  } finally {
    nek.fill(0);
  }
}

/**
 * Encrypts a new Seal body. Pass `nek` when the key already exists — a new
 * Seal mints it when the editor opens, so attachments uploaded before the
 * first save are under the same key the body is about to be.
 */
export async function encryptSealBody(
  mek: CryptoKey,
  plaintext: string,
  sealId: string,
  nek: Uint8Array<ArrayBuffer> = generateSealKey(),
): Promise<SealEncryptResult> {
  const aad = getSealKeyString(sealId);
  const nekKey = await crypto.subtle.importKey('raw', nek, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const encryptedBody = await encryptAesGcm(nekKey, plaintext, aad);
  const wrappedNoteKey = await wrapSealKey(mek, sealId, nek);

  return { encryptedBody, wrappedNoteKey };
}

/**
 * Re-encrypts a seal body under its *existing* NEK. Edits must use this rather
 * than encryptSealBody: version history stores ciphertext-only snapshots and
 * relies on the head's wrappedNoteKey decrypting every historical body, so the
 * NEK must never rotate during ordinary edits. Full vault rotation separately
 * stages a fresh wrapper and every retained body before atomic activation.
 */
export async function encryptSealBodyWithExistingKey(
  mek: CryptoKey,
  plaintext: string,
  sealId: string,
  wrappedNoteKey: EncryptedPayload,
): Promise<SealEncryptResult> {
  const aad = getSealKeyString(sealId);

  const sealWrapKey = await deriveSealWrapKey(mek, sealId);
  const nekBytes = await decryptBytesAesGcm(sealWrapKey, wrappedNoteKey, aad);
  const nekKey = await crypto.subtle.importKey('raw', nekBytes, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);

  const encryptedBody = await encryptAesGcm(nekKey, plaintext, aad);

  return { encryptedBody, wrappedNoteKey };
}

/** Encrypts a body for saving: under the Seal's own key if it has one yet, else its first. */
export async function encryptSealForSave(
  mek: CryptoKey,
  plaintext: string,
  sealId: string,
  wrappedNoteKey: EncryptedPayload | null,
): Promise<SealEncryptResult> {
  return encryptSealBodyWithExistingKey(
    mek,
    plaintext,
    sealId,
    wrappedNoteKey ?? (await mintFirstSealKey(mek, sealId)),
  );
}

export async function decryptSealBody(
  mek: CryptoKey,
  encryptedBody: EncryptedPayload,
  wrappedNoteKey: EncryptedPayload,
  sealId: string,
): Promise<string> {
  const aad = getSealKeyString(sealId);

  // Derive seal wrapping key
  const sealWrapKey = await deriveSealWrapKey(mek, sealId);

  // Unwrap NEK
  const nekBytes = await decryptBytesAesGcm(sealWrapKey, wrappedNoteKey, aad);

  // Import NEK for decryption
  const nekKey = await crypto.subtle.importKey('raw', nekBytes, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);

  // Decrypt body
  return decryptAesGcm(nekKey, encryptedBody, aad);
}

// ─── File encryption ────────────────────────────────────────────────────────

export async function deriveFileEncKey(mek: CryptoKey): Promise<CryptoKey> {
  return hkdfDeriveAesKey(mek, HKDF_INFO_FILE_ENC);
}

export async function encryptFileBytes(
  mek: CryptoKey,
  plainBytes: Uint8Array<ArrayBuffer>,
): Promise<{ iv: string; cipherBytes: ArrayBuffer }> {
  const fileKey = await deriveFileEncKey(mek);
  const iv = crypto.getRandomValues(new Uint8Array(12));

  const cipherBytes = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, fileKey, plainBytes);

  return { iv: toBase64(iv), cipherBytes };
}

export async function decryptFileBytes(mek: CryptoKey, ivB64: string, cipherBytes: ArrayBuffer): Promise<Uint8Array> {
  const fileKey = await deriveFileEncKey(mek);
  const iv = fromBase64(ivB64);

  const plainBytes = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, fileKey, cipherBytes);

  return new Uint8Array(plainBytes);
}

/** A Seal attachment, under the Seal's own NEK (see `importSealKey`). */
export async function encryptSealFileBytes(
  noteKey: CryptoKey,
  sealId: string,
  plainBytes: Uint8Array<ArrayBuffer>,
): Promise<{ iv: string; cipherBytes: ArrayBuffer }> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const additionalData = encodeUtf8(getSealFileAad(sealId));
  const cipherBytes = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, noteKey, plainBytes);

  return { iv: toBase64(iv), cipherBytes };
}

export async function decryptSealFileBytes(
  noteKey: CryptoKey,
  sealId: string,
  ivB64: string,
  cipherBytes: ArrayBuffer,
): Promise<Uint8Array> {
  const additionalData = encodeUtf8(getSealFileAad(sealId));
  const plainBytes = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromBase64(ivB64), additionalData },
    noteKey,
    cipherBytes,
  );

  return new Uint8Array(plainBytes);
}

// ─── Default KDF params ──────────────────────────────────────────────────────

export function getDefaultKdfParams(): KdfParams {
  return {
    name: 'PBKDF2',
    hash: 'SHA-256',
    iterations: ENC_PBKDF2_ITERATIONS,
    length: ENC_PBKDF2_LENGTH,
  };
}

export function generateSalt(): string {
  return toBase64(crypto.getRandomValues(new Uint8Array(32)));
}

export function generateServerShare(): string {
  return toBase64(crypto.getRandomValues(new Uint8Array(32)));
}

export function getEncVersion(): number {
  return ENC_VERSION;
}

// ─── Session storage helpers ─────────────────────────────────────────────────

export function saveDeviceShare(deviceShare: Uint8Array): void {
  sessionStorage.setItem(ENC_SESSION_KEY, toBase64(deviceShare));
}

export function loadDeviceShare(): Uint8Array | null {
  const stored = sessionStorage.getItem(ENC_SESSION_KEY);
  if (!stored) return null;
  try {
    return fromBase64(stored);
  } catch {
    return null;
  }
}

export function clearDeviceShare(): void {
  sessionStorage.removeItem(ENC_SESSION_KEY);
}
