/** Stable exit codes (docs/pa-cli-design.md §4.4). */
export const EXIT = {
  OK: 0,
  USAGE: 1,
  VALIDATION: 2,
  AUTH: 3,
  UNREACHABLE: 4,
  CONFLICT: 5,
  DENIED: 6,
  RUNTIME: 7,
  PARTIAL: 8,
} as const;
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

/** Every error the CLI reports: an exit code, a message and a fix hint. */
export class CliError extends Error {
  constructor(readonly exitCode: ExitCode, message: string, readonly hint?: string) {
    super(message);
  }
}

export const usage = (message: string, hint?: string) => new CliError(EXIT.USAGE, message, hint);
export const invalid = (message: string, hint?: string) => new CliError(EXIT.VALIDATION, message, hint);

export const HINT_PAIR = 'Pair this computer: turn on Settings › Remote access › Pair a computer on the phone, then run `pa pair`.';
export const HINT_UNREACHABLE = 'Phone not reachable — is Remote access on (Settings › Remote access)? USB: `pa connect --usb`. Same Wi-Fi: turn on "Also over Wi-Fi", then `pa connect --wifi`.';
