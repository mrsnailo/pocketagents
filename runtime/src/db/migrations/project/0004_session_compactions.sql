-- Saved conversation compaction (between turns). When a session's history
-- grows past the model window threshold, or the owner asks, the older part
-- is summarised once and stored here. Later turns send the latest summary
-- plus the messages after `covers_through_seq`. Raw messages are never
-- rewritten or deleted; the app still shows all of them.
CREATE TABLE IF NOT EXISTS session_compactions (
  id                    TEXT PRIMARY KEY,
  session_id            TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  covers_through_seq    INTEGER NOT NULL,          -- last messages.seq folded into the summary
  first_kept_message_id TEXT,                      -- first message still sent verbatim (a user turn)
  summary               TEXT NOT NULL,
  trigger               TEXT NOT NULL CHECK (trigger IN ('auto','manual')),
  summarized_messages   INTEGER NOT NULL DEFAULT 0,
  created_at            INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_compactions_session ON session_compactions(session_id, covers_through_seq DESC);
