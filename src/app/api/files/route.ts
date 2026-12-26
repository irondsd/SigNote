import { NextResponse } from 'next/server';
import { z } from 'zod';

import { ALLOWED_MIME_TYPES, MAX_ENCRYPTED_FILE_SIZE, MAX_FILE_SIZE } from '@/config/fileConstants';
import { VaultConflictError } from '@/db/encryptionState';
import { createFileAttachment, UploadError } from '@/controllers/files';
import { RouteAuthError, withSession } from '@/server/auth/routeAuth';

export const runtime = 'nodejs';

const fileId = z.uuidv7().optional();
const text = (value: FormDataEntryValue | null) => (typeof value === 'string' && value ? value : undefined);

export const POST = withSession(async (req, { userId }) => {
  const formData = await req.formData();
  const file = formData.get('file');

  if (!(file instanceof File)) {
    return NextResponse.json({ error: 'No file provided' }, { status: 400 });
  }

  // The browser may be signed in to another account by the time this is sent.
  const account = text(formData.get('account'));
  if (account && account !== userId) throw new RouteAuthError(403, 'ACCOUNT_MISMATCH');
  const id = fileId.safeParse(text(formData.get('id')));
  if (!id.success) return NextResponse.json({ error: 'Invalid file id' }, { status: 400 });

  const isEncrypted = formData.get('encrypted') === 'true';
  const encryptionIv = formData.get('encryptionIv') as string | null;
  const originalMimeType = (formData.get('originalMimeType') as string | null) ?? file.type;

  if (isEncrypted && !encryptionIv) {
    return NextResponse.json({ error: 'Missing encryption IV' }, { status: 400 });
  }

  const sizeLimit = isEncrypted ? MAX_ENCRYPTED_FILE_SIZE : MAX_FILE_SIZE;
  if (file.size > sizeLimit) {
    return NextResponse.json({ error: 'File too large (max 5 MB)' }, { status: 413 });
  }

  if (!isEncrypted && !ALLOWED_MIME_TYPES.has(file.type)) {
    return NextResponse.json({ error: 'File type not allowed' }, { status: 415 });
  }

  try {
    const buffer = Buffer.from(await file.arrayBuffer());
    const doc = await createFileAttachment(userId, {
      id: id.data,
      filename: file.name,
      size: buffer.length,
      mimeType: originalMimeType,
      buffer,
      encrypted: isEncrypted,
      encryptionIv: encryptionIv ?? undefined,
      keyScope: formData.get('keyScope') as string | null,
      keyNoteId: formData.get('keyNoteId') as string | null,
    });

    return NextResponse.json(
      {
        fileId: doc._id,
        filename: doc.filename,
        size: doc.size,
        mimeType: doc.mimeType,
      },
      { status: 201 },
    );
  } catch (err) {
    if (err instanceof UploadError) {
      const status = err.code === 'QUOTA_EXCEEDED' || err.code === 'TOO_LARGE' ? 413 : 400;
      return NextResponse.json({ error: err.message }, { status });
    }
    if (err instanceof VaultConflictError) throw err;
    // Trying again later may work, which a 4xx would deny.
    console.error('[files upload]', err);
    return NextResponse.json({ error: 'Upload failed' }, { status: 500 });
  }
});
