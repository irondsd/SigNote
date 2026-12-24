import type { CachedSealNote } from './useSealMutations';
import { useNoteTier, type TierListParams } from './internal/useNoteTier';

export const SEALS_CONFIG = { key: 'seals' } as const;

export const useSeals = (params: TierListParams) => useNoteTier<CachedSealNote>(SEALS_CONFIG, params);
