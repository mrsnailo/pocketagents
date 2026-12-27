/**
 * A backup failure with a stable code (sent to Settings and `pa`) and a message written
 * for the owner. Messages never include secret values or passphrases.
 */
export class BackupError extends Error {
  constructor(readonly code: string, message: string, readonly detail?: Record<string, unknown>) {
    super(message);
    this.name = 'BackupError';
  }
}

export function asBackupError(e: unknown): BackupError {
  if (e instanceof BackupError) return e;
  const message = e instanceof Error ? e.message : String(e);
  return new BackupError('INTERNAL', message.slice(0, 300));
}
