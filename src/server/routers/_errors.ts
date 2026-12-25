import { TRPCError, type TRPC_ERROR_CODE_KEY } from '@trpc/server';

import { VaultConflictError } from '@/db/encryptionState';

type DomainError = Error & { code: string };
type ErrorClass<E extends DomainError> = abstract new (...args: never[]) => E;

/** Maps one service's error class to tRPC codes; the error's own code becomes the message. */
export const mapError =
  <E extends DomainError>(
    type: ErrorClass<E>,
    codes: { [C in E['code']]?: TRPC_ERROR_CODE_KEY },
    otherwise: TRPC_ERROR_CODE_KEY,
  ) =>
  (error: unknown): TRPCError | undefined =>
    error instanceof type
      ? new TRPCError({ code: codes[error.code as E['code']] ?? otherwise, message: error.code })
      : undefined;

/**
 * Wraps a service call so that callers only ever see errors it meant them to.
 *
 * Anything unmapped is reported as `unexpected` and nothing more: provider
 * errors can carry request context, and signed URLs, keys, filenames or
 * payloads must not leave through RPC error serialization.
 */
export const withMappedErrors =
  (unexpected: string, ...mappings: Array<ReturnType<typeof mapError>>) =>
  async <T>(action: () => Promise<T>): Promise<T> => {
    try {
      return await action();
    } catch (error) {
      // Generation conflicts have one wire contract, owned by the tRPC middleware.
      if (error instanceof TRPCError || error instanceof VaultConflictError) throw error;
      for (const map of mappings) {
        const mapped = map(error);
        if (mapped) throw mapped;
      }
      throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: unexpected });
    }
  };
