'use client';

import { type ComponentType } from 'react';
import { useSession } from 'next-auth/react';
import { NotAvailable } from '@/components/NotAvailable/NotAvailable';
import { UnauthenticatedState } from '@/components/UnauthenticatedState/UnauthenticatedState';
import { EncryptionSetup } from '@/components/EncryptionSetup/EncryptionSetup';
import { EmptyStateArchive } from '@/components/EmptyStateArchive/EmptyStateArchive';
import { ArchivePageHeader } from '@/components/ArchivePageHeader/ArchivePageHeader';
import { useEncryption } from '@/contexts/EncryptionContext';
import { useAvailability } from '@/hooks/useAvailability';
import type { TierGridProps } from '@/components/BaseGrid/BaseGrid';
import { gridProps, type TierListQuery } from '@/components/BaseGrid/gridProps';
import { PageLoading, PageShell } from '@/components/PageShell/PageShell';

export type VaultArchivePageConfig<T> = {
  title: string;
  backHref: string;
  backLabel: string;
  backIcon: string;
  useItems: (params: { archived?: boolean }) => TierListQuery<T>;
  Grid: ComponentType<TierGridProps<T>>;
};

/** Shared archive page for the encrypted tiers (secrets, seals). */
export function VaultArchivePage<T>({
  title,
  backHref,
  backLabel,
  backIcon,
  useItems,
  Grid,
}: VaultArchivePageConfig<T>) {
  const { data: session, status } = useSession();
  const { phase } = useEncryption();
  const query = useItems({ archived: true });
  const grid = gridProps(query);

  const isAuthenticated = !!session?.user?.id;
  const availability = useAvailability(query);
  const showLoadingState = availability === 'loading' || (status === 'authenticated' && phase === 'loading');

  return (
    <PageShell>
      <ArchivePageHeader title={title} backHref={backHref} backLabel={backLabel} BackIcon={backIcon} />

      {showLoadingState ? (
        <PageLoading />
      ) : !isAuthenticated ? (
        <UnauthenticatedState />
      ) : phase === 'unavailable' || (phase !== 'setup' && availability === 'unavailable') ? (
        <NotAvailable />
      ) : phase === 'setup' ? (
        <EncryptionSetup />
      ) : grid.notes.length === 0 ? (
        <EmptyStateArchive />
      ) : (
        <Grid {...grid} isDragDisabled />
      )}
    </PageShell>
  );
}
