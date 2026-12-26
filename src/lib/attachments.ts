import { v7 as uuidv7 } from 'uuid';

import type { FileKeys } from '@/contexts/FileEncryptionContext';
import { accountScopeIsCurrent, activeAccountScope } from '@/lib/accountScope';
import { isOnline } from '@/lib/connectivity';
import { decryptFileBytes, decryptSealFileBytes, encryptFileBytes, encryptSealFileBytes } from '@/lib/crypto';
import { generationHeaders } from '@/lib/encryptionGeneration';
import { extractFileIds, replaceFileIds } from '@/lib/fileIds';
import { classifyFailure } from '@/lib/sync/classifyFailure';
import type { KeptFile } from '@/lib/sync/database';
import type { StoredFile } from '@/lib/sync/files';
import { knownGeneration, vaultGeneration } from '@/lib/sync/sealed';
import { files } from '@/lib/sync/stores';
import { postFile } from '@/lib/sync/uploads';

/** Attachments as the editor deals with them: added and opened with or without a connection. */

/** How a new upload is encrypted: under the vault file key, or a Seal's own note key. */
export type FileEncryptionContext = { mek: CryptoKey } | { sealId: string; noteKey: CryptoKey };

export const NOT_HERE = 'Not on this device. Connect to download it.';
export class NotHereError extends Error {
  constructor() {
    super(NOT_HERE);
    this.name = 'NotHereError';
  }
}

type Stored = Omit<StoredFile, 'file'> & { file: Pick<KeptFile, 'mimeType' | 'encryption'> };

// ─── Adding ──────────────────────────────────────────────────────────────────

/** The file as the server is to have it, under an id of its own. */
export async function prepareFile(
  userId: string,
  { name: filename, type: mimeType, bytes }: { name: string; type: string; bytes: Uint8Array<ArrayBuffer> },
  keys?: FileEncryptionContext,
): Promise<StoredFile> {
  const about = { userId, id: uuidv7(), filename, mimeType, state: 'unsent' as const, at: new Date().toISOString() };
  if (!keys) return { file: { ...about, size: bytes.byteLength }, bytes: bytes.slice().buffer };
  const generation = await knownGeneration();
  const isSeal = 'sealId' in keys;
  const { iv, cipherBytes } = isSeal
    ? await encryptSealFileBytes(keys.noteKey, keys.sealId, bytes)
    : await encryptFileBytes(keys.mek, bytes);
  const encryption = { iv, generation, ...(isSeal && { sealId: keys.sealId }) };
  return { file: { ...about, size: cipherBytes.byteLength, encryption }, bytes: cipherBytes };
}

/**
 * Takes in a file for a note that is being written, and resolves to its id once
 * it is safe: with the server, or on this device, from where it is sent with the
 * note. Rejects with what the server has against it.
 */
export async function addFile(
  file: { name: string; type: string; bytes: Uint8Array<ArrayBuffer> },
  keys?: FileEncryptionContext,
  signal?: AbortSignal,
): Promise<string> {
  const scope = activeAccountScope();
  if (!scope.userId) throw new Error('Upload failed');
  const { userId } = scope;
  const prepared = await prepareFile(userId, file, keys);
  const { id } = prepared.file;
  const isKept = await files
    .keep(prepared.file, prepared.bytes, () => accountScopeIsCurrent(scope))
    .then(() => true)
    .catch(() => false);
  try {
    signal?.throwIfAborted();
    if (isKept && !isOnline()) return id;
    await postFile(prepared, signal);
    if (isKept) await files.uploaded(userId, id).catch(() => undefined);
  } catch (error) {
    const failure = classifyFailure(error);
    // It goes with its note, whenever that is.
    if (isKept && !signal?.aborted && (failure === 'unreachable' || failure === 'broken')) return id;
    if (isKept) await files.drop(userId, [id]).catch(() => undefined);
    throw error;
  }
  return id;
}

/**
 * Encrypts the attachments of a text for another place, where this device has
 * them: under other keys, or at all. The text then mentions the new ones. Those
 * that cannot be read here stay as they are.
 */
export async function moveFiles(html: string, from: FileKeys, to: FileEncryptionContext): Promise<string> {
  const { userId } = activeAccountScope();
  if (!userId) return html;
  const moved = new Map<string, string>();
  for (const id of extractFileIds(html)) {
    const stored = await files.get(userId, id).catch(() => undefined);
    const bytes = stored && (await decryptStored(stored, from).catch(() => null));
    if (!bytes) continue;
    const { filename: name, mimeType: type } = stored.file;
    const next = await prepareFile(userId, { name, type, bytes: new Uint8Array(bytes) }, to);
    await files.keep(next.file, next.bytes);
    moved.set(id, next.file.id);
  }
  return moved.size > 0 ? replaceFileIds(html, moved, 'sealId' in to ? to.sealId : undefined) : html;
}

// ─── Opening ─────────────────────────────────────────────────────────────────

/** The bytes in the clear. A Seal-keyed file is only ever opened by its own Seal. */
export async function decryptStored({ file: { encryption }, bytes }: Stored, keys: FileKeys) {
  if (!encryption) return new Uint8Array(bytes);
  const { iv, sealId } = encryption;
  if (!sealId) {
    if (!keys.mek) throw new Error('Encryption key not available');
    return decryptFileBytes(keys.mek, iv, bytes);
  }
  const { seal } = keys;
  // Anywhere else it is content copied out of that Seal, not something to try other keys on.
  if (seal?.id !== sealId) throw new Error('Attachment belongs to another seal');
  if (!seal.noteKey) throw new Error('Encryption key not available');
  return decryptSealFileBytes(seal.noteKey, sealId, iv, bytes);
}

async function download(id: string, signal?: AbortSignal): Promise<Stored> {
  const scope = activeAccountScope();
  if (!isOnline()) throw new NotHereError();
  const res = await fetch(`/api/files/${id}`, { signal, headers: generationHeaders() });
  if (!res.ok) throw new Error('Failed to fetch file');
  const { headers } = res;
  const generation = Number(headers.get('X-Signote-Encryption-Generation') ?? NaN);
  const bytes = await res.arrayBuffer();

  const isEncrypted = headers.get('X-File-Encrypted') === 'true';
  const iv = headers.get('X-Encryption-IV');
  if (isEncrypted && !iv) throw new Error('Missing encryption IV');
  const sealId = headers.get('X-File-Key-Scope') === 'seal' ? (headers.get('X-File-Key-Note') ?? '') : undefined;
  const mimeType = headers.get(isEncrypted ? 'X-Original-MimeType' : 'Content-Type') ?? 'application/octet-stream';
  const about = { mimeType, ...(isEncrypted && { encryption: { iv: iv!, sealId, generation } }) };

  // For the next time, which may be without a connection.
  if (scope.userId && (!isEncrypted || generation === vaultGeneration())) {
    const file = { ...about, userId: scope.userId, id, filename: filenameIn(headers), state: 'copy' as const };
    await files.keep(file, bytes, () => accountScopeIsCurrent(scope)).catch(() => undefined);
  }
  return { file: about, bytes };
}

function filenameIn(headers: Headers): string {
  const encoded = /filename="([^"]*)"/.exec(headers.get('Content-Disposition') ?? '')?.[1] ?? '';
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded;
  }
}

/** The attachment as a readable blob: from this device if it is here, or from the server. */
export async function fetchFileBlob(id: string, keys: FileKeys, signal?: AbortSignal): Promise<Blob> {
  const { userId } = activeAccountScope();
  const kept = userId ? await files.get(userId, id).catch(() => undefined) : undefined;
  const { encryption } = kept?.file ?? {};
  // The server has it encrypted anew after a key change.
  const isReadable = kept && (!encryption || encryption.generation === vaultGeneration());
  const stored: Stored = isReadable ? kept : await download(id, signal);
  if (isReadable) void files.opened(kept.file.userId, id).catch(() => undefined);
  const bytes = await decryptStored(stored, keys);
  return new Blob([bytes.buffer as ArrayBuffer], { type: stored.file.mimeType });
}
