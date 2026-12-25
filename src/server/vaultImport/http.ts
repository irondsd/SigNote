import { NextResponse } from 'next/server';

import { VaultConflictError } from '@/db/encryptionState';
import { VaultImportError } from './errors';

const STATUS: Partial<Record<VaultImportError['code'], number>> = {
  INVALID_ARCHIVE: 400,
  NOT_FOUND: 404,
  EXPIRED: 410,
  LIMIT: 413,
};

/** The request's JSON, refused before it is read when it declares more than `maxBytes`. */
export async function boundedJson(request: Request, maxBytes: number): Promise<unknown> {
  const length = Number(request.headers.get('content-length') ?? '0');
  if (!Number.isSafeInteger(length) || length < 1 || length > maxBytes) throw new VaultImportError('LIMIT');
  return request.json();
}

export function vaultImportErrorResponse(error: unknown): NextResponse {
  // `withSession` owns the uniform generation-conflict wire contract.
  if (error instanceof VaultConflictError) throw error;
  if (error instanceof VaultImportError)
    return NextResponse.json({ error: error.code }, { status: STATUS[error.code] ?? 409 });
  return NextResponse.json({ error: 'VAULT_IMPORT_FAILED' }, { status: 500 });
}
