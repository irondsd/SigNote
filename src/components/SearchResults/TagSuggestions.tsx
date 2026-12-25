import { CornerDownLeft, Tag as TagIcon } from 'lucide-react';

import { Tag } from '@/components/Tag/Tag';
import type { ClientTag } from '@/hooks/useTags';
import s from './SearchResults.module.scss';

type TagSuggestionsProps = {
  tags: ClientTag[];
  /** How many items carry each tag, by tag id. */
  counts: Record<string, number>;
  onSelect: (id: string) => void;
};

export function TagSuggestions({ tags, counts, onSelect }: TagSuggestionsProps) {
  return (
    <section className={s.section} data-testid="tag-suggestions">
      <div className={s.sectionHeader}>
        <span className={s.tierBadge}>
          <TagIcon size={14} />
        </span>
        <h3 className={s.sectionTitle}>Tags</h3>
      </div>
      <div className={s.tagSuggestList}>
        {tags.map((t) => (
          <button key={t._id} type="button" className={s.tagSuggestRow} onClick={() => onSelect(t._id)}>
            <Tag tag={t} size="sm" variant="soft" dot />
            <span className={s.tagSuggestHint}>
              Filter to items tagged <b>{t.name}</b>
              {counts[t._id] ? ` · ${counts[t._id]}` : ''}
            </span>
            <CornerDownLeft size={13} className={s.tagSuggestEnter} />
          </button>
        ))}
      </div>
    </section>
  );
}
