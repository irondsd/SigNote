import { asc, eq, inArray, isNotNull, isNull, and, or, sql } from 'drizzle-orm';
import type { Db } from '@/db/client';
import {
  secretNotes,
  secretNoteVersions,
  sealNotes,
  sealNoteVersions,
  secretNoteTags,
  sealNoteTags,
  otpRecords,
  fileAttachments,
  type RotationKind,
  type RotationCipherValue,
} from '@/db/schema';
import { digest, isFileKind, jsonBytes, payloadSchema, RotationError, type RotationLimits } from './contracts';

export type InventoryEntry = {
  kind: RotationKind;
  resourceId: string;
  parentId: string | null;
  source: RotationCipherValue;
  sourceDigest: string;
};

/**
 * The attachments to re-encrypt. Those in the deletion queue are among them as
 * long as a note could still take them back. An upload in flight is not: its
 * confirmation is refused once the key has changed.
 */
const rotatable = (userId: string) =>
  and(
    eq(fileAttachments.userId, userId),
    eq(fileAttachments.encrypted, true),
    eq(fileAttachments.uploading, false),
    isNull(fileAttachments.storageDeletedAt),
    or(isNull(fileAttachments.deletedAt), isNotNull(fileAttachments.noteId)),
  );

export async function captureInventory(db: Db, userId: string, limits: RotationLimits) {
  // Admission before materializing JSON: 501 maximum-sized rows can otherwise
  // allocate hundreds of MB just to discover the 32 MiB limit. Ciphertext-only
  // bytes are a lower bound; exact serialized accounting follows below.
  const admission = await db.execute(sql`
    select count(*)::int as items, coalesce(sum(bytes), 0)::bigint as bytes from (
      select coalesce(octet_length(encrypted_body->>'ciphertext'), 0) as bytes from secret_notes where user_id = ${userId}
      union all select coalesce(octet_length(encrypted_body->>'ciphertext'), 0) from seal_notes where user_id = ${userId}
      union all select coalesce(octet_length(wrapped_note_key->>'ciphertext'), 0) from seal_notes where user_id = ${userId}
      union all select coalesce(octet_length(v.encrypted_body->>'ciphertext'), 0) from secret_note_versions v join secret_notes n on n.user_id = v.user_id and n.id = v.note_id where n.user_id = ${userId}
      union all select coalesce(octet_length(v.encrypted_body->>'ciphertext'), 0) from seal_note_versions v join seal_notes n on n.user_id = v.user_id and n.id = v.note_id where n.user_id = ${userId}
      union all select coalesce(octet_length(payload->>'ciphertext'), 0) from otp_records where user_id = ${userId}
      union all select 0 from file_attachments where ${rotatable(userId)}
    ) resources
  `);
  const raw = admission as unknown as
    { rows?: { items: number; bytes: string | number }[] } | { items: number; bytes: string | number }[];
  const bound = (Array.isArray(raw) ? raw : raw.rows!)[0];
  if (Number(bound.items) > limits.maxItems || Number(bound.bytes) > limits.maxSourceBytes)
    throw new RotationError('LIMIT');
  const entries: InventoryEntry[] = [];
  let sourceBytes = 0;
  let fileBytes = 0;
  const add = (
    kind: RotationKind,
    row: { id: string },
    source: RotationCipherValue,
    parentId: string | null = null,
    metadata: unknown = row,
  ) => {
    if (!isFileKind(kind) && source !== null && !payloadSchema.safeParse(source).success)
      throw new RotationError('SOURCE_CORRUPT');
    sourceBytes += jsonBytes(source);
    if (entries.length >= limits.maxItems || sourceBytes > limits.maxSourceBytes) throw new RotationError('LIMIT');
    entries.push({ kind, resourceId: row.id, parentId, source, sourceDigest: digest(metadata) });
  };
  const secrets = await db
    .select()
    .from(secretNotes)
    .where(eq(secretNotes.userId, userId))
    .orderBy(asc(secretNotes.id))
    .limit(limits.maxItems + 1);
  const seals = await db
    .select()
    .from(sealNotes)
    .where(eq(sealNotes.userId, userId))
    .orderBy(asc(sealNotes.id))
    .limit(limits.maxItems + 1);
  // Query every retained row, without normal list visibility or burn side effects.
  const secretTags = secrets.length
    ? await db
        .select()
        .from(secretNoteTags)
        .where(
          and(
            eq(secretNoteTags.userId, userId),
            inArray(
              secretNoteTags.noteId,
              secrets.map((row) => row.id),
            ),
          ),
        )
        .orderBy(asc(secretNoteTags.noteId), asc(secretNoteTags.sortOrder), asc(secretNoteTags.tagId))
    : [];
  const sealTags = seals.length
    ? await db
        .select()
        .from(sealNoteTags)
        .where(
          and(
            eq(sealNoteTags.userId, userId),
            inArray(
              sealNoteTags.noteId,
              seals.map((row) => row.id),
            ),
          ),
        )
        .orderBy(asc(sealNoteTags.noteId), asc(sealNoteTags.sortOrder), asc(sealNoteTags.tagId))
    : [];
  // Which notes use which files. A body nobody has reported on could use any.
  const usersOf = new Map<string, Set<string>>();
  const unreported = new Set<string>();
  const readMentions = (note: string, fileIds: string[] | null) => {
    if (!fileIds) unreported.add(note);
    for (const fileId of fileIds ?? []) usersOf.set(fileId, (usersOf.get(fileId) ?? new Set()).add(note));
  };
  const usedOnlyBy = (note: string, fileId: string) =>
    [...unreported, ...(usersOf.get(fileId) ?? [])].every((user) => user === note);

  for (const row of secrets) {
    readMentions(row.id, row.fileIds);
    add('secret', row, row.encryptedBody, null, { row, tags: secretTags.filter((tag) => tag.noteId === row.id) });
  }
  for (const row of seals) {
    readMentions(row.id, row.fileIds);
    if (row.encryptedBody !== null && row.wrappedNoteKey === null) throw new RotationError('SOURCE_CORRUPT');
    add('seal-wrapper', row, row.wrappedNoteKey);
    add('seal', row, row.encryptedBody, row.id, { row, tags: sealTags.filter((tag) => tag.noteId === row.id) });
  }
  if (secrets.length) {
    const versions = await db
      .select()
      .from(secretNoteVersions)
      .where(
        and(
          eq(secretNoteVersions.userId, userId),
          inArray(
            secretNoteVersions.noteId,
            secrets.map((row) => row.id),
          ),
        ),
      )
      .orderBy(asc(secretNoteVersions.seq))
      .limit(limits.maxItems + 1);
    for (const row of versions) {
      readMentions(row.noteId, row.fileIds);
      add('secret-version', row, row.encryptedBody, row.noteId);
    }
  }
  if (seals.length) {
    const versions = await db
      .select()
      .from(sealNoteVersions)
      .where(
        and(
          eq(sealNoteVersions.userId, userId),
          inArray(
            sealNoteVersions.noteId,
            seals.map((row) => row.id),
          ),
        ),
      )
      .orderBy(asc(sealNoteVersions.seq))
      .limit(limits.maxItems + 1);
    for (const row of versions) {
      readMentions(row.noteId, row.fileIds);
      if (row.encryptedBody !== null && !seals.find((head) => head.id === row.noteId)?.wrappedNoteKey)
        throw new RotationError('SOURCE_CORRUPT');
      add('seal-version', row, row.encryptedBody, row.noteId);
    }
  }
  const auths = await db
    .select()
    .from(otpRecords)
    .where(eq(otpRecords.userId, userId))
    .orderBy(asc(otpRecords.id))
    .limit(limits.maxItems + 1);
  for (const row of auths) {
    if (row.payload !== null && (row.payloadVersion !== 1 || row.deletedAt !== null))
      throw new RotationError('SOURCE_CORRUPT');
    add('auth', row, row.payload);
  }
  const files = await db
    .select()
    .from(fileAttachments)
    .where(rotatable(userId))
    .orderBy(asc(fileAttachments.id))
    .limit(limits.maxItems + 1);
  const sealsWithKey = new Set(seals.filter((row) => row.wrappedNoteKey !== null).map((row) => row.id));
  for (const row of files) {
    if (
      !row.encryptionIv ||
      !row.s3Key ||
      row.size < 16 ||
      row.size > limits.maxFileSize ||
      Buffer.from(row.encryptionIv, 'base64').length !== 12
    )
      throw new RotationError('SOURCE_CORRUPT');
    // A file in a Seal that stores a key is re-keyed under that Seal's new note
    // key — including one still on the vault key, which is how attachments from
    // before Seal-keyed files move over. One that another note uses as well stays
    // on the vault key, or it would open in the Seal alone.
    const filedUnder =
      row.noteTier === 'seal' && row.noteId !== null && sealsWithKey.has(row.noteId) ? row.noteId : null;
    const sealId = filedUnder && (row.keyScope === 'seal' || usedOnlyBy(filedUnder, row.id)) ? filedUnder : null;
    if (row.keyScope === 'seal') {
      // Never saved into its Seal: the key exists only in a local draft sealed
      // under the old MEK, which this rotation discards. Nothing can re-key it,
      // so it stays out of the inventory and commit retires it.
      if (row.noteId === null) continue;
      if (sealId === null || row.keyNoteId !== sealId) {
        // Queued for deletion after its Seal is gone, and the key with it.
        if (row.deletedAt !== null) continue;
        throw new RotationError('SOURCE_CORRUPT');
      }
    }
    fileBytes += row.size;
    if (fileBytes > limits.maxFileBytes) throw new RotationError('LIMIT');
    const source = { key: row.s3Key, iv: row.encryptionIv, bytes: row.size, checksum: '', scope: row.keyScope };
    if (sealId !== null) add('seal-file', row, source, sealId);
    else add('file', row, source);
  }
  entries.sort((a, b) => a.kind.localeCompare(b.kind) || a.resourceId.localeCompare(b.resourceId));
  return {
    entries,
    sourceBytes,
    fileBytes,
    inventoryDigest: digest(entries.map(({ kind, resourceId, sourceDigest }) => ({ kind, resourceId, sourceDigest }))),
  };
}
