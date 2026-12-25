import { NextResponse } from 'next/server';

import { deleteFileAttachment, getFileAttachment } from '@/controllers/files';
import { RouteAuthError, withSession } from '@/server/auth/routeAuth';
import { streamFromS3 } from '@/server/storage/s3';

export const runtime = 'nodejs';

export const GET = withSession(async (_req, { userId, params: { id } }) => {
  const doc = await getFileAttachment(id, userId);
  if (!doc) throw new RouteAuthError(404, 'Not found');

  const { body, contentType, contentLength } = await streamFromS3(doc.s3Key);

  const headers: HeadersInit = {
    'Content-Type': doc.encrypted ? 'application/octet-stream' : contentType,
    'Content-Disposition': `attachment; filename="${encodeURIComponent(doc.filename)}"`,
    'Cache-Control': 'private, no-store',
    'X-Signote-Encryption-Generation': String(doc.generation),
  };
  if (contentLength != null) {
    headers['Content-Length'] = String(contentLength);
  }
  if (doc.encrypted) {
    headers['X-File-Encrypted'] = 'true';
    if (doc.encryptionIv) headers['X-Encryption-IV'] = doc.encryptionIv;
    headers['X-Original-MimeType'] = doc.mimeType;
    headers['X-File-Key-Scope'] = doc.keyScope;
    if (doc.keyNoteId) headers['X-File-Key-Note'] = doc.keyNoteId;
  }

  // @ts-expect-error -- Node Readable is accepted by the Response constructor at runtime
  return new NextResponse(body, { headers });
});

export const DELETE = withSession(async (_req, { userId, params: { id } }) => {
  const doc = await deleteFileAttachment(id, userId);
  if (!doc) throw new RouteAuthError(404, 'Not found');

  return NextResponse.json({ success: true });
});
