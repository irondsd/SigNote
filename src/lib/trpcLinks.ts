import { TRPCClientError, type Operation, type TRPCLink } from '@trpc/client';
import { observable } from '@trpc/server/observable';

import type { AppRouter } from '@/server/routers/_app';
import { handleUnauthorized } from './authRedirect';
import {
  INITIAL_GENERATION,
  boundGenerationUser,
  currentGeneration,
  generationConflictOf,
  generationEpoch,
  generationHeaders,
} from './encryptionGeneration';
import { syncGeneration } from './encryptionGenerationClient';

/**
 * Fires the shared sign-out flow whenever any tRPC call returns UNAUTHORIZED —
 * the transport-agnostic equivalent of the ky `afterResponse` 401 hook. Used by
 * both the vanilla client and the React Query client.
 */
export const unauthorizedLink: TRPCLink<AppRouter> = () => {
  return ({ op, next }) =>
    observable((observer) => {
      const subscription = next(op).subscribe({
        next: (value) => observer.next(value),
        complete: () => observer.complete(),
        error: (err) => {
          if (err.data?.code === 'UNAUTHORIZED') void handleUnauthorized();
          observer.error(err);
        },
      });
      return subscription;
    });
};

/** The generation one attempt of a call told the server; null for none. */
type GenerationClaim = { generation: number | null };
const CLAIM = 'generationClaim';

/**
 * The generation header for one HTTP batch; goes with `generationLink`.
 *
 * A batch is flushed a moment after its calls were made, and the number can be
 * learned or replaced in between. A call made under a known generation keeps
 * it: claiming the newer one would carry ciphertext sealed with the old MEK
 * past the server's fence. A call made before the number was known has nothing
 * to protect and takes whatever is known by now. The link is told what was
 * really sent, since that is what the answer has to be judged against.
 */
export function batchGenerationHeaders(opList: readonly Pick<Operation, 'context'>[]): Record<string, string> {
  const claims = opList.map((op) => op.context[CLAIM] as GenerationClaim | undefined);
  const known = claims.flatMap((claim) => claim?.generation ?? []);
  // The oldest: then nothing in the batch is taken for newer than it is.
  const generation = known.length > 0 ? Math.min(...known) : currentGeneration();
  for (const claim of claims) if (claim) claim.generation = generation;
  return generationHeaders(generation);
}

/**
 * Turns a refused generation into either a retry or a reconciliation.
 *
 * The server answers `GENERATION_MISMATCH` for two very different situations,
 * and the difference is entirely local. A device that has never recorded a
 * marker simply does not know the number yet — it has no old-generation cache,
 * no stale key, nothing to throw away — so it learns the value and repeats the
 * call. A device that *did* record generation N and is told the account is at
 * N+1 has just discovered that a rotation committed underneath it: its query
 * cache, its MEK, its Auth key and its decrypted blobs all belong to a vault
 * that no longer exists.
 *
 * That second case is never retried. Replaying a mutation under the new
 * generation would push ciphertext sealed with the old MEK into the new vault,
 * which the fence exists to prevent; and replaying a query would only fetch
 * rows this device cannot decrypt. The observation is recorded and broadcast
 * instead, and the reconciliation listener (`EncryptionGenerationProvider`)
 * purges before anything renders. The original error still reaches the caller.
 */
export const generationLink: TRPCLink<AppRouter> = () => {
  return ({ op, next }) =>
    observable((observer) => {
      let attempted = false;
      let stopped = false;
      let active: { unsubscribe: () => void } | null = null;

      const run = () => {
        if (stopped) return;
        const userAtSend = boundGenerationUser();
        const epochAtSend = generationEpoch();
        // Null while this device has yet to learn the number. What counts is
        // what the call was sent with, not what is known once it is answered:
        // the provider resolves the generation alongside the page's first
        // requests and often gets there first.
        const claim: GenerationClaim = { generation: currentGeneration() };

        const learnAndRepeat = (err: TRPCClientError<AppRouter>) => {
          if (attempted || !userAtSend || userAtSend !== boundGenerationUser()) {
            observer.error(err);
            return;
          }
          attempted = true;
          void syncGeneration(userAtSend).then((result) => {
            if (stopped) return;
            // Only a call sent by a device that had nothing to invalidate may be
            // repeated, and only while account and vault are still the ones it
            // was sent for. Anything else hands the error back and lets the app
            // reconcile first.
            const caughtUp = result?.outcome === 'adopted' || result?.outcome === 'unchanged';
            if (claim.generation === null && caughtUp && epochAtSend === generationEpoch()) run();
            else observer.error(err);
          });
        };

        active = next({ ...op, context: { ...op.context, [CLAIM]: claim } }).subscribe({
          next: (value) => {
            // A response started before activation may arrive after cache
            // invalidation. Never let it refill the new generation's cache.
            if (
              userAtSend !== boundGenerationUser() ||
              (claim.generation ?? INITIAL_GENERATION) !== (currentGeneration() ?? INITIAL_GENERATION)
            ) {
              observer.error(new TRPCClientError('GENERATION_MISMATCH'));
              return;
            }
            observer.next(value);
          },
          complete: () => observer.complete(),
          error: (err) => {
            if (generationConflictOf(err) === 'GENERATION_MISMATCH') learnAndRepeat(err);
            else observer.error(err);
          },
        });
      };

      run();
      return () => {
        stopped = true;
        active?.unsubscribe();
      };
    });
};
