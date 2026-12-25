'use client';

import { useSession } from 'next-auth/react';
import { useAvailability } from '@/hooks/useAvailability';
import { useNotes } from '@/hooks/useNotes';
import { gridProps } from '@/components/BaseGrid/gridProps';
import { NotesGrid } from '@/components/NotesGrid/NotesGrid';
import { NotAvailable } from '@/components/NotAvailable/NotAvailable';
import { UnauthenticatedState } from '@/components/UnauthenticatedState/UnauthenticatedState';
import { EmptyStateArchive } from '@/components/EmptyStateArchive/EmptyStateArchive';
import { ArchivePageHeader } from '@/components/ArchivePageHeader/ArchivePageHeader';
import { PageLoading, PageShell } from '@/components/PageShell/PageShell';

export default function Page() {
  const { data: session } = useSession();
  const query = useNotes({ archived: true });
  const grid = gridProps(query);

  const isAuthenticated = !!session?.user?.id;
  const availability = useAvailability(query);

  return (
    <PageShell>
      <ArchivePageHeader title="Archived Notes" backHref="/" backLabel="Notes" BackIcon="notes" />

      {availability === 'loading' ? (
        <PageLoading />
      ) : !isAuthenticated ? (
        <UnauthenticatedState />
      ) : availability === 'unavailable' ? (
        <NotAvailable />
      ) : grid.notes.length === 0 ? (
        <EmptyStateArchive />
      ) : (
        <NotesGrid {...grid} />
      )}
    </PageShell>
  );
}
