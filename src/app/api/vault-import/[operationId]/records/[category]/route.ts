import { NextResponse } from 'next/server';

import { isVaultCategory } from '@/lib/vaultBackup/categories';
import { VAULT_IMPORT_LIMITS } from '@/lib/vaultBackup/importSchemas';
import { withSession } from '@/server/auth/routeAuth';
import { VaultImportError } from '@/server/vaultImport/errors';
import { boundedJson, vaultImportErrorResponse } from '@/server/vaultImport/http';
import { getVaultImportService } from '@/server/vaultImport/instance';

export const runtime = 'nodejs';

export const POST = withSession(async (request, { userId, sid, params: { operationId, category } }) => {
  try {
    if (!isVaultCategory(category)) throw new VaultImportError('NOT_FOUND');
    const body = await boundedJson(request, VAULT_IMPORT_LIMITS.requestBytes);
    const result = await getVaultImportService().stageRecords({ userId, sid }, operationId, category, body);
    return NextResponse.json(result);
  } catch (error) {
    return vaultImportErrorResponse(error);
  }
});
