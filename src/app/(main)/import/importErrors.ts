/** Errors cross a Worker, tRPC and plain fetches; the server's code survives in the message of all three. */
export function importErrorMessage(error: unknown) {
  const message = error instanceof Error ? error.message : '';
  if (message.includes('WRONG_PASSWORD')) return 'That password did not open the archive. Check it and try again.';
  if (message.includes('VAULT_KEY_MISMATCH'))
    return 'This account uses a different encryption key. The archive’s encrypted items cannot be imported here.';
  if (message.includes('VAULT_ID_REQUIRED'))
    return 'Unlock Secrets in this account once so SigNote can confirm the archive uses the same encryption key, then try again.';
  if (message.includes('STORAGE_QUOTA'))
    return 'This import’s attachments don’t fit in this account’s storage. Free some space, or import fewer items.';
  if (message.includes('LIMIT') || message.includes('PAYLOAD_TOO_LARGE'))
    return 'The archive exceeds this SigNote deployment’s restore limits.';
  if (message.includes('INVALID_ARCHIVE'))
    return 'This file is damaged, incomplete, or not a supported SigNote vault archive.';
  if (message.includes('STORAGE_MISMATCH'))
    return 'An attachment did not verify after upload. Nothing was activated; try again.';
  if (message.includes('CANCELLED')) return 'Import cancelled. Nothing was added to your vault.';
  if (message.includes('DESTINATION_CHANGED') || message.includes('GENERATION_MISMATCH'))
    return 'Your vault changed after you reviewed this import. Nothing was activated — review it again.';
  if (message.includes('IMPORT_IN_PROGRESS'))
    return 'An unfinished import is still open for this account — from a tab that was closed, or another device. Discard it to start this one.';
  if (message.includes('CONFLICT'))
    return 'Another import or a key rotation is in progress for this account. Nothing was activated.';
  return 'The vault could not be imported. Nothing was activated.';
}

export const isUnfinishedImport = (error: unknown) =>
  error instanceof Error && error.message.includes('IMPORT_IN_PROGRESS');

export const isStaleDestination = (error: unknown) =>
  error instanceof Error && /DESTINATION_CHANGED|GENERATION_MISMATCH/.test(error.message);
