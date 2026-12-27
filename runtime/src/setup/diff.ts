/**
 * Line diff for the owner's review of a changed skill (R6). Small inputs only (skills are at
 * most 500 lines), so a plain longest-common-subsequence table is enough.
 */

export interface DiffSummary {
  /** Lines starting with "+ ", "- " or "  " (context); runs of unchanged lines are folded. */
  lines: string[];
  added: number;
  removed: number;
}

/** Unchanged lines kept around each change. */
const CONTEXT = 2;
/** Lines a diff may show in an ask; the rest is counted. */
export const DIFF_MAX_LINES = 400;

export function lineDiff(before: string, after: string): DiffSummary {
  const a = before.split('\n');
  const b = after.split('\n');
  const n = a.length;
  const m = b.length;
  const table: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const ops: Array<{ op: ' ' | '+' | '-'; text: string }> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { ops.push({ op: ' ', text: a[i] }); i++; j++; }
    else if (table[i + 1][j] >= table[i][j + 1]) { ops.push({ op: '-', text: a[i] }); i++; }
    else { ops.push({ op: '+', text: b[j] }); j++; }
  }
  while (i < n) ops.push({ op: '-', text: a[i++] });
  while (j < m) ops.push({ op: '+', text: b[j++] });

  const keep = ops.map((o, k) => o.op !== ' ' || ops.slice(Math.max(0, k - CONTEXT), k + CONTEXT + 1).some((x) => x.op !== ' '));
  const lines: string[] = [];
  let folded = 0;
  const flush = () => { if (folded > 0) { lines.push(`  … ${folded} unchanged line${folded === 1 ? '' : 's'}`); folded = 0; } };
  ops.forEach((o, k) => {
    if (!keep[k]) { folded++; return; }
    flush();
    lines.push(`${o.op} ${o.text}`);
  });
  flush();
  const added = ops.filter((o) => o.op === '+').length;
  const removed = ops.filter((o) => o.op === '-').length;
  const shown = lines.length > DIFF_MAX_LINES ? [...lines.slice(0, DIFF_MAX_LINES), `  … ${lines.length - DIFF_MAX_LINES} more lines`] : lines;
  return { lines: shown, added, removed };
}
