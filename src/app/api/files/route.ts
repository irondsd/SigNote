import { NextResponse } from 'next/server';

import { ALLOWED_MIME_TYPES, MAX_ENCRYPTED_FILE_SIZE, MAX_FILE_SIZE } from '@/config/fileConstants';
import { createFileAttachment } from '@/controllers/files';
import { withSession } from '@/server/auth/routeAuth';

export const runtime = 'nodejs';

export const POST = withSession(async (req, { userId }) => {
  const formData = await req.formData();
  const file = formData.get('file');

  if (!(file instanceof File)) {
    return NextResponse.json({ error: 'No file provided' }, { status: 400 });
  }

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
    console.error('[files upload]', err);
    const message = err instanceof Error ? err.message : 'Upload failed';
    if (message === 'Storage quota exceeded') {
      return NextResponse.json({ error: message }, { status: 413 });
    }
    return NextResponse.json({ error: message }, { status: 400 });
  }
});
