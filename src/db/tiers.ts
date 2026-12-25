import { extractFileIds } from '@/lib/fileIds';
import type { EncryptedPayload } from '@/types/crypto';
import {
  noteTags,
  notes,
  noteVersions,
  sealNotes,
  sealNoteTags,
  sealNoteVersions,
  secretNotes,
  secretNoteTags,
  secretNoteVersions,
} from './schema';
import { makeTierRepo } from './tier';

type EncryptedContent = { encryptedBody: EncryptedPayload | null };

const samePayload = (a: EncryptedPayload | null, b: EncryptedPayload | null): boolean => {
  if (a === null || b === null) return a === b;
  return a.alg === b.alg && a.iv === b.iv && a.ciphertext === b.ciphertext;
};

const sameEncrypted = (a: { title: string } & EncryptedContent, b: { title: string } & EncryptedContent): boolean =>
  a.title === b.title && samePayload(a.encryptedBody, b.encryptedBody);

/** What the Secret and Seal bodies have in common: opaque here, unless there is none. */
const encryptedBody = {
  mentionedFiles: (content: EncryptedContent) => (content.encryptedBody ? null : []),
  sameBody: (a: EncryptedContent, b: EncryptedContent) => samePayload(a.encryptedBody, b.encryptedBody),
};

/** Tier 1: plaintext content, searchable along with the title. */
export const noteTier = makeTierRepo<{ content: string }, { content: string }>({
  tier: 'note',
  table: notes,
  versionTable: noteVersions,
  tagTable: noteTags,
  classifyEdit: (head, next) => (head.title === next.title && head.content === next.content ? 'skip' : 'record'),
  mentionedFiles: ({ content }) => extractFileIds(content),
  sameBody: (a, b) => a.content === b.content,
});

/** Tier 2: the body is ciphertext under the session's shared key. */
export const secretTier = makeTierRepo<EncryptedContent, EncryptedContent>({
  tier: 'secret',
  table: secretNotes,
  versionTable: secretNoteVersions,
  tagTable: secretNoteTags,
  // Re-encryption changes the IV, so this only skips a genuinely identical
  // payload, not a re-save of the same plaintext.
  classifyEdit: (head, next) => (sameEncrypted(head, next) ? 'skip' : 'record'),
  ...encryptedBody,
});

/**
 * Tier 3: ciphertext under a per-note key, itself wrapped with the MEK. History
 * leaves the wrapped key out: the per-note key never rotates, so the head's
 * decrypts every version body and a restore must not touch it.
 */
export const sealTier = makeTierRepo<EncryptedContent & { wrappedNoteKey: EncryptedPayload | null }, EncryptedContent>({
  tier: 'seal',
  table: sealNotes,
  versionTable: sealNoteVersions,
  tagTable: sealNoteTags,
  // A change to the wrapped key alone is written through without a version.
  classifyEdit: (head, next) => (sameEncrypted(head, next) ? 'save' : 'record'),
  ...encryptedBody,
});
