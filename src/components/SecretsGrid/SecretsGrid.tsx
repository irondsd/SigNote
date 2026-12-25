'use client';

import { toast } from 'sonner';
import { BaseGrid, type TierGridProps } from '@/components/BaseGrid/BaseGrid';
import { EncryptedNoteCard } from '@/components/EncryptedNoteCard/EncryptedNoteCard';
import { SortableEncryptedCard } from '@/components/EncryptedNoteCard/SortableEncryptedCard';
import { SecretNoteModal } from '@/components/SecretNoteModal/SecretNoteModal';
import { useOpenSecret } from '@/components/SecretNoteModal/useOpenSecret';
import { useEncryption } from '@/contexts/EncryptionContext';
import { useDecryptedPreviews } from '@/hooks/useDecryptedPreviews';
import { useInitialNoteId } from '@/hooks/useInitialNoteId';
import { getStableKey } from '@/lib/stableKeyStore';
import type { CachedSecretNote } from '@/lib/tiers';
import { setNoteIdParam, clearNoteIdParam } from '@/utils/noteIdUrl';

const handleUndecryptable = () => {
  clearNoteIdParam();
  toast.error('Could not decrypt this Secret. Lock and unlock your vault, then try again.');
};

export function SecretsGrid(props: TierGridProps<CachedSecretNote>) {
  const { mek, phase } = useEncryption();
  const previews = useDecryptedPreviews(props.notes, mek);
  const { opened, open, close, passphraseDialog } = useOpenSecret({ onUndecryptable: handleUndecryptable });

  useInitialNoteId(props.notes, open, phase !== 'loading');

  const preview = (note: CachedSecretNote) => (phase === 'unlocked' ? previews.get(note._id)?.content : undefined);

  return (
    <BaseGrid
      {...props}
      tier="secrets"
      onNoteClick={(note) => {
        setNoteIdParam(note._id);
        void open(note);
      }}
      renderCard={(note, onClick, showArchivedBadge, isDragDisabled) => (
        <SortableEncryptedCard
          key={getStableKey(note._id)}
          note={note}
          onClick={onClick}
          decryptedContent={preview(note)}
          showArchivedBadge={showArchivedBadge}
          isDragDisabled={isDragDisabled}
        />
      )}
      renderOverlayCard={(note, showArchivedBadge) => (
        <EncryptedNoteCard
          note={note}
          onClick={() => {}}
          decryptedContent={preview(note)}
          showArchivedBadge={showArchivedBadge}
        />
      )}
    >
      {passphraseDialog}

      {opened && (
        <SecretNoteModal
          note={opened.note}
          decryptedContent={opened.content}
          onClose={() => {
            clearNoteIdParam();
            close();
          }}
        />
      )}
    </BaseGrid>
  );
}
