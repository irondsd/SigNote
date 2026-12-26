import { and, eq, exists, gt, inArray, isNull, or, sum } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import {
  ALLOWED_MIME_TYPES,
  MAX_ENCRYPTED_FILE_SIZE,
  MAX_FILE_SIZE,
  MAX_USER_STORAGE,
  UNSAVED_UPLOAD_MS,
  UPLOAD_LEASE_MS,
} from '@/config/fileConstants';
import { getDb, type Db } from '@/db/client';
import { currentRequestGeneration, withVaultMaintenance, withVaultRead, withVaultWrite } from '@/db/encryptionState';
import { fileAttachments, type FileKeyScope, type NoteTier } from '@/db/schema';
import { NOTE_TIERS, TIER_TABLES } from '@/db/tierTables';
import { uploadToS3 } from '@/server/storage/s3';
import { isFileInUse, reconcileFiles } from './fileMentions';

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
  throw new UploadError('INVALID', 'Invalid file key binding');
}

/** An upload that will not do as it is, however often it is tried. */
export class UploadError extends Error {
  constructor(
    readonly code: 'TOO_LARGE' | 'TYPE_NOT_ALLOWED' | 'QUOTA_EXCEEDED' | 'INVALID',
    message: string,
  ) {
    super(message);
    this.name = 'UploadError';
  }
}

const ownFile = (userId: string, id: string) => and(eq(fileAttachments.userId, userId), eq(fileAttachments.id, id));

/**
 * Stores an upload in three steps, so that an object is never without a row:
 * the row, marked as uploading; the object, sent outside any transaction; and
 * the confirmation. Whatever stops it in between — a crash, a storage error, a
 * confirmation that fails — leaves a row whose lease runs out, and the ordinary
 * cleanup deletes the object.
 *
 * The confirmation is fenced like any other write. If a key rotation began in
 * the meantime it is refused, and the rotation leaves uploads in flight alone.
 *
 * With an `id` made by the browser it can be repeated: a file that is here
 * already stays as it is, and one that was let go of, or never fully arrived,
 * is stored anew.
 */
export async function createFileAttachment(
  userId: string,
  file: {
    id?: string;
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
  const encrypted = file.encrypted ?? false;
  if (file.buffer.length > (encrypted ? MAX_ENCRYPTED_FILE_SIZE : MAX_FILE_SIZE)) {
    throw new UploadError('TOO_LARGE', 'File too large');
  }
  if (!encrypted && !ALLOWED_MIME_TYPES.has(file.mimeType)) {
    throw new UploadError('TYPE_NOT_ALLOWED', 'File type not allowed');
  }

  const id = file.id ?? uuidv7();
  const isStored = (row: RawFile) => !row.deletedAt && !row.uploading;
  const untilSaved = () => new Date(Date.now() + UNSAVED_UPLOAD_MS);

  const { stored, s3Key } = await withVaultWrite(userId, async () => {
    const db = getDb();
    const [known] = file.id ? await db.select().from(fileAttachments).where(ownFile(userId, id)) : [];
    if (known && isStored(known)) {
      // Asked for again, so its note is still to come.
      const wait = known.pendingUntil && { pendingUntil: untilSaved() };
      if (wait) await db.update(fileAttachments).set(wait).where(ownFile(userId, id));
      return { stored: toAttachment({ ...known, ...wait }, currentRequestGeneration()), s3Key: known.s3Key };
    }

    // Uploads in flight count towards the quota too: their rows are there already.
    const counted = known && !known.deletedAt ? known.size : 0;
    if ((await storageUsed(db, userId)) - counted + file.size > MAX_USER_STORAGE) {
      throw new UploadError('QUOTA_EXCEEDED', 'Storage quota exceeded');
    }
    const now = new Date();
    const values = {
      filename: file.filename,
      size: file.size,
      mimeType: file.mimeType,
      // An object that may still exist is replaced, not lost sight of.
      s3Key:
        known && !known.storageDeletedAt
          ? known.s3Key
          : `uploads/${userId}/${id}/${encrypted ? 'encrypted' : file.filename}`,
      encrypted,
      encryptionIv: file.encryptionIv ?? null,
      ...binding,
      createdAt: now,
      uploading: true,
      pendingUntil: new Date(now.getTime() + UPLOAD_LEASE_MS),
      noteId: null,
      noteTier: null,
      deletedAt: null,
      storageDeletedAt: null,
      deleteAttempts: 0,
      nextDeleteAt: null,
      lastDeleteError: null,
    };
    await db
      .insert(fileAttachments)
      .values({ id, userId, ...values })
      .onConflictDoUpdate({ target: [fileAttachments.userId, fileAttachments.id], set: values });
    return { stored: null, s3Key: values.s3Key };
  });
  if (stored) return stored;

  const unconfirmed = and(ownFile(userId, id), eq(fileAttachments.uploading, true));
  try {
    await uploadToS3(s3Key, file.buffer, encrypted ? 'application/octet-stream' : file.mimeType);
    return await withVaultWrite(userId, async () => {
      const [row] = await getDb()
        .update(fileAttachments)
        .set({ uploading: false, pendingUntil: untilSaved() })
        .where(and(unconfirmed, isNull(fileAttachments.deletedAt)))
        .returning();
      if (!row) {
        // The same upload, sent twice, and the other one was faster.
        const [other] = await getDb().select().from(fileAttachments).where(ownFile(userId, id));
        if (other && isStored(other)) return toAttachment(other, currentRequestGeneration());
        throw new Error('Upload was abandoned');
      }
      return toAttachment(row, currentRequestGeneration());
    });
  } catch (error) {
    // Frees the space now. If this fails as well, the lease does it later.
    await withVaultMaintenance(userId, async () => {
      await getDb().update(fileAttachments).set({ deletedAt: new Date() }).where(unconfirmed);
    }).catch(() => undefined);
    throw error;
  }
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
    const readable = and(ownFile(userId, id), isNull(fileAttachments.deletedAt), eq(fileAttachments.uploading, false));
    const [authorized] = await db
      .select()
      .from(fileAttachments)
      .where(
        and(
          readable,
          or(
            // Uploads are created before the note is saved.
            and(isNull(fileAttachments.noteId), isNull(fileAttachments.noteTier)),
            ...NOTE_TIERS.map((tier) => belongsToLiveNote(db, tier, userId)),
          ),
        ),
      )
      .limit(1);
    if (authorized) return toAttachment(authorized, generation);

    // Filed under a note that has self-destructed since, but another may use it too.
    const [file] = await db.select().from(fileAttachments).where(readable).limit(1);
    return file && (await isFileInUse(db, file)) ? toAttachment(file, generation) : null;
  });
}

/** Whether all of these are stored, if only until they are cleaned up. The caller holds the account fence. */
export async function areFilesStored(userId: string, ids: string[]): Promise<boolean> {
  const wanted = [...new Set(ids)];
  if (wanted.length === 0) return true;
  const stored = await getDb()
    .select({ id: fileAttachments.id })
    .from(fileAttachments)
    .where(
      and(
        eq(fileAttachments.userId, userId),
        inArray(fileAttachments.id, wanted),
        eq(fileAttachments.uploading, false),
        isNull(fileAttachments.storageDeletedAt),
      ),
    );
  return stored.length === wanted.length;
}

/**
 * Lets go of files the caller has no more use for, such as the uploads of a
 * discarded draft. A file some note mentions stays where it is.
 */
export async function releaseFiles(userId: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await withVaultWrite(userId, async () => {
    await getDb()
      .update(fileAttachments)
      .set({ deletedAt: new Date() })
      .where(
        and(
          eq(fileAttachments.userId, userId),
          inArray(fileAttachments.id, ids),
          eq(fileAttachments.uploading, false),
          isNull(fileAttachments.deletedAt),
        ),
      );
    await reconcileFiles(userId);
  });
}

/** `releaseFiles` for one file. Null when there is no such file, or it was let go of already. */
export async function deleteFileAttachment(id: string, userId: string): Promise<FileAttachment | null> {
  return withVaultWrite(userId, async () => {
    const [file] = await getDb()
      .select()
      .from(fileAttachments)
      .where(and(ownFile(userId, id), isNull(fileAttachments.deletedAt), eq(fileAttachments.uploading, false)))
      .limit(1);
    if (!file) return null;
    await releaseFiles(userId, [id]);
    return toAttachment(file, currentRequestGeneration());
  });
}
