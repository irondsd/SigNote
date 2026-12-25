import { and, eq, exists, gt, gte, inArray, isNotNull, isNull, or, sum } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import { ALLOWED_MIME_TYPES, MAX_ENCRYPTED_FILE_SIZE, MAX_FILE_SIZE, MAX_USER_STORAGE } from '@/config/fileConstants';
import { getDb, type Db } from '@/db/client';
import { currentRequestGeneration, withVaultRead, withVaultWrite } from '@/db/encryptionState';
import { fileAttachments, sealNotes, type FileKeyScope, type NoteTier } from '@/db/schema';
import { NOTE_TIERS, TIER_TABLES } from '@/db/tierTables';
import { deleteFromS3, uploadToS3 } from '@/server/storage/s3';

type RawFile = typeof fileAttachments.$inferSelect;

/** An attachment as the API sees it, with the encryption generation it was read under. */
type FileAttachment = Omit<RawFile, 'id'> & { _id: string; generation: number };

const toAttachment = ({ id, ...rest }: RawFile, generation: number): FileAttachment => ({
  _id: id,
  ...rest,
  generation,
});

/** Attachment bytes counted against `MAX_USER_STORAGE`. The caller holds the account fence. */
export async function storageUsed(db: Db, userId: string): Promise<number> {
  const [row] = await db
    .select({ total: sum(fileAttachments.size) })
    .from(fileAttachments)
    .where(and(eq(fileAttachments.userId, userId), isNull(fileAttachments.deletedAt)));
  return Number(row?.total ?? 0);
}

/**
 * Validates which key an upload claims to be under. A Seal-keyed file must be
 * encrypted and name its Seal; a vault file names none. The Seal need not exist
 * yet — a new Seal's id is minted in the browser before its first save.
 */
export function resolveFileKeyBinding(input: {
  encrypted?: boolean;
  keyScope?: string | null;
  keyNoteId?: string | null;
}): { keyScope: FileKeyScope; keyNoteId: string | null } {
  const keyScope = input.keyScope || 'vault';
  if (keyScope === 'vault' && !input.keyNoteId) return { keyScope, keyNoteId: null };
  if (keyScope === 'seal' && input.encrypted && input.keyNoteId && input.keyNoteId.length <= 64) {
    return { keyScope, keyNoteId: input.keyNoteId };
  }
  throw new Error('Invalid file key binding');
}

export async function createFileAttachment(
  userId: string,
  file: {
    filename: string;
    size: number;
    mimeType: string;
    buffer: Buffer;
    encrypted?: boolean;
    encryptionIv?: string;
    keyScope?: string | null;
    keyNoteId?: string | null;
  },
): Promise<FileAttachment> {
  const binding = resolveFileKeyBinding(file);
  return withVaultWrite(userId, async () => {
    const sizeLimit = file.encrypted ? MAX_ENCRYPTED_FILE_SIZE : MAX_FILE_SIZE;
    if (file.buffer.length > sizeLimit) {
      throw new Error('File too large');
    }
    if (!file.encrypted && !ALLOWED_MIME_TYPES.has(file.mimeType)) {
      throw new Error('File type not allowed');
    }

    if ((await storageUsed(getDb(), userId)) + file.size > MAX_USER_STORAGE) {
      throw new Error('Storage quota exceeded');
    }

    const fileId = uuidv7();
    const s3Key = file.encrypted
      ? `uploads/${userId}/${fileId}/encrypted`
      : `uploads/${userId}/${fileId}/${file.filename}`;
    const s3ContentType = file.encrypted ? 'application/octet-stream' : file.mimeType;

    // The account lock is deliberately held across the external upload and the
    // publication insert. This makes the final DB write a fenced publication:
    // begin/activation cannot snapshot the account between quota check, upload,
    // and pointer creation. Activation itself never performs S3 I/O.
    await uploadToS3(s3Key, file.buffer, s3ContentType);
    try {
      const rows = await getDb()
        .insert(fileAttachments)
        .values({
          id: fileId,
          userId,
          filename: file.filename,
          size: file.size,
          mimeType: file.mimeType,
          s3Key,
          encrypted: file.encrypted ?? false,
          encryptionIv: file.encryptionIv ?? null,
          ...binding,
          createdAt: new Date(),
        })
        .returning();

      return toAttachment(rows[0], currentRequestGeneration());
    } catch (err) {
      // A DB publication failure must not leave a live object for orphan
      // cleanup to discover later. The delete is best effort; the fenced row
      // was never published, so a retry cannot activate this object.
      try {
        await deleteFromS3(s3Key);
      } catch {
        // The cleanup worker can only see DB rows, so there is no safe durable
        // claim to enqueue here. Log enough context for the storage provider's
        // own lifecycle cleanup without returning it to the caller.
        console.error('[files upload orphan]', { userId, s3Key });
      }
      throw err;
    }
  });
}

/** Whether the attachment's note is in this tier, and neither deleted nor self-destructed. */
function belongsToLiveNote(db: Db, tier: NoteTier, userId: string) {
  const { heads } = TIER_TABLES[tier];
  return and(
    eq(fileAttachments.noteTier, tier),
    exists(
      db
        .select({ id: heads.id })
        .from(heads)
        .where(
          and(
            eq(heads.id, fileAttachments.noteId),
            eq(heads.userId, userId),
            isNull(heads.deletedAt),
            or(isNull(heads.expiresAt), gt(heads.expiresAt, new Date())),
          ),
        ),
    ),
  );
}

export async function getFileAttachment(id: string, userId: string): Promise<FileAttachment | null> {
  return withVaultRead(userId, async ({ generation }) => {
    const db = getDb();
    const rows = await db
      .select()
      .from(fileAttachments)
      .where(
        and(
          eq(fileAttachments.id, id),
          eq(fileAttachments.userId, userId),
          isNull(fileAttachments.deletedAt),
          or(
            // Uploads are created before the note is saved and linked.
            and(isNull(fileAttachments.noteId), isNull(fileAttachments.noteTier)),
            ...NOTE_TIERS.map((tier) => belongsToLiveNote(db, tier, userId)),
          ),
        ),
      )
      .limit(1);
    return rows[0] ? toAttachment(rows[0], generation) : null;
  });
}

export async function deleteFileAttachment(id: string, userId: string): Promise<FileAttachment | null> {
  return withVaultWrite(userId, async () => {
    const rows = await getDb()
      .update(fileAttachments)
      .set({ deletedAt: new Date() })
      .where(and(eq(fileAttachments.id, id), eq(fileAttachments.userId, userId), isNull(fileAttachments.deletedAt)))
      .returning();
    return rows[0] ? toAttachment(rows[0], currentRequestGeneration()) : null;
  });
}

export async function linkFilesToNote(
  userId: string,
  noteId: string,
  noteTier: NoteTier,
  fileIds: string[],
): Promise<void> {
  if (!fileIds.length) return;
  await withVaultWrite(userId, async () => {
    const db = getDb();
    // A Seal-keyed file opens only under its own Seal's key, so it links only to
    // that Seal — and only once the Seal stores the key (a wrapper-less Seal
    // would leave it unreadable, and give key rotation nothing to re-key it
    // under). Anything else is skipped like any other foreign id.
    const keyAllowed =
      noteTier === 'seal'
        ? or(
            eq(fileAttachments.keyScope, 'vault'),
            and(
              eq(fileAttachments.keyScope, 'seal'),
              eq(fileAttachments.keyNoteId, noteId),
              exists(
                db
                  .select({ id: sealNotes.id })
                  .from(sealNotes)
                  .where(
                    and(eq(sealNotes.userId, userId), eq(sealNotes.id, noteId), isNotNull(sealNotes.wrappedNoteKey)),
                  ),
              ),
            ),
          )
        : eq(fileAttachments.keyScope, 'vault');
    await db
      .update(fileAttachments)
      .set({ noteId, noteTier })
      .where(
        and(
          inArray(fileAttachments.id, fileIds),
          eq(fileAttachments.userId, userId),
          isNull(fileAttachments.deletedAt),
          keyAllowed,
        ),
      );
  });
}

/**
 * Deletes a note's files along with it, under the note's own `deletedAt`. Note
 * ids are unique per account, so the owner is part of the key.
 */
export async function softDeleteFilesByNoteId(noteId: string, userId: string, deletedAt: Date): Promise<void> {
  await withVaultWrite(userId, async () => {
    await getDb()
      .update(fileAttachments)
      .set({ deletedAt })
      .where(
        and(eq(fileAttachments.noteId, noteId), eq(fileAttachments.userId, userId), isNull(fileAttachments.deletedAt)),
      );
  });
}

/**
 * Brings back the files that were deleted with their note at `noteDeletedAt`.
 * A file removed from the note before that stays deleted, and so does one whose
 * stored object is already gone. `>=` rather than `=` because files used to be
 * stamped a moment after their note.
 */
export async function restoreFilesByNoteId(noteId: string, userId: string, noteDeletedAt: Date): Promise<void> {
  await withVaultWrite(userId, async () => {
    await getDb()
      .update(fileAttachments)
      .set({ deletedAt: null })
      .where(
        and(
          eq(fileAttachments.noteId, noteId),
          eq(fileAttachments.userId, userId),
          gte(fileAttachments.deletedAt, noteDeletedAt),
          isNull(fileAttachments.storageDeletedAt),
        ),
      );
  });
}

export async function deleteFilesByUserId(userId: string): Promise<void> {
  await withVaultWrite(userId, async () => {
    await getDb()
      .update(fileAttachments)
      .set({ deletedAt: new Date() })
      .where(and(eq(fileAttachments.userId, userId), isNull(fileAttachments.deletedAt)));
  });
}
