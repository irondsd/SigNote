import type { VaultCategory } from '@/lib/vaultBackup/categories';

export const CATEGORIES: { key: VaultCategory; label: string; description: string }[] = [
  { key: 'notes', label: 'Notes', description: 'Plaintext notes, history, tags and attachments' },
  { key: 'secrets', label: 'Secrets', description: 'Encrypted content, history, tags and attachments' },
  { key: 'seals', label: 'Seals', description: 'Wrapped note keys, encrypted content and attachments' },
  { key: 'authenticators', label: 'Authenticator', description: 'Synced credentials and retained tombstones' },
];
