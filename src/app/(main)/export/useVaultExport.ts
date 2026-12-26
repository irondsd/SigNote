import { useCallback, useEffect, useRef, useState } from 'react';

import { useUnsent } from '@/contexts/UnsentContext';
import { trpcClient } from '@/lib/trpcClient';
import { prepareVaultDownload, type PreparedVaultDownload } from '@/lib/vaultBackup/downloadSink';
import type { VaultExportProgress, VaultExportSelection, VaultExportSummary } from '@/lib/vaultBackup/exportTypes';
import { createVaultExportWorker, type VaultExportWorker } from '@/lib/vaultBackup/exportWorkerClient';
import { EXPORT_CANCELLED, exportErrorMessage } from './exportErrors';

/** When saving fails, the sink has seen only a broken stream; the Worker
 * reports why it broke (a changed vault, say). Prefer its reason when it
 * arrives promptly. */
async function workerCause(worker: VaultExportWorker | null, fallback: unknown): Promise<unknown> {
  if (!worker) return fallback;
  return Promise.race([
    worker.completed.then(
      () => fallback,
      (error: unknown) => error,
    ),
    new Promise((resolve) => setTimeout(() => resolve(fallback), 1_000)),
  ]);
}

export type ExportSuccess = {
  bytes: number;
  seconds: number;
  selection: VaultExportSelection;
  counts: VaultExportSummary['categories'];
};

type ExportRequest = {
  selection: VaultExportSelection;
  password: string;
  summary: VaultExportSummary;
  estimatedBytes: number;
};

/**
 * One export at a time: the server fences the snapshot, the Worker encrypts it,
 * and the download sink writes the file. `start` resolves to whether a complete
 * archive was saved; anything less is cancelled on all three.
 */
export function useVaultExport() {
  const { send: sendChanges } = useUnsent();
  const [active, setActive] = useState(false);
  const [progress, setProgress] = useState<VaultExportProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<ExportSuccess | null>(null);
  const operationId = useRef<string | null>(null);
  const worker = useRef<VaultExportWorker | null>(null);
  const sink = useRef<PreparedVaultDownload | null>(null);
  const abort = useRef<AbortController | null>(null);

  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (!active) return;
      event.preventDefault();
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [active]);

  const cancel = useCallback(async () => {
    abort.current?.abort();
    worker.current?.cancel();
    await sink.current?.abort();
    const id = operationId.current;
    if (id) void trpcClient.vaultExport.cancel.mutate({ operationId: id }).catch(() => undefined);
    setActive(false);
    setProgress(null);
    setError(EXPORT_CANCELLED);
  }, []);

  const start = async ({ selection, password, summary, estimatedBytes }: ExportRequest): Promise<boolean> => {
    setError(null);
    setSuccess(null);
    setActive(true);
    const runAbort = new AbortController();
    abort.current = runAbort;
    const predictedName = `signote-vault-${new Date().toISOString().slice(0, 10)}.snvault`;
    const started = performance.now();
    try {
      // This call stays at the start of the click handler so the native file
      // picker retains the browser's user-activation permission.
      sink.current = await prepareVaultDownload(predictedName, estimatedBytes);
      if (runAbort.signal.aborted) throw new DOMException('Cancelled', 'AbortError');
      // The archive holds what the server has. The page says so if this does not work.
      await sendChanges().catch(() => undefined);
      if (runAbort.signal.aborted) throw new DOMException('Cancelled', 'AbortError');
      const plan = await trpcClient.vaultExport.begin.mutate(selection);
      operationId.current = plan.operationId;
      if (runAbort.signal.aborted) throw new DOMException('Cancelled', 'AbortError');
      worker.current = createVaultExportWorker(plan, password, setProgress);
      const stream = await worker.current.stream;
      const [saved, result] = await Promise.all([sink.current.save(stream, runAbort.signal), worker.current.completed]);
      if (runAbort.signal.aborted) throw new DOMException('Cancelled', 'AbortError');
      await trpcClient.vaultExport.finish.mutate({
        operationId: plan.operationId,
        manifestDigest: result.manifestDigest,
      });
      setSuccess({
        bytes: saved.bytesWritten,
        seconds: (performance.now() - started) / 1000,
        selection: { ...selection },
        counts: summary.categories,
      });
      return true;
    } catch (caught) {
      const message = exportErrorMessage(await workerCause(worker.current, caught));
      worker.current?.cancel();
      if (message !== EXPORT_CANCELLED) setError(message);
      const id = operationId.current;
      if (id) void trpcClient.vaultExport.cancel.mutate({ operationId: id }).catch(() => undefined);
      await sink.current?.abort();
      return false;
    } finally {
      setActive(false);
      setProgress(null);
      operationId.current = null;
      worker.current = null;
      sink.current = null;
      abort.current = null;
    }
  };

  return { active, progress, error, success, start, cancel };
}
