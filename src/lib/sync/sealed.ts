import type { EncryptedPayload } from '@/types/crypto';

import {
  decryptSealBody,
  decryptSecretBody,
  encryptSealForSave,
  encryptSecretBody,
  mintFirstSealKey,
} from '@/lib/crypto';
import { boundGenerationUser, currentGeneration, INITIAL_GENERATION } from '@/lib/encryptionGeneration';
import { syncGeneration } from '@/lib/encryptionGenerationClient';
import { extractFileIds } from '@/lib/fileIds';
import type { NoteText } from './types';

/**
 * Texts of Secrets and Seals in the only form that may be stored or sent. Each
 * says which generation's keys made it: after a key change nobody could read it.
 */

/** The generation this device is at. One that never heard of a key change is at the first. */
export const vaultGeneration = (): number => currentGeneration() ?? INITIAL_GENERATION;

/** A device that has just signed in may have opened the vault before it learned the number. */
async function knownGeneration(): Promise<number> {
  const userId = boundGenerationUser();
  if (currentGeneration() === null && userId) await syncGeneration(userId);
  return vaultGeneration();
}

export type SealedSecret = { encryptedBody: EncryptedPayload | null; fileIds: string[]; generation: number };
export type SealedSeal = SealedSecret & { wrappedNoteKey: EncryptedPayload };

/** An empty body is stored as no body at all, not as encrypted nothing. */
const isEmpty = (html: string) => !html.trim();

export async function sealSecret(mek: CryptoKey, html: string): Promise<SealedSecret> {
  const generation = await knownGeneration();
  const encryptedBody = isEmpty(html) ? null : await encryptSecretBody(mek, html);
  return { encryptedBody, fileIds: extractFileIds(html), generation };
}

/**
 * `wrappedNoteKey` is the Seal's own key, which never changes once it has one:
 * version history stores ciphertext only, all of it under this key. An empty
 * Seal gets its key too, so that no later text has to choose one.
 */
export async function sealSeal(
  mek: CryptoKey,
  html: string,
  sealId: string,
  wrappedNoteKey: EncryptedPayload | null | undefined,
): Promise<SealedSeal> {
  const generation = await knownGeneration();
  const key = wrappedNoteKey ?? (await mintFirstSealKey(mek, sealId));
  const { encryptedBody } = isEmpty(html) ? { encryptedBody: null } : await encryptSealForSave(mek, html, sealId, key);
  return { encryptedBody, wrappedNoteKey: key, fileIds: extractFileIds(html), generation };
}

type Opened = { tier: 'secrets' | 'seals'; noteId: string; text: NoteText; oldMek: CryptoKey; mek: CryptoKey };

/** The same text under the keys the account has now. `currentKey` is that of a Seal the server already has. */
export async function reseal(
  { tier, noteId, text, oldMek, mek }: Opened,
  currentKey?: EncryptedPayload | null,
): Promise<NoteText> {
  const { encryptedBody, wrappedNoteKey, title } = text;
  if (!encryptedBody) return text;
  if (tier === 'secrets') {
    const { generation: _generation, ...body } = await sealSecret(mek, await decryptSecretBody(oldMek, encryptedBody));
    return { title, ...body };
  }
  if (!wrappedNoteKey) throw new Error('SEAL_WITHOUT_KEY');
  const html = await decryptSealBody(oldMek, encryptedBody, wrappedNoteKey, noteId);
  const { generation: _generation, ...body } = await sealSeal(mek, html, noteId, currentKey);
  return { title, ...body };
}
