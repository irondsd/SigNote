'use client';

import { useSeals } from '@/hooks/useNotes';
import { SealsGrid } from '@/components/SealsGrid/SealsGrid';
import { NewSealModal } from '@/components/NewSealModal/NewSealModal';
import { VaultListPage } from '@/components/VaultPage/VaultListPage';

export default function SealsPage() {
  return (
    <VaultListPage
      title="Seals"
      emptyNoun="seal"
      archiveHref="/seals/archive"
      newLabel="New Seal"
      useItems={useSeals}
      Grid={SealsGrid}
      NewModal={NewSealModal}
    />
  );
}
