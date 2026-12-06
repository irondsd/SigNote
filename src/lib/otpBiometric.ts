'use client';

/**
 * Biometric unlock for the Authenticator on a trusted device.
 *
 * Browsers expose Face ID / Touch ID / fingerprint to a web app only through
 * WebAuthn, so the gate is a passkey. Its PRF extension returns a secret only
 * after the platform has verified the user, and that secret (through HKDF) is
 * the key the Authenticator's vault key is encrypted under. A device enrolled
 * this way stores no usable key at all: without the biometric check there is
 * nothing to decrypt the codes with — not just a screen in the way.
 *
 * The passkey is the account's ordinary sign-in passkey where one already lives
 * on this device; otherwise one is created and registered as a sign-in method,
 * so the user ends up with a single "SigNote" passkey that does both. Unlocking
 * never contacts the server, which is what keeps codes available offline.
 *
 * iOS only runs a WebAuthn call started directly from a tap, so every ceremony
 * here is meant to be invoked straight from a click handler, with anything that
 * needs the network fetched beforehand.
 */

import {
  base64URLStringToBuffer,
  bufferToBase64URLString,
  type PublicKeyCredentialCreationOptionsJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/browser';

import { encodeUtf8, fromBase64, importOtpVaultKey, toBase64 } from '@/lib/crypto';

/** Stored on the vault entry in place of the raw key. Nothing here is secret. */
export type BiometricWrap = {
  /** base64url credential id of the passkey that unlocks this device. */
  credentialId: string;
  /** The RP id the passkey is scoped to, kept so unlocking needs no network. */
  rpId: string;
  /** base64 PRF input. Random per enrollment. */
  salt: string;
  /** base64 AES-GCM IV and ciphertext of the 32-byte vault key. */
  iv: string;
  wrappedKey: string;
};

export type BiometricErrorKind =
  /** The user dismissed the prompt, or no passkey was available to answer it. */
  | 'cancelled'
  /** A passkey answered, but it lives on another device (QR / security key). */
  | 'not-on-device'
  /** The passkey provider does not support PRF, so it cannot hold a key. */
  | 'no-prf'
  /** The passkey belongs to a different SigNote account. */
  | 'wrong-account'
  /** A SigNote passkey already exists here but did not answer the request. */
  | 'already-registered'
  /** The stored wrap could not be opened — the passkey changed or was replaced. */
  | 'unwrap-failed'
  | 'unsupported'
  | 'failed';

export class BiometricError extends Error {
  constructor(
    readonly kind: BiometricErrorKind,
    message: string,
  ) {
    super(message);
    this.name = 'BiometricError';
  }
}

const KEK_INFO = 'signote/otp-biometric-kek/v1';
const TIMEOUT_MS = 120_000;

// ─── Support ────────────────────────────────────────────────────────────────

/**
 * Whether this device can offer biometric unlock: a user-verifying platform
 * authenticator, and no explicit "no" on PRF. Browsers that do not implement
 * `getClientCapabilities` are given the benefit of the doubt; enrollment then
 * reports `no-prf` if the passkey cannot deliver.
 */
export async function isBiometricUnlockSupported(): Promise<boolean> {
  try {
    if (typeof window === 'undefined' || !window.PublicKeyCredential) return false;
    const pkc = window.PublicKeyCredential as typeof PublicKeyCredential & {
      getClientCapabilities?: () => Promise<Record<string, boolean | undefined>>;
    };
    if (!(await pkc.isUserVerifyingPlatformAuthenticatorAvailable())) return false;
    if (typeof pkc.getClientCapabilities === 'function') {
      const caps = await pkc.getClientCapabilities();
      if (caps['extension:prf'] === false) return false;
    }
    return true;
  } catch {
    return false;
  }
}

// ─── Ceremonies ─────────────────────────────────────────────────────────────

type PrfOutputs = { results?: { first?: BufferSource }; enabled?: boolean };

function readPrf(credential: PublicKeyCredential): { first: Uint8Array | null; enabled: boolean | undefined } {
  const ext = credential.getClientExtensionResults() as { prf?: PrfOutputs };
  const first = ext.prf?.results?.first;
  let bytes: Uint8Array | null = null;
  if (first instanceof ArrayBuffer) bytes = new Uint8Array(first.slice(0));
  else if (first && ArrayBuffer.isView(first)) {
    bytes = new Uint8Array(first.buffer, first.byteOffset, first.byteLength).slice();
  }
  return { first: bytes, enabled: ext.prf?.enabled };
}

function classify(error: unknown): BiometricError {
  if (error instanceof BiometricError) return error;
  const name = error instanceof Error ? error.name : '';
  if (name === 'NotAllowedError' || name === 'AbortError') {
    return new BiometricError('cancelled', 'The passkey prompt was dismissed.');
  }
  if (name === 'InvalidStateError') {
    return new BiometricError('already-registered', 'A SigNote passkey already exists on this device.');
  }
  if (name === 'NotSupportedError' || name === 'SecurityError') {
    return new BiometricError('unsupported', 'This browser cannot use a passkey here.');
  }
  return new BiometricError('failed', error instanceof Error ? error.message : 'The passkey request failed.');
}

function randomSalt(): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(32));
}

async function getAssertion(params: {
  rpId: string;
  salt: Uint8Array<ArrayBuffer>;
  credentialId?: string;
}): Promise<PublicKeyCredential> {
  let credential: Credential | null;
  try {
    credential = await navigator.credentials.get({
      publicKey: {
        // The assertion is never sent anywhere — only the PRF output is used —
        // so a local random challenge is enough.
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        rpId: params.rpId,
        allowCredentials: params.credentialId
          ? [{ type: 'public-key', id: base64URLStringToBuffer(params.credentialId) }]
          : [],
        userVerification: 'required',
        timeout: TIMEOUT_MS,
        extensions: { prf: { eval: { first: params.salt } } } as AuthenticationExtensionsClientInputs,
      },
    });
  } catch (error) {
    throw classify(error);
  }
  if (!(credential instanceof PublicKeyCredential)) throw new BiometricError('cancelled', 'No passkey was used.');
  return credential;
}

export type PrfResult = { credentialId: string; prf: Uint8Array; salt: Uint8Array<ArrayBuffer>; rpId: string };

/**
 * Asks for any SigNote passkey on this device and checks it is this account's
 * and lives here. The passkey's user handle is the account id, set when it was
 * registered (`makeRegistrationOptions`).
 */
export async function prfFromExistingPasskey(params: { rpId: string; userId: string }): Promise<PrfResult> {
  const salt = randomSalt();
  const credential = await getAssertion({ rpId: params.rpId, salt });
  const response = credential.response as AuthenticatorAssertionResponse;
  const handle = response.userHandle ? new TextDecoder().decode(response.userHandle) : null;
  if (handle !== params.userId) {
    throw new BiometricError('wrong-account', 'That passkey belongs to a different SigNote account.');
  }
  if (credential.authenticatorAttachment && credential.authenticatorAttachment !== 'platform') {
    throw new BiometricError('not-on-device', 'That passkey is on another device.');
  }
  const { first } = readPrf(credential);
  if (!first) throw new BiometricError('no-prf', 'This passkey cannot unlock codes.');
  return { credentialId: bufferToBase64URLString(credential.rawId), prf: first, salt, rpId: params.rpId };
}

export type CreatedPasskey = {
  credentialId: string;
  rpId: string;
  salt: Uint8Array<ArrayBuffer>;
  /** Present when the platform evaluates PRF at creation. iOS does not, so a
   *  second tap ({@link prfFromCredential}) fetches it. */
  prf: Uint8Array | null;
  /** False when the provider said outright that this passkey has no PRF. The
   *  passkey is still a perfectly good sign-in method. */
  prfEnabled: boolean | undefined;
  /** For `passkeys.finishRegistration`, with the PRF output stripped. */
  registration: RegistrationResponseJSON;
};

/** Creates a platform passkey, asking for its PRF output in the same prompt. */
export async function createPasskeyWithPrf(
  optionsJSON: PublicKeyCredentialCreationOptionsJSON,
): Promise<CreatedPasskey> {
  const salt = randomSalt();
  const rpId = optionsJSON.rp.id ?? window.location.hostname;
  let credential: Credential | null;
  try {
    credential = await navigator.credentials.create({
      publicKey: {
        ...(optionsJSON as unknown as PublicKeyCredentialCreationOptions),
        challenge: base64URLStringToBuffer(optionsJSON.challenge),
        user: { ...optionsJSON.user, id: base64URLStringToBuffer(optionsJSON.user.id) },
        excludeCredentials: optionsJSON.excludeCredentials?.map((c) => ({
          type: 'public-key' as const,
          id: base64URLStringToBuffer(c.id),
        })),
        authenticatorSelection: {
          ...optionsJSON.authenticatorSelection,
          // This passkey has to answer on this device; a QR handoff to another
          // phone would make unlocking depend on that phone.
          authenticatorAttachment: 'platform',
          userVerification: 'required',
        },
        extensions: { prf: { eval: { first: salt } } } as AuthenticationExtensionsClientInputs,
      },
    });
  } catch (error) {
    throw classify(error);
  }
  if (!(credential instanceof PublicKeyCredential)) throw new BiometricError('cancelled', 'No passkey was created.');

  const response = credential.response as AuthenticatorAttestationResponse;
  const { first, enabled } = readPrf(credential);
  return {
    credentialId: bufferToBase64URLString(credential.rawId),
    rpId,
    salt,
    prf: first,
    prfEnabled: first ? true : enabled,
    registration: toRegistrationJSON(credential, response),
  };
}

function toRegistrationJSON(
  credential: PublicKeyCredential,
  response: AuthenticatorAttestationResponse,
): RegistrationResponseJSON {
  const optional = <T>(fn: () => T): T | undefined => {
    try {
      return fn();
    } catch {
      return undefined;
    }
  };
  const publicKey = optional(() => response.getPublicKey());
  const authData = optional(() => response.getAuthenticatorData());
  return {
    id: credential.id,
    rawId: bufferToBase64URLString(credential.rawId),
    type: 'public-key',
    response: {
      attestationObject: bufferToBase64URLString(response.attestationObject),
      clientDataJSON: bufferToBase64URLString(response.clientDataJSON),
      transports: optional(() => response.getTransports()) as RegistrationResponseJSON['response']['transports'],
      publicKeyAlgorithm: optional(() => response.getPublicKeyAlgorithm()),
      publicKey: publicKey ? bufferToBase64URLString(publicKey) : undefined,
      authenticatorData: authData ? bufferToBase64URLString(authData) : undefined,
    },
    // The PRF output is key material. It never leaves the device.
    clientExtensionResults: {},
    authenticatorAttachment: (credential.authenticatorAttachment ?? undefined) as
      RegistrationResponseJSON['authenticatorAttachment'] | undefined,
  };
}

/** Evaluates PRF on one known passkey. Used for unlocking and after creation. */
export async function prfFromCredential(params: {
  rpId: string;
  credentialId: string;
  salt: Uint8Array<ArrayBuffer>;
}): Promise<Uint8Array> {
  const credential = await getAssertion(params);
  if (bufferToBase64URLString(credential.rawId) !== params.credentialId) {
    throw new BiometricError('unwrap-failed', 'A different passkey answered.');
  }
  const { first } = readPrf(credential);
  if (!first) throw new BiometricError('no-prf', 'This passkey cannot unlock codes.');
  return first;
}

// ─── Wrapping ───────────────────────────────────────────────────────────────

async function deriveKek(prf: Uint8Array): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', prf as BufferSource, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: encodeUtf8(KEK_INFO) },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/** Binds the ciphertext to its account and passkey so it cannot be swapped. */
const aadFor = (userId: string, credentialId: string) => encodeUtf8(`signote/otp-biometric:${userId}:${credentialId}`);

export async function wrapVaultKey(params: {
  keyBits: Uint8Array;
  prf: PrfResult;
  userId: string;
}): Promise<BiometricWrap> {
  const { keyBits, prf, userId } = params;
  const kek = await deriveKek(prf.prf);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aadFor(userId, prf.credentialId) },
    kek,
    keyBits as BufferSource,
  );
  prf.prf.fill(0);
  return {
    credentialId: prf.credentialId,
    rpId: prf.rpId,
    salt: toBase64(prf.salt),
    iv: toBase64(iv),
    wrappedKey: toBase64(ciphertext),
  };
}

export async function unwrapVaultKey(wrap: BiometricWrap, prf: Uint8Array, userId: string): Promise<CryptoKey> {
  const kek = await deriveKek(prf);
  prf.fill(0);
  let bits: Uint8Array;
  try {
    bits = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: fromBase64(wrap.iv), additionalData: aadFor(userId, wrap.credentialId) },
        kek,
        fromBase64(wrap.wrappedKey),
      ),
    );
  } catch {
    throw new BiometricError('unwrap-failed', 'This passkey no longer unlocks codes on this device.');
  }
  try {
    return await importOtpVaultKey(bits);
  } finally {
    bits.fill(0);
  }
}

/** The whole unlock: one biometric prompt, then a non-extractable key. */
export async function unlockWithBiometrics(wrap: BiometricWrap, userId: string): Promise<CryptoKey> {
  const prf = await prfFromCredential({
    rpId: wrap.rpId,
    credentialId: wrap.credentialId,
    salt: fromBase64(wrap.salt),
  });
  return unwrapVaultKey(wrap, prf, userId);
}
