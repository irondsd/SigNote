import { NextResponse } from 'next/server';

import { withSession } from '@/server/auth/routeAuth';
import { boundedJson, vaultImportErrorResponse } from '@/server/vaultImport/http';
import { getVaultImportService } from '@/server/vaultImport/instance';

export const runtime = 'nodejs';

const MAX_LOOKUP_BYTES = 64_000;

/** Digests of what the account already holds under archived ids, for the
 * import Worker's merge comparison. */
export const POST = withSession(async (request, { userId, sid, params: { operationId } }) => {
  try {
    const body = await boundedJson(request, MAX_LOOKUP_BYTES);
    return NextResponse.json(await getVaultImportService().lookup({ userId, sid }, operationId, body));
  } catch (error) {
    return vaultImportErrorResponse(error);
  }
});
