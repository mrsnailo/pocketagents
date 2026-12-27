-- R6 self-setup: every change an agent made to its own setup after the owner approved it
-- (skills, MCP servers, tool grants, jobs). Settings › "Changes made by agents" lists these
-- rows and undoes one; `detail_json` holds what the undo needs, never a secret.

CREATE TABLE IF NOT EXISTS setup_changes (
  id          TEXT PRIMARY KEY,
  agent_id    TEXT NOT NULL,
  session_id  TEXT,
  project_id  TEXT,
  approval_id TEXT,
  kind        TEXT NOT NULL,
  target_id   TEXT,
  title       TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at  INTEGER NOT NULL,
  undone_at   INTEGER,
  undo_note   TEXT
);

CREATE INDEX IF NOT EXISTS idx_setup_changes_created ON setup_changes(created_at);
CREATE INDEX IF NOT EXISTS idx_setup_changes_agent ON setup_changes(agent_id, created_at);
