-- R2 tool results: a result over its cap is cut when it is produced; the model sees the head
-- or tail and a notice naming the `read_result` call that continues. The whole text is kept
-- here, keyed by the call, so `read_result` can return the rest. `source` is set when the
-- output is untrusted (browser, web, a connected server), so a continuation is labelled too.
CREATE TABLE IF NOT EXISTS session_tool_results (
  call_id TEXT NOT NULL,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  tool TEXT NOT NULL,
  content TEXT NOT NULL,
  source TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, call_id)
);
-- (The older `tool_results` table of 0001 belongs to the unused run spill and is not this one.)
