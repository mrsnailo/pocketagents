/** Human/JSON output with optional colour; all writes go through injectable streams. */
export interface Streams {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  isTTY: boolean;
}

export class Output {
  constructor(private readonly streams: Streams, readonly json: boolean, readonly quiet: boolean, private readonly color: boolean) {}

  /** Final command result: JSON when `--json`, otherwise the human rendering. */
  result(value: unknown, human: () => void): void {
    if (this.json) this.streams.stdout(`${JSON.stringify(value, null, 2)}\n`);
    else human();
  }
  line(text = ''): void { this.streams.stdout(`${text}\n`); }
  /** Progress/info for humans; silent with --quiet or --json. */
  info(text: string): void { if (!this.quiet && !this.json) this.streams.stderr(`${text}\n`); }
  warn(text: string): void { this.streams.stderr(`${this.paint('33', 'warning:')} ${text}\n`); }
  error(text: string, hint?: string): void {
    this.streams.stderr(`${this.paint('31', 'error:')} ${text}\n`);
    if (hint) this.streams.stderr(`  ${this.paint('2', 'hint:')} ${hint}\n`);
  }
  /** Raw stream chunk (chat deltas). */
  write(text: string): void { this.streams.stdout(text); }
  ok(text: string): string { return this.paint('32', text); }
  dim(text: string): string { return this.paint('2', text); }
  bold(text: string): string { return this.paint('1', text); }
  attention(text: string): string { return this.paint('33', text); }

  table(rows: Array<Record<string, unknown>>, columns: Array<[key: string, label: string]>): void {
    if (rows.length === 0) { this.line(this.dim('(none)')); return; }
    const cells = rows.map((r) => columns.map(([k]) => cell(r[k])));
    const widths = columns.map(([, label], i) => Math.min(48, Math.max(label.length, ...cells.map((c) => c[i].length))));
    const fmt = (values: string[]) => values.map((v, i) => (v.length > widths[i] ? `${v.slice(0, widths[i] - 1)}…` : v.padEnd(widths[i]))).join('  ').trimEnd();
    this.line(this.dim(fmt(columns.map(([, l]) => l))));
    for (const c of cells) this.line(fmt(c));
  }

  private paint(code: string, text: string): string { return this.color ? `\u001b[${code}m${text}\u001b[0m` : text; }
}

function cell(value: unknown): string {
  if (value === undefined || value === null) return '—';
  if (Array.isArray(value)) return value.join(',');
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  return String(value).replace(/\s+/g, ' ');
}

export function csv(rows: Array<Record<string, unknown>>, columns: string[]): string {
  const esc = (v: unknown) => {
    const s = v === undefined || v === null ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [columns.join(','), ...rows.map((r) => columns.map((c) => esc(r[c])).join(','))].join('\n') + '\n';
}
