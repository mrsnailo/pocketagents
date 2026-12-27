import { usage } from './errors.ts';

export interface ParsedArgs {
  positional: string[];
  flags: Map<string, string | true>;
}

/** Flags that never take a value. Everything else written `--name value` consumes the next token. */
const BOOLEAN_FLAGS = new Set([
  'json', 'yes', 'quiet', 'no-color', 'help', 'version', 'usb', 'wifi', 'switch', 'force', 'continue', 'stop', 'compact', 'stdin', 'enable-agent', 'disable-agent',
  'semantic', 'csv', 'all', 'fix', 'with-keys', 'merge', 'replace', 'use-settings', 'skip-keys', 'dry-run', 'silent',
]);

/**
 * Minimal, dependency-free argv parser: `--flag`, `--flag value`, `--flag=value`, `-y`, `--`.
 * With `known`, an unknown flag is reported as such before any value is consumed.
 */
export function parseArgs(argv: string[], known?: ReadonlySet<string>): ParsedArgs {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') { positional.push(...argv.slice(i + 1)); break; }
    if (arg === '-y') { flags.set('yes', true); continue; }
    if (arg === '-h') { flags.set('help', true); continue; }
    if (arg === '-q') { flags.set('quiet', true); continue; }
    if (arg.startsWith('--')) {
      const body = arg.slice(2);
      const eq = body.indexOf('=');
      const name = eq >= 0 ? body.slice(0, eq) : body;
      if (known && !known.has(name)) throw usage(`unknown flag --${name}`, 'Run `pa help` for the command list.');
      if (eq >= 0) { flags.set(name, body.slice(eq + 1)); continue; }
      if (BOOLEAN_FLAGS.has(body)) { flags.set(body, true); continue; }
      const next = argv[i + 1];
      if (next === undefined || (next.startsWith('--') && next.length > 2)) throw usage(`--${body} needs a value`);
      flags.set(body, next);
      i++;
      continue;
    }
    positional.push(arg);
  }
  return { positional, flags };
}

export class Args {
  constructor(readonly positional: string[], private readonly flags: Map<string, string | true>) {}

  str(name: string): string | undefined {
    const v = this.flags.get(name);
    if (v === true) throw usage(`--${name} needs a value`);
    return v;
  }
  bool(name: string): boolean {
    const v = this.flags.get(name);
    if (v === undefined) return false;
    if (v === true || v === 'true') return true;
    if (v === 'false') return false;
    throw usage(`--${name} does not take a value`);
  }
  list(name: string): string[] | undefined {
    const v = this.str(name);
    return v === undefined ? undefined : v.split(',').map((s) => s.trim()).filter(Boolean);
  }
  num(name: string): number | undefined {
    const v = this.str(name);
    if (v === undefined) return undefined;
    const n = Number(v);
    if (!Number.isFinite(n)) throw usage(`--${name} must be a number`);
    return n;
  }
  /** Positional argument `index` (after the noun/verb were consumed), or a usage error naming it. */
  need(index: number, label: string): string {
    const v = this.positional[index];
    if (v === undefined || v === '') throw usage(`missing <${label}>`);
    return v;
  }
}
