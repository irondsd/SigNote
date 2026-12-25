import { NextResponse } from 'next/server';

import { VaultConflictError } from '@/db/encryptionState';
import { VaultImportError } from './errors';

const STATUS: Partial<Record<VaultImportError['code'], number>> = {
  INVALID_ARCHIVE: 400,
  NOT_FOUND: 404,
  EXPIRED: 410,
  LIMIT: 413,
};

export function vaultImportErrorResponse(error: unknown): NextResponse {
  // `withSession` owns the uniform generation-conflict wire contract.
  if (error instanceof VaultConflictError) throw error;
  if (error instanceof VaultImportError)
    return NextResponse.json({ error: error.code }, { status: STATUS[error.code] ?? 409 });
  return NextResponse.json({ error: 'VAULT_IMPORT_FAILED' }, { status: 500 });
}
