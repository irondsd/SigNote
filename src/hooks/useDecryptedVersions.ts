'use client';

import { useEffect, useState } from 'react';
import type { EncryptedPayload } from '@/types/crypto';
import type { EncryptedVersion, PlainVersion } from './useVersions';

/**
 * Decrypts each version's body for display. Pass `decrypt` as null while the MEK is unavailable — the mapping
 * pauses (returns the last result) instead of failing. A row that fails to
 * decrypt renders a placeholder body rather than poisoning the whole list.
 */
export function useDecryptedVersions(
  raw: EncryptedVersion[] | undefined,
  decrypt: ((payload: EncryptedPayload) => Promise<string>) | null,
): PlainVersion[] | undefined {
  const [versions, setVersions] = useState<PlainVersion[] | undefined>(undefined);

  useEffect(() => {
    if (!raw || !decrypt) return;
    let cancelled = false;
    (async () => {
      const mapped = await Promise.all(
        raw.map(async (v): Promise<PlainVersion> => {
          let content = '';
          if (v.encryptedBody) {
            try {
              content = await decrypt(v.encryptedBody);
            } catch {
              content = '<p><em>Could not decrypt this version.</em></p>';
            }
          }
          return { _id: v._id, title: v.title, content, createdAt: v.createdAt };
        }),
      );
      if (!cancelled) setVersions(mapped);
    })();
    return () => {
      cancelled = true;
    };
  }, [raw, decrypt]);

  return versions;
}
