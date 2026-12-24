import type { CachedNote } from './useNoteMutations';
import { useNoteTier, type TierListParams } from './internal/useNoteTier';

const CONFIG = { key: 'notes' } as const;

export const useNotes = (params: TierListParams) => useNoteTier<CachedNote>(CONFIG, params);
