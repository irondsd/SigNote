import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';

import { generationHeaders } from '@/lib/encryptionGeneration';
import { getSessionClientHeaders } from '@/lib/sessionClient';
import { trpcClient } from '@/lib/trpcClient';
import type { ImportComparison, ImportDecision } from '@/lib/vaultBackup/importMerge';
import type {
  VaultImportAnalysis,
  VaultImportProgress,
  VaultImportReview,
  VaultImportTagPolicy,
} from '@/lib/vaultBackup/importTypes';
import type { VaultImportWorkerClient } from '@/lib/vaultBackup/importWorkerClient';
import { formatBytes } from '@/utils/formatBytes';
import { importErrorMessage, isStaleDestination, isUnfinishedImport } from './importErrors';

type Phase = 'choose' | 'analyzing' | 'review' | 'importing' | 'complete';
type Outcome = { inserted: number; replaced: number; copied: number };

/** Tells the server the page is going away mid-import. A tRPC call cannot
 * outlive the page, a keepalive fetch can; best effort, since the account
 * otherwise stays blocked until the operation expires. */
function cancelOnUnload(operationId: string) {
  void fetch('/api/trpc/vaultImport.cancel?batch=1', {
    method: 'POST',
    keepalive: true,
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', ...getSessionClientHeaders(), ...generationHeaders() },
    body: JSON.stringify({ 0: { operationId } }),
  }).catch(() => undefined);
}

/**
 * One import, from picking a file to the commit. The Worker holds the decrypted
 * archive and the server holds the staged records; this keeps the two in step
 * and cleans both up whichever way the import ends.
 */
export function useVaultImport() {
  const queryClient = useQueryClient();
  const [phase, setPhase] = useState<Phase>('choose');
  const [file, setFile] = useState<File | null>(null);
  const [password, setPassword] = useState('');
  const [review, setReview] = useState<VaultImportReview | null>(null);
  const [comparison, setComparison] = useState<ImportComparison | null>(null);
  const [decisions, setDecisions] = useState<Map<string, ImportDecision>>(new Map());
  const [tagPolicy, setTagPolicy] = useState<VaultImportTagPolicy>('create');
  const [progress, setProgress] = useState<VaultImportProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [canReviewAgain, setCanReviewAgain] = useState(false);
  const [blockedByUnfinished, setBlockedByUnfinished] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const worker = useRef<VaultImportWorkerClient | null>(null);
  const operationId = useRef<string | null>(null);
  const lastAnalysis = useRef<VaultImportAnalysis | null>(null);
  // Bumped by every reset, so a run the user abandoned can tell, when its
  // in-flight request settles, that the page has already moved on.
  const run = useRef(0);

  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (phase !== 'analyzing' && phase !== 'importing') return;
      event.preventDefault();
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [phase]);

  useEffect(() => {
    const leave = () => {
      if (operationId.current) cancelOnUnload(operationId.current);
      operationId.current = null;
    };
    window.addEventListener('pagehide', leave);
    return () => window.removeEventListener('pagehide', leave);
  }, []);

  useEffect(() => () => worker.current?.dispose(), []);

  const abandonOperation = async () => {
    if (operationId.current)
      await trpcClient.vaultImport.cancel.mutate({ operationId: operationId.current }).catch(() => undefined);
    operationId.current = null;
  };

  /** Back to the start. The archive is forgotten; the user picks it again. */
  const reset = async (message?: string) => {
    run.current++;
    worker.current?.cancel();
    worker.current?.dispose();
    worker.current = null;
    lastAnalysis.current = null;
    await abandonOperation();
    setReview(null);
    setComparison(null);
    setDecisions(new Map());
    setProgress(null);
    setCanReviewAgain(false);
    setPhase('choose');
    if (message) setError(message);
  };

  /** Server analysis plus the id comparison, against the Worker's parsed
   * archive. Runs on first inspection and again when the destination changed. */
  const compare = async (client: VaultImportWorkerClient, analysis: VaultImportAnalysis) => {
    const nextReview = await trpcClient.vaultImport.analyze.mutate(analysis);
    operationId.current = nextReview.operationId;
    const nextComparison = await client.compare(nextReview.operationId, nextReview.generation);
    setReview(nextReview);
    setComparison(nextComparison);
    setDecisions(new Map());
    setTagPolicy(nextReview.mode === 'merge' && nextReview.tagMatches > 0 ? 'reuse' : 'create');
    setPhase('review');
  };

  const analyze = async () => {
    if (!file || !password || phase !== 'choose') return;
    setError(null);
    setBlockedByUnfinished(false);
    setPhase('analyzing');
    try {
      const { VaultImportWorkerClient } = await import('@/lib/vaultBackup/importWorkerClient');
      const nextWorker = new VaultImportWorkerClient();
      worker.current = nextWorker;
      const analysis = await nextWorker.analyze(file, password);
      lastAnalysis.current = analysis;
      await compare(nextWorker, analysis);
    } catch (caught) {
      await reset(importErrorMessage(caught));
      setBlockedByUnfinished(isUnfinishedImport(caught));
    }
  };

  /** Clears the import left open elsewhere, then inspects this archive — the
   * file and password are still selected. */
  const discardUnfinished = async () => {
    setDiscarding(true);
    try {
      await trpcClient.vaultImport.discardUnfinished.mutate();
      setBlockedByUnfinished(false);
      setError(null);
    } catch (caught) {
      setError(importErrorMessage(caught));
      return;
    } finally {
      setDiscarding(false);
    }
    await analyze();
  };

  /** The Worker still holds the verified archive: compare it with the account
   * as it is now, without asking for the file and password again. */
  const reviewAgain = async () => {
    if (!worker.current || !lastAnalysis.current) return reset();
    setError(null);
    setCanReviewAgain(false);
    setPhase('analyzing');
    try {
      await abandonOperation();
      await compare(worker.current, lastAnalysis.current);
    } catch (caught) {
      await reset(importErrorMessage(caught));
    }
  };

  const startImport = async () => {
    if (!review || !worker.current || phase !== 'review') return;
    setError(null);
    setPhase('importing');
    const client = worker.current;
    const current = run.current;
    client.onProgress = setProgress;
    try {
      const plan = await client.plan(decisions, tagPolicy);
      // The server refuses the same plan; checking here names the numbers
      // and keeps the review, so the user can import fewer items instead.
      const after = review.storageUsedBytes + plan.expectedAttachmentBytes;
      if (after > review.storageLimitBytes) {
        setError(
          `This import adds ${formatBytes(plan.expectedAttachmentBytes)} of attachments, but this account already uses ${formatBytes(review.storageUsedBytes)} of its ${formatBytes(review.storageLimitBytes)}. Free some space, or keep more conflicts as they are.`,
        );
        setPhase('review');
        return;
      }
      await trpcClient.vaultImport.begin.mutate({ operationId: review.operationId, plan });
      if (run.current !== current) return;
      await client.stage(review.operationId, review.generation);
      if (run.current !== current) return;
      setProgress((current) =>
        current
          ? { ...current, stage: 'committing' }
          : { stage: 'committing', itemsProcessed: 0, itemCount: 1, bytesProcessed: 0, byteCount: 1 },
      );
      const result = await trpcClient.vaultImport.commit.mutate({ operationId: review.operationId });
      operationId.current = null;
      // Everything cached may predate the import: lists, tags, authenticators,
      // and the encryption profile a restore may just have installed.
      void queryClient.invalidateQueries();
      client.dispose();
      worker.current = null;
      lastAnalysis.current = null;
      setOutcome(
        Object.values(result.counts).reduce<Outcome>(
          (sum, counts) => ({
            inserted: sum.inserted + counts.insert,
            replaced: sum.replaced + counts.replace,
            copied: sum.copied + counts.copy,
          }),
          { inserted: 0, replaced: 0, copied: 0 },
        ),
      );
      setPassword('');
      setPhase('complete');
    } catch (caught) {
      // Cancelled meanwhile: the reset already said so and closed the operation.
      if (run.current !== current) return;
      if (isStaleDestination(caught) && worker.current && lastAnalysis.current) {
        // Keep the verified archive: the user reviews against the new state.
        await abandonOperation();
        setError(importErrorMessage(caught));
        setCanReviewAgain(true);
        setProgress(null);
        setPhase('choose');
        return;
      }
      await reset(importErrorMessage(caught));
    }
  };

  return {
    phase,
    file,
    setFile,
    password,
    setPassword,
    review,
    comparison,
    decisions,
    setDecisions,
    tagPolicy,
    setTagPolicy,
    progress,
    error,
    canReviewAgain,
    /** Set when another unfinished import is what refused this one. */
    blockedByUnfinished,
    discarding,
    outcome,
    analyze,
    reviewAgain,
    startImport,
    discardUnfinished,
    reset,
  };
}
