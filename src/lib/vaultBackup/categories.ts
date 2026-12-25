import { TIER_ITEM, TIERS } from '@/lib/tiers';

/** The kinds of record a backup can hold, each of which can be left out of it. */
export const VAULT_CATEGORIES = [...TIERS, 'authenticators'] as const;
export type VaultCategory = (typeof VAULT_CATEGORIES)[number];

export const isVaultCategory = (value: unknown): value is VaultCategory =>
  (VAULT_CATEGORIES as readonly unknown[]).includes(value);

/** Archive categories and the item kind each one's records are stored under. */
export const CATEGORY_KIND = {
  ...TIER_ITEM,
  authenticators: 'authenticator',
} as const satisfies Record<VaultCategory, string>;
export const KIND_CATEGORY = {
  note: 'notes',
  secret: 'secrets',
  seal: 'seals',
  authenticator: 'authenticators',
} as const satisfies { [C in VaultCategory as (typeof CATEGORY_KIND)[C]]: C };

/** Where each part of a vault lives inside the archive. */
export const ARCHIVE_PATH = {
  profile: 'profile.json',
  tags: 'data/tags.json',
  attachmentIndex: 'attachments/index.ndjson',
  records: (category: VaultCategory) => `data/${category}.ndjson`,
  attachment: (id: string) => `attachments/${id}`,
} as const;

/** Whether an entry holds an attachment's bytes, rather than the index of them. */
export const isAttachmentPath = (path: string) =>
  path.startsWith('attachments/') && path !== ARCHIVE_PATH.attachmentIndex;
