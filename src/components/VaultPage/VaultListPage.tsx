'use client';

import { Suspense, useState, type ComponentType } from 'react';
import { useSession } from 'next-auth/react';
import { Archive, SquarePlus } from 'lucide-react';
import Link from 'next/link';
import { NotAvailable } from '@/components/NotAvailable/NotAvailable';
import { UnauthenticatedState } from '@/components/UnauthenticatedState/UnauthenticatedState';
import { EncryptionSetup } from '@/components/EncryptionSetup/EncryptionSetup';
import { EmptyState, type EmptyStateNoun } from '@/components/EmptyState/EmptyState';
import { PageHeader } from '@/components/PageHeader/PageHeader';
import { PageLoading, PageShell } from '@/components/PageShell/PageShell';
import { Button } from '@/components/ui/button';
import { useEncryption } from '@/contexts/EncryptionContext';
import { useAvailability } from '@/hooks/useAvailability';
import { useProtectedAction } from '@/hooks/useProtectedAction';
import { useDraftRestore } from '@/contexts/DraftRestoreContext';
import type { TierGridProps } from '@/components/BaseGrid/BaseGrid';
import { gridProps, type TierListQuery } from '@/components/BaseGrid/gridProps';
import type { DraftContent } from '@/lib/draft';
import { useDecryptedDraft } from './useDecryptedDraft';

type NewModalProps = {
  onClose: () => void;
  initialContent?: DraftContent;
};

export type VaultListPageConfig<T> = {
  title: string;
  /** Singular noun for the empty state — "No secrets yet" rather than the shared default. */
  emptyNoun: EmptyStateNoun;
  archiveHref: string;
  newLabel: string;
  useItems: (params: { archived?: boolean }) => TierListQuery<T>;
  Grid: ComponentType<TierGridProps<T>>;
  NewModal: ComponentType<NewModalProps>;
  /** Secrets greet the user by name on the setup screen; seals don't. */
  showSetupDisplayName?: boolean;
};

function VaultListPageContent<T>({
  title,
  emptyNoun,
  archiveHref,
  newLabel,
  useItems,
  Grid,
  NewModal,
  showSetupDisplayName,
}: VaultListPageConfig<T>) {
  const { data: session, status } = useSession();
  const { phase } = useEncryption();
  const query = useItems({ archived: false });
  const grid = gridProps(query);
  const [showNew, setShowNew] = useState(false);
  const { setDraftRestore } = useDraftRestore();
  const { run, execute, passphraseDialog } = useProtectedAction({ open: async () => setShowNew(true) });

  const initialContent = useDecryptedDraft(execute) ?? undefined;
  const modalOpen = showNew || !!initialContent;

  const isAuthenticated = !!session?.user?.id;
  const unlockedOrLocked = phase === 'locked' || phase === 'unlocked';
  const availability = useAvailability(query);
  const showLoadingState = availability === 'loading' || (status === 'authenticated' && phase === 'loading');

  const handleNew = () => run('open');

  return (
    <PageShell>
      <PageHeader
        title={title}
        showSearch={isAuthenticated && unlockedOrLocked}
        actions={
          isAuthenticated && unlockedOrLocked ? (
            <>
              <Link href={archiveHref} className="mr-2">
                <Button variant="ghost" size="icon" aria-label="Archive" title="Archive">
                  <Archive size={18} />
                </Button>
              </Link>
              <Button variant="default" onClick={handleNew}>
                <SquarePlus size={18} />
                {newLabel}
              </Button>
            </>
          ) : undefined
        }
      />

      {showLoadingState ? (
        <PageLoading />
      ) : !isAuthenticated ? (
        <UnauthenticatedState />
      ) : phase === 'unavailable' || (phase !== 'setup' && availability === 'unavailable') ? (
        <NotAvailable />
      ) : phase === 'setup' ? (
        <EncryptionSetup displayName={showSetupDisplayName ? (session?.user?.name ?? undefined) : undefined} />
      ) : grid.notes.length === 0 ? (
        <EmptyState onNewNote={handleNew} noun={emptyNoun} />
      ) : (
        <Grid {...grid} />
      )}

      {passphraseDialog}

      {modalOpen && (
        <NewModal
          onClose={() => {
            setShowNew(false);
            setDraftRestore(null);
          }}
          key={initialContent?.draftId ?? 'new'}
          initialContent={initialContent}
        />
      )}
    </PageShell>
  );
}

/** Shared list page for the encrypted tiers (secrets, seals). */
export function VaultListPage<T>(config: VaultListPageConfig<T>) {
  return (
    <Suspense>
      <VaultListPageContent {...config} />
    </Suspense>
  );
}
