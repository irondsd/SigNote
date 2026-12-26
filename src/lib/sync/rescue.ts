import { moveFiles } from '@/lib/attachments';
import { acquireVaultKeyFromMaterial } from '@/lib/vaultKey';
import { getQueryClient } from '@/utils/getQueryClient';
import { v7 as uuidv7 } from 'uuid';

import { applyOps } from './applyPending';
import { addChange, discardChange, oldKeysFor, rewriteChange } from './client';
import { knownNote } from './queryLists';
import { reseal, sealSecret, vaultGeneration } from './sealed';
import type { NoteQueue, NoteText, PendingOp } from './types';

/** Ways out for a blocked text that take more than sending it once more. */

export const textOfChange = (op: PendingOp): NoteText | null =>
  op.kind === 'content' ? op.text : op.kind === 'create' ? op.note : null;

/** Whether this device kept what the old passphrase needs. */
export async function canReopen({ userId }: NoteQueue, { problem }: PendingOp): Promise<boolean> {
  return problem?.generation !== undefined && !!(await oldKeysFor(userId, problem.generation).catch(() => undefined));
}

/** Encrypts a text made with replaced keys with those of today, and sends it. */
export async function reopenChange(
  queue: NoteQueue,
  op: PendingOp,
  { oldPassphrase, mek }: { oldPassphrase: string; mek: CryptoKey },
): Promise<void> {
  const { tier, noteId, userId } = queue;
  const text = textOfChange(op);
  const material = op.problem?.generation !== undefined && (await oldKeysFor(userId, op.problem.generation));
  if (!text || !material || tier === 'notes') throw new Error('This change cannot be opened any more.');

  const { mek: oldMek } = await acquireVaultKeyFromMaterial(oldPassphrase, material);
  const currentKey = tier === 'seals' && op.kind === 'content' ? knownSealKey(noteId) : null;
  await rewriteChange(queue, op.id, await reseal({ tier, noteId, text, oldMek, mek, moveFiles }, currentKey));
}

/** The text has to be encrypted with the key that the Seal's other texts have. */
function knownSealKey(noteId: string) {
  const seal = knownNote(getQueryClient(), 'seals', noteId);
  if (!seal) throw new Error('Open the list with this Seal first, so that its key is known.');
  return seal.wrappedNoteKey;
}

/** A Note became a Secret elsewhere. Its edit follows, encrypted, and the Secret keeps both texts. */
export async function followToSecrets(queue: NoteQueue, op: PendingOp, mek: CryptoKey): Promise<void> {
  const { title, content = '' } = textOfChange(op) ?? {};
  const { generation, ...body } = await sealSecret(mek, await moveFiles(content, { mek: null }, { mek }));
  await addChange({
    tier: 'secrets',
    noteId: queue.noteId,
    change: { kind: 'content', text: { title, ...body } },
    from: { contentRev: 0 },
    generation,
  });
  await discardChange(queue, op.id);
}

/** A Secret became a Seal elsewhere. Its edit is a Secret still, and stays one. */
export async function keepAsNewSecret(queue: NoteQueue, op: PendingOp): Promise<void> {
  const text = textOfChange(op);
  const note = applyOps(queue.confirmed, [op], queue.noteId);
  if (!text || !note) return;
  const { title, color, pattern, tags, position } = note;
  await addChange({
    tier: 'secrets',
    noteId: uuidv7(),
    change: { kind: 'create', note: { ...text, title, color, pattern, tags, position } },
    generation: queue.generation ?? vaultGeneration(),
  });
  await discardChange(queue, op.id);
}
