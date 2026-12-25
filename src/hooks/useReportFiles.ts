'use client';

import { useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useSession } from 'next-auth/react';
import { isOnline } from '@/lib/connectivity';
import { extractFileIds } from '@/lib/fileIds';
import { patchInPlace, snapshotLists } from '@/lib/queryCache';
import { queueTierWrite } from '@/lib/tierWriteQueue';
import type { CachedSealNote, CachedSecretNote } from '@/lib/tiers';
import { trpcClient } from '@/lib/trpcClient';
import type { EncryptedPayload } from '@/types/crypto';
import { versionsKey, type EncryptedVersion } from './useVersions';

type Options = {
  tier: 'secrets' | 'seals';
  noteId: string;
  /** The saved note as it was opened, with its decrypted body. Null while that is still encrypted. */
  opened: { updatedAt: string; fileIds?: string[] | null; content: string } | null;
  /** Its history, still encrypted. */
  versions: EncryptedVersion[] | undefined;
  decrypt: ((payload: EncryptedPayload) => Promise<string>) | null;
};

/** Whether the server does not know which attachments this Secret or Seal mentions. */
export const filesUnreported = (body: { fileIds?: string[] | null }) => !body.fileIds;

/**
 * The server cannot read a Secret or Seal, so it only knows which attachments
 * one mentions if it was told on saving. For bodies saved before it asked, this
 * tells it once they are opened. Until then it keeps every file it has on
 * record for the note, needed or not.
 */
export function useReportFiles({ tier, noteId, opened, versions, decrypt }: Options) {
  const qc = useQueryClient();
  const { data: session } = useSession();
  const userId = session?.user.id;
  const reported = useRef(false);

  useEffect(() => {
    if (reported.current || !isOnline() || !opened || !versions || !decrypt) return;
    const headMissing = filesUnreported(opened);
    const missing = versions.filter(filesUnreported);
    if (!headMissing && missing.length === 0) return;
    reported.current = true;

    void (async () => {
      const bodies = await Promise.all(
        missing.map(async ({ _id, encryptedBody }) => {
          try {
            return [{ id: _id, fileIds: encryptedBody ? extractFileIds(await decrypt(encryptedBody)) : [] }];
          } catch {
            // Unreadable is not the same as empty: what it mentions stays unknown.
            return [];
          }
        }),
      );
      const fileIds = headMissing ? extractFileIds(opened.content) : undefined;
      if (!fileIds && bodies.flat().length === 0) return;
      await queueTierWrite(tier, noteId, () =>
        trpcClient[tier].reportFiles.mutate({
          id: noteId,
          updatedAt: opened.updatedAt,
          fileIds,
          versions: bodies.flat(),
        }),
      );
      if (fileIds) {
        patchInPlace(qc, snapshotLists<CachedSecretNote | CachedSealNote>(qc, tier), noteId, { fileIds });
      }
      await qc.invalidateQueries({ queryKey: versionsKey(tier, noteId, userId) });
    })().catch(() => {
      // Nothing is lost by it: the next time the note is opened tries again.
    });
  }, [decrypt, noteId, opened, qc, tier, userId, versions]);
}
