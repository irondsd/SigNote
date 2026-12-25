'use client';

import { useMemo } from 'react';
import { EncryptedNoteCard } from '@/components/EncryptedNoteCard/EncryptedNoteCard';
import { SecretNoteModal } from '@/components/SecretNoteModal/SecretNoteModal';
import { useOpenSecret } from '@/components/SecretNoteModal/useOpenSecret';
import { useEncryption } from '@/contexts/EncryptionContext';
import { useDecryptedPreviews } from '@/hooks/useDecryptedPreviews';
import type { CachedSecretNote } from '@/lib/tiers';
import { StripShell, type TierStripProps } from './StripShell';

export function SecretsStrip({ onItemClick, ...strip }: TierStripProps<CachedSecretNote>) {
  const { notes, cap } = strip;
  const { mek, phase } = useEncryption();
  // Memoised because previews are decrypted again whenever the list changes.
  const visible = useMemo(() => notes.slice(0, cap), [notes, cap]);
  const previews = useDecryptedPreviews(visible, mek);
  const { opened, open, close, passphraseDialog } = useOpenSecret();

  return (
    <>
      <StripShell {...strip} tier="secrets">
        {visible.map((note) => (
          <EncryptedNoteCard
            key={note._id}
            note={note}
            showArchivedBadge={note.archived}
            showTags={false}
            decryptedContent={phase === 'unlocked' ? previews.get(note._id)?.content : undefined}
            onClick={() => {
              onItemClick?.();
              void open(note);
            }}
          />
        ))}
      </StripShell>
      {passphraseDialog}
      {opened && <SecretNoteModal note={opened.note} decryptedContent={opened.content} onClose={close} />}
    </>
  );
}
