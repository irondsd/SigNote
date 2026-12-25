export const EXPORT_CANCELLED = 'Export cancelled.';

/** Errors come from the Worker, tRPC or the browser's own streams; the code survives in the message of all three. */
export function exportErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (message.includes('VAULT_CHANGED_OR_STREAM_INTERRUPTED'))
    return 'Your vault changed or the connection was interrupted while exporting. No usable partial backup was kept; start again.';
  if (message.includes('VAULT_CHANGED') || message.includes('GENERATION_MISMATCH'))
    return 'Your vault changed while it was being exported. No usable partial backup was kept; start again.';
  if (message.includes('CANCELLED') || (error instanceof DOMException && error.name === 'AbortError'))
    return EXPORT_CANCELLED;
  if (message.includes('STREAMING_DOWNLOAD_UNAVAILABLE') || message.includes('EXPORT_TOO_LARGE_FOR_BROWSER'))
    return 'This browser cannot safely save an export of this size. Use a browser with “Save file” support or install SigNote as a PWA.';
  if (message.includes('VAULT_ID_REQUIRED'))
    return 'Unlock Secrets once to prepare this vault for portable backups, then retry.';
  if (message.includes('ROTATION_IN_PROGRESS'))
    return 'Encrypted data cannot be exported while key rotation is in progress.';
  if (message.includes('DISABLED') || message.includes('FORBIDDEN')) return 'Vault export is currently unavailable.';
  if (message.includes('LIMIT'))
    return 'This vault holds more items or attachments than a single archive can restore. Export the categories separately.';
  return 'The export could not be completed. No usable partial backup was kept.';
}
