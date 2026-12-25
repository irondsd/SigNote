import { useNoteTier, type TierListParams } from './internal/useNoteTier';

export const useNotes = (params: TierListParams) => useNoteTier('notes', params);
export const useSecrets = (params: TierListParams) => useNoteTier('secrets', params);
export const useSeals = (params: TierListParams) => useNoteTier('seals', params);
