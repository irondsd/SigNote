'use client';

import { useState, useEffect, useRef } from 'react';
import { useFileEncryption } from '@/contexts/FileEncryptionContext';
import { fetchFileBlob } from '@/lib/attachments';

type DecryptedFileState = {
  blobUrl: string | null;
  loading: boolean;
  error: string | null;
};

export function useDecryptedFile(fileId: string | null) {
  const { mek, seal } = useFileEncryption();
  const sealId = seal?.id;
  const noteKey = seal?.noteKey ?? null;
  const [state, setState] = useState<DecryptedFileState>({ blobUrl: null, loading: false, error: null });
  const blobUrlRef = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!fileId) return;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    let url: string | null = null;

    (async () => {
      setState({ blobUrl: null, loading: true, error: null });

      try {
        const keys = { mek, seal: sealId ? { id: sealId, noteKey } : undefined };
        url = URL.createObjectURL(await fetchFileBlob(fileId, keys, controller.signal));

        if (blobUrlRef.current) URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = url;

        if (!controller.signal.aborted) {
          setState({ blobUrl: url, loading: false, error: null });
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        const message = err instanceof Error ? err.message : 'Failed to load file';
        setState({ blobUrl: null, loading: false, error: message });
      }
    })();

    return () => {
      controller.abort();
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = null;
      }
    };
  }, [fileId, mek, sealId, noteKey]);

  // With no file the effect never runs, so a previous file's state must not leak through.
  return fileId ? state : IDLE;
}

const IDLE: DecryptedFileState = { blobUrl: null, loading: false, error: null };
