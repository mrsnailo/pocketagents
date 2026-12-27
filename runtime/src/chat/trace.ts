/**
 * R2 trace: one row per model request and per tool call of a chat turn, so a failed turn can be
 * read back exactly (`trace.query`, `pa session trace`). Stored in the project database next to
 * the messages, kept for `TRACE_RETENTION_MS`, and never holds keys: requests are recorded as the
 * messages appended since the previous request plus the tool names, not as HTTP bodies.
 */
import type { Db } from '../db/index.js';

/** Rows older than this are removed. */
export const TRACE_RETENTION_MS = 7 * 24 * 60 * 60_000;
/** Longest input or output text stored per row. */
export const TRACE_FIELD_MAX_CHARS = 32_000;
/** Most rows one `trace.query` returns. */
export const TRACE_QUERY_MAX_ROWS = 500;

export interface TraceRow {
  id: number;
  sessionId: string;
  turnId: string;
  round: number;
  kind: 'model' | 'tool';
  /** `provider/model` for a model request, the tool name for a tool call. */
  name: string;
  callId: string | null;
  input: unknown;
  output: unknown;
  tokensIn: number;
  tokensOut: number;
  tokensCached: number;
  latencyMs: number;
  ok: boolean;
  error: string | null;
  createdAt: number;
}

export type TraceInput = Omit<TraceRow, 'id' | 'createdAt' | 'ok'> & { ok: boolean; createdAt?: number };

function capped(value: unknown): string {
  let text: string;
  try { text = JSON.stringify(value ?? null); } catch { text = JSON.stringify('[unserializable]'); }
  return text.length <= TRACE_FIELD_MAX_CHARS
    ? text
    : JSON.stringify({ truncated: true, chars: text.length, head: text.slice(0, TRACE_FIELD_MAX_CHARS) });
}

let writes = 0;

/** Store one trace row. Tracing never fails a turn. */
export function recordTrace(db: Db | undefined, row: TraceInput): void {
  if (!db) return;
  try {
    const now = row.createdAt ?? Date.now();
    db.run(
      `INSERT INTO turn_trace (session_id, turn_id, round, kind, name, call_id, input_json, output_json, tokens_in, tokens_out, tokens_cached, latency_ms, ok, error, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.sessionId, row.turnId, row.round, row.kind, row.name.slice(0, 200), row.callId,
      capped(row.input), capped(row.output), Math.round(row.tokensIn), Math.round(row.tokensOut), Math.round(row.tokensCached),
      Math.round(row.latencyMs), row.ok ? 1 : 0, row.error ? row.error.slice(0, 500) : null, now,
    );
    if (++writes % 200 === 1) db.run('DELETE FROM turn_trace WHERE created_at < ?', now - TRACE_RETENTION_MS);
  } catch { /* a database without the table, or a full disk: the turn goes on */ }
}

/** Trace rows of a session (optionally one turn), oldest first. */
export function queryTrace(db: Db | undefined, sessionId: string, opts: { turnId?: string; limit?: number } = {}): TraceRow[] {
  if (!db || !sessionId) return [];
  const limit = Math.max(1, Math.min(TRACE_QUERY_MAX_ROWS, Math.floor(opts.limit ?? 200)));
  try {
    const rows = db.query<Record<string, unknown>>(
      `SELECT * FROM (
         SELECT * FROM turn_trace WHERE session_id = ?${opts.turnId ? ' AND turn_id = ?' : ''} ORDER BY id DESC LIMIT ?
       ) ORDER BY id`,
      ...(opts.turnId ? [sessionId, opts.turnId, limit] : [sessionId, limit]),
    );
    const parse = (raw: unknown): unknown => { try { return JSON.parse(String(raw)); } catch { return null; } };
    return rows.map((r) => ({
      id: Number(r.id), sessionId: String(r.session_id), turnId: String(r.turn_id), round: Number(r.round),
      kind: r.kind === 'tool' ? 'tool' : 'model', name: String(r.name), callId: r.call_id == null ? null : String(r.call_id),
      input: parse(r.input_json), output: parse(r.output_json),
      tokensIn: Number(r.tokens_in), tokensOut: Number(r.tokens_out), tokensCached: Number(r.tokens_cached),
      latencyMs: Number(r.latency_ms), ok: Number(r.ok) === 1, error: r.error == null ? null : String(r.error), createdAt: Number(r.created_at),
    }));
  } catch {
    return [];
  }
}
