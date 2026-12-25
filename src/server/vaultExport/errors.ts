export class VaultExportError extends Error {
  constructor(
    readonly code:
      | 'DISABLED'
      | 'NOT_FOUND'
      | 'INVALID_SELECTION'
      | 'PROFILE_REQUIRED'
      | 'VAULT_ID_REQUIRED'
      | 'ROTATION_IN_PROGRESS'
      | 'VAULT_CHANGED'
      | 'EXPIRED'
      | 'LIMIT',
  ) {
    super(code);
    this.name = 'VaultExportError';
  }
}
