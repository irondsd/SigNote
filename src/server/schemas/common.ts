import { z } from 'zod';

import { MAX_CIPHER, MAX_SEARCH, MAX_TAGS_PER_NOTE } from '@/config/constants';
import { NOTE_COLORS, NOTE_PATTERNS } from '@/config/noteStyles';

/** An opaque entity id — either a 24-char hex id (older rows) or a UUIDv7.
 *  Ids are TEXT columns, so an unknown format simply matches nothing: there is
 *  no cast to fail, and nothing to validate beyond an anti-abuse length cap.
 *  This is why an unrecognised id 404s rather than 400s. */
export const objectId = z.string().min(1).max(64);

/** An id the browser made for a new record. Hex ids are of old notes, which a
 *  device may have to create again; see `createNote` in `routers/_tier.ts`. */
export const newId = z.union([z.uuidv7(), z.string().regex(/^[0-9a-f]{24}$/)]);

/**
 * What a device says about a change that may have waited there. Optional on the
 * tiers' mutations; without it they work as if it were being made right now.
 */
const deviceOp = z.object({
  /** The same each time it is sent. A repeat is not applied again. */
  id: z.uuidv7(),
  editedAt: z.coerce.date(),
  /** The device's clock at sending. Its clock may be wrong, but not how long ago the edit was. */
  sentAt: z.coerce.date().optional(),
  /** Whose change this is. By the time it is sent, the browser may be signed in to another account. */
  account: z.string().optional(),
  /**
   * Attachments of its text that the device could not upload. The change may have
   * been applied while the server still had them; if not, it must not be without them.
   */
  files: z.array(objectId).optional(),
});

/** Puts `editedAt` on the server's clock. */
const byServerClock = <T extends z.infer<typeof deviceOp>>({ sentAt, ...op }: T) => ({
  ...op,
  editedAt: sentAt ? new Date(Date.now() - (sentAt.getTime() - op.editedAt.getTime())) : op.editedAt,
});

export const op = deviceOp.transform(byServerClock);
/** For edits and deletions: also the `contentRev` of the text they were based on. */
export const contentOp = deviceOp
  .extend({
    baseContentRev: z.number().int().nonnegative(),
    /** The text it replaces goes into the history, however briefly it stood. For going back to a version. */
    keepReplaced: z.boolean().optional(),
  })
  .transform((input) => byServerClock(input));

/** Pagination + filter params shared by the notes/secrets/seals list queries.
 *  search/limit/offset clamp rather than reject: an over-long search
 *  truncates instead of failing the list. */
export const listParams = z.object({
  archived: z.boolean().optional(),
  search: z
    .string()
    .optional()
    .transform((s) => s?.trim().slice(0, MAX_SEARCH)),
  tags: z.array(objectId).max(MAX_TAGS_PER_NOTE).optional(),
  tagMode: z.enum(['or', 'and']).optional().default('or'),
  limit: z
    .number()
    .int()
    .optional()
    .default(30)
    .transform((n) => Math.min(Math.max(n, 1), 100)),
  offset: z
    .number()
    .int()
    .optional()
    .default(0)
    .transform((n) => Math.max(n, 0)),
});

export const noteColor = z.enum(NOTE_COLORS).nullable();
export const notePattern = z.enum(NOTE_PATTERNS).nullable();

/** Incoming tag-id list for create/setTags. Strings (not strict ids): the
 *  per-note cap is enforced here, but foreign/malformed ids are dropped
 *  server-side by `getOwnedTagIds`. */
export const tagIdList = z.array(z.string()).max(MAX_TAGS_PER_NOTE);

/** The attachments a Secret or Seal body mentions, read out of it by the browser
 *  before it encrypts. Leaving the list out means "not known", never "none". */
export const fileIdList = z.array(objectId);

/** AES-GCM payload as stored on secrets/seals. Mirrors `EncryptedPayload`.
 *  Ciphertext is capped at MAX_CIPHER. */
export const encryptedPayload = z.object({
  alg: z.literal('A256GCM'),
  iv: z.string(),
  ciphertext: z.string().max(MAX_CIPHER),
});
