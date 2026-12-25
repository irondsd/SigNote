import { useMemo } from 'react';
import { ArchiveRestore, ShieldCheck } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import type { VaultExportCategory } from '@/lib/vaultBackup/exportTypes';
import { importDecisionKey, type ImportComparison, type ImportDecision } from '@/lib/vaultBackup/importMerge';
import type { VaultImportReview, VaultImportTagPolicy } from '@/lib/vaultBackup/importTypes';
import { formatBytes } from '@/utils/formatBytes';
import { ImportConflicts } from './ImportConflicts';
import { TagPolicyCard } from './TagPolicyCard';
import s from './page.module.scss';

const CATEGORIES: Array<{ key: VaultExportCategory; label: string }> = [
  { key: 'notes', label: 'Notes' },
  { key: 'secrets', label: 'Secrets' },
  { key: 'seals', label: 'Seals' },
  { key: 'authenticators', label: 'Authenticator' },
];

type ImportReviewProps = {
  review: VaultImportReview;
  comparison: ImportComparison;
  decisions: Map<string, ImportDecision>;
  onDecisionsChange: (decisions: Map<string, ImportDecision>) => void;
  tagPolicy: VaultImportTagPolicy;
  onTagPolicyChange: (policy: VaultImportTagPolicy) => void;
  onReset: () => void;
  onImport: () => void;
};

/** What the import would do, and the choices it leaves to the user. */
export function ImportReview({
  review,
  comparison,
  decisions,
  onDecisionsChange,
  tagPolicy,
  onTagPolicyChange,
  onReset,
  onImport,
}: ImportReviewProps) {
  const summary = useMemo(() => {
    let replacing = 0;
    let copying = 0;
    for (const conflict of comparison.conflicts) {
      const decision = decisions.get(importDecisionKey(conflict.category, conflict.id)) ?? 'keep';
      if (decision === 'replace') replacing++;
      if (decision === 'copy') copying++;
    }
    const total = (field: 'new' | 'identical') =>
      CATEGORIES.reduce((sum, { key }) => sum + comparison.counts[key][field], 0);
    return { new: total('new'), identical: total('identical'), replacing, copying };
  }, [comparison, decisions]);

  const blockedCounts = useMemo(() => {
    const blocked = comparison.blocked;
    const recentlyDeleted = blocked.filter((item) => item.reason === 'attachment-recently-deleted').length;
    return { recentlyDeleted, inUse: blocked.length - recentlyDeleted };
  }, [comparison]);

  const merge = review.mode === 'merge';
  const nothingToDo = summary.new + summary.replacing + summary.copying === 0;

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle role="heading" aria-level={2}>
            {merge ? 'Review this merge' : 'Review this restore'}
          </CardTitle>
        </CardHeader>
        <CardContent className={s.reviewBody}>
          <div className={s.verified}>
            <ShieldCheck aria-hidden="true" />
            <span>Archive authentication, manifest, paths, sizes, relationships, and checksums passed.</span>
          </div>
          <dl className={s.summaryGrid}>
            <div>
              <dt>Created</dt>
              <dd>{new Date(review.archiveCreatedAt).toLocaleString()}</dd>
            </div>
            <div>
              <dt>Attachments in archive</dt>
              <dd>
                {review.counts.attachments.toLocaleString()} · {formatBytes(review.attachmentBytes)}
              </dd>
            </div>
            <div>
              <dt>Encryption profile</dt>
              <dd>
                {review.installsEncryptionProfile
                  ? 'Install from archive'
                  : merge && review.selection.some((category) => category !== 'notes')
                    ? 'Same key as this account'
                    : 'Not included'}
              </dd>
            </div>
            <div>
              <dt>Destination</dt>
              <dd>{merge ? 'Merge into this vault' : 'Empty account'}</dd>
            </div>
          </dl>
          <table className={s.outcomeTable}>
            <thead>
              <tr>
                <th scope="col">Category</th>
                <th scope="col">New</th>
                <th scope="col">Identical</th>
                <th scope="col">Conflicts</th>
              </tr>
            </thead>
            <tbody>
              {CATEGORIES.filter(({ key }) => review.selection.includes(key)).map(({ key, label }) => (
                <tr key={key}>
                  <th scope="row">{label}</th>
                  <td>{comparison.counts[key].new}</td>
                  <td>{comparison.counts[key].identical}</td>
                  <td>{comparison.counts[key].conflict}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {summary.identical > 0 && (
            <p className={s.help}>Identical items are already here and are skipped automatically.</p>
          )}
        </CardContent>
      </Card>

      {comparison.conflicts.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle role="heading" aria-level={2}>
              Resolve {comparison.conflicts.length} conflict{comparison.conflicts.length === 1 ? '' : 's'}
            </CardTitle>
          </CardHeader>
          <CardContent className={s.reviewBody}>
            <p className={s.help}>
              These items exist in both places with different content. Nothing changes unless you choose — the default
              keeps what this account has.
            </p>
            <ImportConflicts conflicts={comparison.conflicts} decisions={decisions} onChange={onDecisionsChange} />
          </CardContent>
        </Card>
      )}

      {blockedCounts.inUse > 0 && (
        <div className={s.notice}>
          {blockedCounts.inUse} item{blockedCounts.inUse === 1 ? '' : 's'} can’t be imported: an attachment ID they use
          already belongs to a different file in this account. They are skipped.
        </div>
      )}
      {blockedCounts.recentlyDeleted > 0 && (
        <div className={s.notice}>
          {blockedCounts.recentlyDeleted} item{blockedCounts.recentlyDeleted === 1 ? '' : 's'} can’t be imported yet:
          they use an attachment that was deleted here recently, and the daily storage cleanup hasn’t released its ID.
          They are skipped — import this archive again tomorrow to bring them back.
        </div>
      )}

      {review.tagCount > 0 && <TagPolicyCard review={review} tagPolicy={tagPolicy} onChange={onTagPolicyChange} />}

      {summary.replacing > 0 && (
        <div className={s.error} role="note">
          {summary.replacing} item{summary.replacing === 1 ? '' : 's'} will be replaced. Their current version, history,
          tags and attachments here are discarded for the backup’s.
        </div>
      )}
      <div className={s.notice}>
        {nothingToDo
          ? 'Everything in this archive is already here or kept as it is. There is nothing to import.'
          : `${summary.new} new, ${summary.replacing} replaced, ${summary.copying} kept as copies. Nothing is live until the final step, which first checks that this account hasn’t changed since this review.`}
      </div>
      <div className={s.actions}>
        <Button variant="ghost" onClick={onReset}>
          Choose another file
        </Button>
        <Button onClick={onImport} disabled={nothingToDo}>
          <ArchiveRestore aria-hidden="true" /> {merge ? 'Import into vault' : 'Restore vault'}
        </Button>
      </div>
    </>
  );
}
