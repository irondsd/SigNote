import { TRPCError } from '@trpc/server';
import { z } from 'zod';

/**
 * tRPC equivalent of `assertOwner` from routeAuth: 404 if the resource is
 * missing, 403 if it belongs to someone else, otherwise narrows the type.
 */
export function assertOwner<T extends { userId: string }>(resource: T | null | undefined, callerId: string): T {
  if (!resource) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Not found' });
  }
  if (resource.userId !== callerId) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Forbidden' });
  }
  return resource;
}

/**
 * Whom a request is for, from a browser that stores the answer under that account
 * or sends what was made in it. The cookie is shared by all tabs, so by the time
 * the request goes out it may be somebody else's.
 */
export const forAccount = { account: z.string() };
/** The same where builds from before this may still ask without. */
export const maybeForAccount = { account: z.string().optional() };

export function assertAccount(callerId: string, account: string | undefined): void {
  if (account !== undefined && account !== callerId) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'ACCOUNT_MISMATCH' });
  }
}
