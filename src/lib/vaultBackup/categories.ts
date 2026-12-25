import { TIER_ITEM } from '@/lib/tiers';

/** Archive categories and the item kind each one's records are stored under. */
export const CATEGORY_KIND = { ...TIER_ITEM, authenticators: 'authenticator' } as const;
export const KIND_CATEGORY = {
  note: 'notes',
  secret: 'secrets',
  seal: 'seals',
  authenticator: 'authenticators',
} as const satisfies { [C in keyof typeof CATEGORY_KIND as (typeof CATEGORY_KIND)[C]]: C };

/** Where each part of a vault lives inside the archive. */
export const ARCHIVE_PATH = {
  profile: 'profile.json',
  tags: 'data/tags.json',
  attachmentIndex: 'attachments/index.ndjson',
  records: (category: keyof typeof CATEGORY_KIND) => `data/${category}.ndjson`,
  attachment: (id: string) => `attachments/${id}`,
} as const;

/** Whether an entry holds an attachment's bytes, rather than the index of them. */
export const isAttachmentPath = (path: string) =>
  path.startsWith('attachments/') && path !== ARCHIVE_PATH.attachmentIndex;
