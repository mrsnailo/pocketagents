-- R2 prompt and context.
--
-- session_context: messages the runtime adds to a session's model transcript that are not
-- chat rows (environment block, a skill the owner forced, loop notes, the frozen memory
-- block). Each follows the message row `after_seq`, so a request rebuilt from the database
-- is the same request that was sent, and the next one only appends.
CREATE TABLE IF NOT EXISTS session_context (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  after_seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  content TEXT NOT NULL,
  meta_json TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_context_session ON session_context(session_id, id);

-- Tool results at or before this seq that a compaction kept in its tail are sent as a
-- one-line stub. Results are shortened only by a compaction, never between two requests.
ALTER TABLE session_compactions ADD COLUMN pruned_through_seq INTEGER NOT NULL DEFAULT 0;
