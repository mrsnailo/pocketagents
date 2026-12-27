-- R2 trace: one row per model request and per tool call of a chat turn (runtime/src/chat/trace.ts).
-- A model row holds the messages appended since the previous request, the tool names sent, the
-- answer (text, tool calls, finish reason) and provider usage including cached tokens. A tool
-- row holds the arguments and the result the model received. Rows are kept for seven days.
CREATE TABLE IF NOT EXISTS turn_trace (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id TEXT NOT NULL,
  round INTEGER NOT NULL,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  call_id TEXT,
  input_json TEXT NOT NULL,
  output_json TEXT NOT NULL,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  tokens_cached INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  ok INTEGER NOT NULL,
  error TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_turn_trace_session ON turn_trace(session_id, id);
CREATE INDEX IF NOT EXISTS idx_turn_trace_created ON turn_trace(created_at);
