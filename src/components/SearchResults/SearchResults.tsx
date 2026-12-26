'use client';

import { useEffect } from 'react';

import { EmptyResults } from '@/components/EmptyResults/EmptyResults';
import { NotAvailable } from '@/components/NotAvailable/NotAvailable';
import type { TierCounts, TierSet } from '@/components/TierToggle/TierToggle';
import { useTags } from '@/hooks/useTags';
import { NotesStrip } from './NotesStrip';
import { SealsStrip } from './SealsStrip';
import { SecretsStrip } from './SecretsStrip';
import { TagSuggestions } from './TagSuggestions';
import { useSearchResults, type TierResults } from './useSearchResults';
import s from './SearchResults.module.scss';

type Mode = 'overlay' | 'page';

type SearchResultsProps = {
  query: string;
  mode: Mode;
  tiers: TierSet;
  /** When set, results are scoped to this tag id across every tier. */
  tagId?: string;
  /** Picking a matching tag from the suggestions group (overlay → /search). */
  onSelectTag?: (id: string) => void;
  onItemClick?: () => void;
  onClear?: () => void;
  onCountsChange?: (counts: TierCounts) => void;
};

const OVERLAY_CAP = 5;
const MAX_TAG_SUGGESTIONS = 5;

export function SearchResults({
  query,
  mode,
  tiers,
  tagId,
  onSelectTag,
  onItemClick,
  onClear,
  onCountsChange,
}: SearchResultsProps) {
  const { tags, counts: tagCounts } = useTags();
  const search = query.trim();
  const results = useSearchResults({ search, tiers, tagId });
  const { enabled, notes, secrets, seals } = results;

  // Suggest tags whose name matches the typed query (only when not already
  // scoped to a tag, and only in the overlay where picking one navigates).
  const matchingTags =
    !tagId && onSelectTag && search
      ? tags.filter((t) => t.name.includes(search.toLowerCase())).slice(0, MAX_TAG_SUGGESTIONS)
      : [];

  useEffect(() => {
    if (enabled) onCountsChange?.({ notes: notes.count, secrets: secrets.count, seals: seals.count });
  }, [enabled, onCountsChange, notes.count, secrets.count, seals.count]);

  if (!enabled) return null;

  if (!results.isLoading && results.total === 0 && matchingTags.length === 0) {
    if (results.unavailable) {
      return (
        <NotAvailable
          offlineHeading="Not found on this device"
          offlineSub="You're offline, and nothing was found in the notes on this device. Not all of your notes are here."
        />
      );
    }
    return <EmptyResults onClear={onClear ?? (() => undefined)} />;
  }

  const strip = <T,>(tier: TierResults<T>) => ({
    notes: tier.notes,
    cap: mode === 'overlay' ? OVERLAY_CAP : undefined,
    query: search,
    onItemClick,
    onLoadMore: mode === 'page' ? tier.loadMore : undefined,
    hasMore: tier.hasMore,
    isLoadingMore: mode === 'page' && tier.isLoadingMore,
  });

  return (
    <div className={s.results}>
      {matchingTags.length > 0 && onSelectTag && (
        <TagSuggestions tags={matchingTags} counts={tagCounts} onSelect={onSelectTag} />
      )}
      {notes.notes.length > 0 && <NotesStrip {...strip(notes)} />}
      {secrets.notes.length > 0 && <SecretsStrip {...strip(secrets)} />}
      {seals.notes.length > 0 && <SealsStrip {...strip(seals)} />}
    </div>
  );
}
