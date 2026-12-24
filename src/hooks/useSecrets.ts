import type { CachedSecretNote } from './useSecretMutations';
import { useNoteTier, type TierListParams } from './internal/useNoteTier';

export const SECRETS_CONFIG = { key: 'secrets' } as const;

export const useSecrets = (params: TierListParams) => useNoteTier<CachedSecretNote>(SECRETS_CONFIG, params);
