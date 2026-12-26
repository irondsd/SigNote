import type { EditorView } from '@tiptap/pm/view';
import { toast } from 'sonner';
import posthog from '@/lib/analytics';
import { MAX_FILE_SIZE, ALLOWED_MIME_TYPES, isImageMime, UPLOAD_COUNTER_KEY } from '@/config/fileConstants';
import type { FileEncryptionContext } from '@/lib/attachments';
import { releaseUploads } from '@/lib/releaseUploads';

/** Uploads under way, by the `uploadId` of their node. */
const running = new Map<string, AbortController>();

/** Stops an upload. If the server has it already, nothing will mention it and it is deleted there. */
export function cancelUpload(uploadId: string | null) {
  if (uploadId) running.get(uploadId)?.abort();
}

export function validateFile(file: File): string | null {
  if (file.size > MAX_FILE_SIZE) return `File "${file.name}" exceeds 5 MB limit`;
  if (!ALLOWED_MIME_TYPES.has(file.type)) return `File type "${file.type || 'unknown'}" is not allowed`;
  return null;
}

export function getNodeType(file: File) {
  return isImageMime(file.type) ? 'imageAttachment' : 'fileAttachment';
}

export function makeAttrs(file: File) {
  return {
    fileId: null,
    filename: file.name,
    size: file.size,
    mimeType: file.type,
    uploadStatus: 'uploading',
    uploadId: crypto.randomUUID() as string | null,
    keyNoteId: null as string | null,
  };
}

/** Null when the node was removed meanwhile, or the whole editor closed. */
function findUploadingNode(view: EditorView, uploadId: string | null): number | null {
  if (view.isDestroyed) return null;
  let targetPos: number | null = null;
  view.state.doc.descendants((node, pos) => {
    if (targetPos === null && node.attrs.uploadId === uploadId && node.attrs.uploadStatus === 'uploading') {
      targetPos = pos;
    }
  });
  return targetPos;
}

export async function uploadAndUpdateNode(
  view: EditorView,
  file: File,
  attrs: ReturnType<typeof makeAttrs>,
  storage: Record<string, unknown>,
  encryptionCtx?: FileEncryptionContext,
) {
  storage[UPLOAD_COUNTER_KEY] = ((storage[UPLOAD_COUNTER_KEY] as number) || 0) + 1;
  const { uploadId } = attrs;
  const controller = new AbortController();
  if (uploadId) running.set(uploadId, controller);

  try {
    const { addFile } = await import('@/lib/attachments');
    const bytes = new Uint8Array(await file.arrayBuffer());
    const fileId = await addFile({ name: file.name, type: file.type, bytes }, encryptionCtx, controller.signal);
    const targetPos = findUploadingNode(view, uploadId);

    if (targetPos === null) {
      await releaseUploads([fileId]);
    } else {
      const tr = view.state.tr.setNodeMarkup(targetPos, undefined, {
        ...attrs,
        fileId,
        uploadStatus: 'complete',
        uploadId: null,
        keyNoteId: encryptionCtx && 'sealId' in encryptionCtx ? encryptionCtx.sealId : null,
      });
      view.dispatch(tr);
      posthog.capture('file_uploaded', {
        mime_category: file.type.startsWith('image/')
          ? 'image'
          : file.type.startsWith('text/') || file.type === 'application/pdf' || file.type.startsWith('application/vnd.')
            ? 'document'
            : 'other',
        encrypted: !!encryptionCtx,
      });
    }
  } catch (err) {
    if (!controller.signal.aborted) toast.error(err instanceof Error ? err.message : 'Upload failed');

    const targetPos = findUploadingNode(view, uploadId);
    if (targetPos !== null) {
      const nodeAtPos = view.state.doc.nodeAt(targetPos);
      if (nodeAtPos) {
        const tr = view.state.tr.delete(targetPos, targetPos + nodeAtPos.nodeSize);
        view.dispatch(tr);
      }
    }
  } finally {
    if (uploadId) running.delete(uploadId);
    storage[UPLOAD_COUNTER_KEY] = Math.max(0, ((storage[UPLOAD_COUNTER_KEY] as number) || 1) - 1);
  }
}
