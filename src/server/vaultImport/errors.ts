export class VaultImportError extends Error {
  constructor(
    readonly code:
      | 'NOT_FOUND'
      | 'EXPIRED'
      | 'INVALID_ARCHIVE'
      | 'UNSUPPORTED_ARCHIVE'
      | 'VAULT_KEY_MISMATCH'
      | 'VAULT_ID_REQUIRED'
      | 'CONFLICT'
      | 'IMPORT_IN_PROGRESS'
      | 'DESTINATION_CHANGED'
      | 'INCOMPLETE'
      | 'LIMIT'
      | 'STORAGE_QUOTA'
      | 'STORAGE_MISMATCH',
  ) {
    super(code);
    this.name = 'VaultImportError';
  }
}
