import { NextResponse } from 'next/server';

import { VaultConflictError } from '@/db/encryptionState';
import { VaultExportError } from './errors';

const STATUS: Partial<Record<VaultExportError['code'], number>> = {
  INVALID_SELECTION: 400,
  DISABLED: 403,
  NOT_FOUND: 404,
  EXPIRED: 410,
};
const headers = { 'Cache-Control': 'private, no-store' };

export function vaultExportErrorResponse(error: unknown): NextResponse {
  // `withSession` owns the uniform generation-conflict wire contract.
  if (error instanceof VaultConflictError) throw error;
  if (error instanceof VaultExportError)
    return NextResponse.json({ error: error.code }, { status: STATUS[error.code] ?? 409, headers });
  return NextResponse.json({ error: 'VAULT_EXPORT_FAILED' }, { status: 500, headers });
}
