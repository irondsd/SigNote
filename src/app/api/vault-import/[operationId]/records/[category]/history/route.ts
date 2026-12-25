import { NextResponse } from 'next/server';

import { isTier } from '@/lib/tiers';
import { VAULT_IMPORT_LIMITS } from '@/lib/vaultBackup/importSchemas';
import { withSession } from '@/server/auth/routeAuth';
import { VaultImportError } from '@/server/vaultImport/errors';
import { boundedJson, vaultImportErrorResponse } from '@/server/vaultImport/http';
import { getVaultImportService } from '@/server/vaultImport/instance';

export const runtime = 'nodejs';

/** The rest of a split record's history; see `appendHistory`. */
export const POST = withSession(async (request, { userId, sid, params: { operationId, category } }) => {
  try {
    if (!isTier(category)) throw new VaultImportError('NOT_FOUND');
    const body = await boundedJson(request, VAULT_IMPORT_LIMITS.requestBytes);
    const result = await getVaultImportService().appendHistory({ userId, sid }, operationId, category, body);
    return NextResponse.json(result);
  } catch (error) {
    return vaultImportErrorResponse(error);
  }
});
