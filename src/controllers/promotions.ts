import { and, asc, desc, eq, inArray, isNull, type SQL } from 'drizzle-orm';

import { POSITION_STEP } from '@/config/constants';
import { leaveTombstones, nextRev } from '@/db/changes';
import { getDb, type Db } from '@/db/client';
import { currentRequestGeneration, withVaultRead, withVaultWrite } from '@/db/encryptionState';
import { fileAttachments, notes, noteVersions, secretNotes, secretNoteVersions, type NoteTier } from '@/db/schema';
import { TIER_TABLES } from '@/db/tierTables';
import { extractFileIds } from '@/lib/fileIds';
import type { EncryptedPayload } from '@/types/crypto';
import { filesUsedBy, reconcileFiles } from './fileMentions';

export type PromotionErrorCode = 'NOT_FOUND' | 'CONFLICT' | 'BURN_ARMED' | 'INVALID_FILES';

export class PromotionError extends Error {
  constructor(readonly code: PromotionErrorCode) {
    super(code);
    this.name = 'PromotionError';
  }
}

/** `fileIds`: the attachments the body mentions, after replacement. Older clients leave them out. */
type EncryptedVersion = { id: string; encryptedBody: EncryptedPayload | null; fileIds?: string[] };
type FileReplacement = { sourceId: string; encryptedId: string };

/** What the browser sends back once it has re-encrypted everything `prepare…` gave it. */
type PromotionInput = {
  id: string;
  /** The `updatedAt` it encrypted from; anything newer would be lost. */
  expectedUpdatedAt: string;
  encryptedBody: EncryptedPayload | null;
  fileIds?: string[];
  versions: EncryptedVersion[];
  fileReplacements: FileReplacement[];
};

const liveNote = (tier: NoteTier, userId: string, id: string) => {
  const { heads } = TIER_TABLES[tier];
  return and(eq(heads.id, id), eq(heads.userId, userId), isNull(heads.deletedAt));
};
const versionsOf = (tier: NoteTier, userId: string, id: string) => {
  const { versions } = TIER_TABLES[tier];
  return and(eq(versions.userId, userId), eq(versions.noteId, id));
};
const filesById = (userId: string, ids: string[]) =>
  and(eq(fileAttachments.userId, userId), inArray(fileAttachments.id, ids));
/** Uploaded, but not part of any note yet. */
const unlinkedFiles = (userId: string, ids: string[]) =>
  and(
    filesById(userId, ids),
    isNull(fileAttachments.noteId),
    isNull(fileAttachments.noteTier),
    isNull(fileAttachments.deletedAt),
    eq(fileAttachments.uploading, false),
  );

function assertPromotable<Head extends { burnAfterReading: boolean; expiresAt: Date | null }>(
  head: Head | undefined,
): asserts head is Head {
  if (!head) throw new PromotionError('NOT_FOUND');
  if (head.burnAfterReading && head.expiresAt) throw new PromotionError('BURN_ARMED');
}

/** Exactly one distinct replacement for every source file, and nothing else. */
const assertReplacementSet = (sourceIds: string[], replacements: FileReplacement[]): string[] => {
  const replacementBySource = new Map(replacements.map((item) => [item.sourceId, item.encryptedId]));
  const encryptedIds = replacements.map((item) => item.encryptedId);
  if (
    replacementBySource.size !== replacements.length ||
    new Set(encryptedIds).size !== encryptedIds.length ||
    sourceIds.length !== replacements.length ||
    sourceIds.some((id) => !replacementBySource.has(id))
  ) {
    throw new PromotionError('INVALID_FILES');
  }
  return encryptedIds;
};

const assertVersionSet = (storedIds: string[], supplied: EncryptedVersion[]): void => {
  const suppliedIds = supplied.map((version) => version.id);
  if (
    new Set(suppliedIds).size !== suppliedIds.length ||
    storedIds.length !== suppliedIds.length ||
    storedIds.some((id, index) => id !== suppliedIds[index])
  ) {
    throw new PromotionError('CONFLICT');
  }
};

const attachmentsToPromote = async (db: Db, tier: NoteTier, userId: string, id: string) =>
  (await filesUsedBy(db, userId, { tier, id })).map(({ id: _id, filename, size, mimeType, encrypted }) => ({
    _id,
    filename,
    size,
    mimeType,
    encrypted,
  }));

export async function prepareNotePromotion(userId: string, id: string) {
  return withVaultRead(userId, async ({ generation }) => {
    const db = getDb();
    const [note] = await db
      .select()
      .from(notes)
      .where(liveNote('note', userId, id))
      .limit(1);
    assertPromotable(note);

    const [versions, attachments] = await Promise.all([
      db
        .select({ _id: noteVersions.id, content: noteVersions.content, createdAt: noteVersions.createdAt })
        .from(noteVersions)
        .where(versionsOf('note', userId, id))
        .orderBy(asc(noteVersions.seq)),
      attachmentsToPromote(db, 'note', userId, id),
    ]);

    return {
      note: { _id: note.id, content: note.content, updatedAt: note.updatedAt, generation },
      versions: versions.map((version) => ({ ...version, generation })),
      attachments,
    };
  });
}

export async function prepareSecretPromotion(userId: string, id: string) {
  return withVaultRead(userId, async ({ generation }) => {
    const db = getDb();
    const [secret] = await db
      .select()
      .from(secretNotes)
      .where(liveNote('secret', userId, id))
      .limit(1);
    assertPromotable(secret);

    const [versions, attachments] = await Promise.all([
      db
        .select({
          _id: secretNoteVersions.id,
          encryptedBody: secretNoteVersions.encryptedBody,
          createdAt: secretNoteVersions.createdAt,
        })
        .from(secretNoteVersions)
        .where(versionsOf('secret', userId, id))
        .orderBy(asc(secretNoteVersions.seq)),
      // Every one is re-encrypted under the new Seal's own key before the move.
      attachmentsToPromote(db, 'secret', userId, id),
    ]);

    return {
      secret: { _id: secret.id, encryptedBody: secret.encryptedBody, updatedAt: secret.updatedAt, generation },
      versions: versions.map((version) => ({ ...version, generation })),
      attachments,
    };
  });
}

type Move = {
  from: 'note' | 'secret';
  to: 'secret' | 'seal';
  /** The new head's content columns. */
  content: { encryptedBody: EncryptedPayload | null; wrappedNoteKey?: EncryptedPayload | null };
  /** Files the destination tier can't open as they are. The rest just change tier. */
  needsReplacement: (file: { encrypted: boolean }) => boolean;
  /** Which key a replacement has to be under for the destination to open it. */
  replacementKey: SQL | undefined;
};

/**
 * Moves a note up one tier: the same note, under the same id, with its history,
 * tags and attachments. The server never sees both sides of the encryption, so
 * all it can check is that everything it handed out came back, once each.
 */
async function promote(userId: string, input: PromotionInput, move: Move) {
  return withVaultWrite(userId, async () => {
    const db = getDb();
    const { id } = input;
    const source = TIER_TABLES[move.from];
    const target = TIER_TABLES[move.to];

    const [head] = await db
      .select()
      .from(source.heads)
      .where(liveNote(move.from, userId, id))
      .limit(1);
    assertPromotable(head);
    if (head.updatedAt.getTime() !== new Date(input.expectedUpdatedAt).getTime()) throw new PromotionError('CONFLICT');

    const [taken] = await db
      .select({ id: target.heads.id })
      .from(target.heads)
      .where(and(eq(target.heads.userId, userId), eq(target.heads.id, id)));
    if (taken) throw new PromotionError('CONFLICT');

    const versions = await db
      .select()
      .from(source.versions)
      .where(versionsOf(move.from, userId, id))
      .orderBy(asc(source.versions.seq));
    assertVersionSet(
      versions.map((version) => version.id),
      input.versions,
    );

    const files = await filesUsedBy(db, userId, { tier: move.from, id });
    const replacedIds = files.filter(move.needsReplacement).map((file) => file.id);
    const replacementIds = assertReplacementSet(replacedIds, input.fileReplacements);
    if (replacementIds.length > 0) {
      // A Seal's files open only with its own key, so it has to be stored too.
      if (move.to === 'seal' && !move.content.wrappedNoteKey) throw new PromotionError('INVALID_FILES');
      const usable = await db
        .select({ id: fileAttachments.id })
        .from(fileAttachments)
        .where(and(unlinkedFiles(userId, replacementIds), eq(fileAttachments.encrypted, true), move.replacementKey));
      if (usable.length !== replacementIds.length) throw new PromotionError('INVALID_FILES');
    }

    // Where the browser did not say, what the old body mentioned with its
    // attachments replaced. A Note that never recorded it is read now.
    const replacement = new Map(input.fileReplacements.map((item) => [item.sourceId, item.encryptedId]));
    const mentions = (reported: string[] | undefined, body: { fileIds: string[] | null; content?: unknown }) => {
      const before = body.fileIds ?? (typeof body.content === 'string' ? extractFileIds(body.content) : null);
      return reported ?? before?.map((fileId) => replacement.get(fileId) ?? fileId) ?? null;
    };

    const [top] = await db
      .select({ position: target.heads.position })
      .from(target.heads)
      .where(and(eq(target.heads.userId, userId), isNull(target.heads.deletedAt)))
      .orderBy(desc(target.heads.position))
      .limit(1);

    const rev = await nextRev(db, userId);
    const promoted = {
      id,
      userId,
      title: head.title,
      ...move.content,
      fileIds: mentions(input.fileIds, head),
      position: (top?.position ?? 0) + POSITION_STEP,
      createdAt: head.createdAt,
      updatedAt: head.updatedAt,
      archived: head.archived,
      snoozedUntil: head.snoozedUntil,
      color: head.color,
      pattern: head.pattern,
      pinned: head.pinned,
      expiresAt: head.expiresAt,
      burnAfterReading: head.burnAfterReading,
      rev,
      contentRev: rev,
    };
    await db.insert(target.heads).values(promoted);

    if (versions.length > 0) {
      const encryptedById = new Map(input.versions.map((version) => [version.id, version]));
      const history = versions.map((version) => ({
        id: version.id,
        userId,
        noteId: id,
        title: version.title,
        encryptedBody: encryptedById.get(version.id)?.encryptedBody ?? null,
        fileIds: mentions(encryptedById.get(version.id)?.fileIds, version),
        createdAt: version.createdAt,
      }));
      await db.insert(target.versions).values(history);
    }

    const tags = await db
      .select()
      .from(source.tags)
      .where(and(eq(source.tags.userId, userId), eq(source.tags.noteId, id)));
    if (tags.length > 0) await db.insert(target.tags).values(tags);

    // Filed here explicitly for the bodies whose mentions are unknown. The
    // originals are left to the notes that still mention them, if any.
    if (replacementIds.length > 0) {
      await db.update(fileAttachments).set({ noteId: id, noteTier: move.to }).where(filesById(userId, replacementIds));
    }

    await db.delete(source.heads).where(and(eq(source.heads.id, id), eq(source.heads.userId, userId)));
    await leaveTombstones(db, userId, move.from, [{ id, reason: 'moved' }], rev);
    await reconcileFiles(userId);
    return { id, archived: head.archived, generation: currentRequestGeneration() };
  });
}

export const promoteNoteToSecret = (userId: string, input: PromotionInput) =>
  promote(userId, input, {
    from: 'note',
    to: 'secret',
    content: { encryptedBody: input.encryptedBody },
    needsReplacement: (file) => !file.encrypted,
    // A Secret decrypts with the vault file key; a Seal-keyed upload would link
    // fine and then never open.
    replacementKey: eq(fileAttachments.keyScope, 'vault'),
  });

export async function promoteSecretToSeal(
  userId: string,
  input: PromotionInput & { wrappedNoteKey: EncryptedPayload | null },
) {
  return promote(userId, input, {
    from: 'secret',
    to: 'seal',
    content: { encryptedBody: input.encryptedBody, wrappedNoteKey: input.wrappedNoteKey },
    // A Seal's attachments are under its own note key, not the vault's: every
    // Secret file needs a replacement uploaded under that key, bound to this
    // Seal.
    needsReplacement: () => true,
    replacementKey: and(eq(fileAttachments.keyScope, 'seal'), eq(fileAttachments.keyNoteId, input.id)),
  });
}
