import type { FileStore, StoredFile } from './files';
import type { KeptFile } from './database';
import { extractFileIds } from '@/lib/fileIds';
import { generationHeaders } from '@/lib/encryptionGeneration';
import type { PendingOp } from './types';

/** Getting attachments to the server: each before the note that mentions it. */

/** After this long the server is asked again whether it still has an upload that no note came for. */
const TRUSTED_FOR_MS = 24 * 60 * 60 * 1000;

const CODES: Record<number, string> = {
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  409: 'CONFLICT',
  429: 'TOO_MANY_REQUESTS',
};

/** Sends one file. Fails like a tRPC call does, so that `classifyFailure` can tell what it means. */
export async function postFile({ file, bytes }: StoredFile, signal?: AbortSignal): Promise<void> {
  const { id, userId, filename, mimeType, encryption } = file;
  const form = new FormData();
  form.append('id', id);
  form.append('account', userId);
  form.append('file', new Blob([bytes], encryption ? undefined : { type: mimeType }), filename);
  if (encryption) {
    form.append('originalMimeType', mimeType);
    form.append('encrypted', 'true');
    form.append('encryptionIv', encryption.iv);
    if (encryption.sealId) {
      form.append('keyScope', 'seal');
      form.append('keyNoteId', encryption.sealId);
    }
  }
  const response = await fetch('/api/files', { method: 'POST', body: form, headers: generationHeaders(), signal });
  const body = (await response.json().catch(() => null)) as { fileId?: string; error?: string } | null;
  if (response.ok && body?.fileId === id) return;
  // Without our own words it was somebody else who answered.
  if (response.ok || !body?.error) throw new Error('Upload failed');
  const { status } = response;
  const code = CODES[status] ?? (status >= 500 ? 'INTERNAL_SERVER_ERROR' : 'BAD_REQUEST');
  throw Object.assign(new Error(body.error), { data: { code } });
}

/** The attachments a change brings along. */
export function filesIn(op: PendingOp): string[] {
  const text = op.kind === 'content' ? op.text : op.kind === 'create' ? op.note : null;
  if (!text) return [];
  return [...new Set([...(text.fileIds ?? []), ...extractFileIds(text.content ?? '')])];
}

/** Those of them that, as far as this device knows, no note on the server has yet. */
export async function filesNotSettled(op: PendingOp, files: FileStore, userId: string): Promise<string[]> {
  const known = await Promise.all(filesIn(op).map((id) => files.about(userId, id).catch(() => undefined)));
  return known.flatMap((file) => (file && file.state !== 'copy' ? [file.id] : []));
}

type Uploads = { files: FileStore; userId: string; generation: () => number; post?: typeof postFile };

/** Makes sure that the server has the attachments of a change that is about to be sent. */
export async function sendFilesOf(
  op: PendingOp,
  { files, userId, generation, post = postFile }: Uploads,
): Promise<void> {
  const isMissing = (file: KeptFile) =>
    file.state === 'unsent' || (file.state === 'uploaded' && Date.now() - Date.parse(file.at) > TRUSTED_FOR_MS);
  for (const id of filesIn(op)) {
    // Without a disk nothing was kept, and then it has been sent already.
    const file = await files.about(userId, id).catch(() => undefined);
    if (!file || !isMissing(file)) continue;
    // Never what was made with replaced keys. If the server has it, that is encrypted anew already.
    if (file.encryption && file.encryption.generation !== generation()) continue;
    const stored = await files.get(userId, id);
    if (!stored) continue;
    await post(stored);
    await files.uploaded(userId, id);
  }
}
