'use client';

import { useSession } from 'next-auth/react';
import { useNotes } from '@/hooks/useNotes';
import { gridProps } from '@/components/BaseGrid/gridProps';
import { NotesGrid } from '@/components/NotesGrid/NotesGrid';
import { UnauthenticatedState } from '@/components/UnauthenticatedState/UnauthenticatedState';
import { EmptyStateArchive } from '@/components/EmptyStateArchive/EmptyStateArchive';
import { ArchivePageHeader } from '@/components/ArchivePageHeader/ArchivePageHeader';
import { PageLoading, PageShell } from '@/components/PageShell/PageShell';

export default function Page() {
  const { data: session, status } = useSession();
  const query = useNotes({ archived: true });
  const grid = gridProps(query);

  const isAuthenticated = !!session?.user?.id;
  const showLoadingState = query.isLoading || status === 'loading';

  return (
    <PageShell>
      <ArchivePageHeader title="Archived Notes" backHref="/" backLabel="Notes" BackIcon="notes" />

      {showLoadingState ? (
        <PageLoading />
      ) : !isAuthenticated ? (
        <UnauthenticatedState />
      ) : grid.notes.length === 0 ? (
        <EmptyStateArchive />
      ) : (
        <NotesGrid {...grid} />
      )}
    </PageShell>
  );
}
