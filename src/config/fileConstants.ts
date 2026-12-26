export const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5 MB
// AES-GCM appends a 16-byte authentication tag. The user-facing limit applies
// to plaintext, so encrypted uploads need exactly that much envelope headroom.
export const MAX_ENCRYPTED_FILE_SIZE = MAX_FILE_SIZE + 16;
export const MAX_USER_STORAGE = 100 * 1024 * 1024; // 100 MB

const HOUR_MS = 60 * 60 * 1000;
/** How long an upload no note has mentioned yet is kept: drafts can be picked up again days later. */
export const UNSAVED_UPLOAD_MS = 7 * 24 * HOUR_MS;
/** How long an upload may take to be confirmed before it counts as abandoned. */
export const UPLOAD_LEASE_MS = HOUR_MS;
/** How long a file stays in the deletion queue before its bytes are deleted, so that an undo or a restore gets it back. */
export const FILE_DELETE_GRACE_MS = 24 * HOUR_MS;

export const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/svg+xml',
  'application/pdf',
  'application/json',
  'application/msword',
  'application/zip',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/plain',
  'text/csv',
  'text/markdown',
]);

export function isImageMime(mime: string) {
  return mime.startsWith('image/');
}

export const UPLOAD_COUNTER_KEY = 'fileUploadCounter';

/** Refuses a change that would be applied without the attachments it brings. */
export const FILES_MISSING = 'FILES_MISSING';
