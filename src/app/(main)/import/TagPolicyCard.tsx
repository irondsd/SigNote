import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import type { VaultImportReview, VaultImportTagPolicy } from '@/lib/vaultBackup/importTypes';
import s from './page.module.scss';

type TagPolicyCardProps = {
  review: VaultImportReview;
  tagPolicy: VaultImportTagPolicy;
  onChange: (policy: VaultImportTagPolicy) => void;
};

export function TagPolicyCard({ review: { mode, tagCount, tagMatches }, tagPolicy, onChange }: TagPolicyCardProps) {
  const someExist = mode === 'merge' && tagMatches > 0;
  const choice = (policy: VaultImportTagPolicy, title: string, description: string) => (
    <label className={s.choice}>
      <input type="radio" name="tag-policy" checked={tagPolicy === policy} onChange={() => onChange(policy)} />
      <span>
        <strong>{title}</strong>
        <small>{description}</small>
      </span>
    </label>
  );
  return (
    <Card>
      <CardHeader>
        <CardTitle role="heading" aria-level={2}>
          Tags
        </CardTitle>
      </CardHeader>
      <CardContent className={s.tagChoices}>
        {someExist &&
          choice(
            'reuse',
            'Reuse existing tags only',
            `${tagMatches} of ${tagCount} archive tags already exist here and are applied; the rest are dropped.`,
          )}
        {choice(
          'create',
          someExist ? `Reuse and create ${tagCount - tagMatches} missing tags` : `Create all ${tagCount} tags`,
          'Existing tags keep their color. New ones get an automatic color you can change later.',
        )}
        {choice('drop', 'Import without tags', 'Import items and attachments but drop all their tag assignments.')}
      </CardContent>
    </Card>
  );
}
