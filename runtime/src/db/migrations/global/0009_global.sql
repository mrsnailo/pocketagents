-- B3: browser tasks persistence and durability
-- 1. browser_tasks table for durable task state across restarts
-- 2. Index on status for efficient active task queries
CREATE TABLE browser_tasks (
  task_id      TEXT PRIMARY KEY,
  agent_id     TEXT,
  session_id   TEXT,
  goal         TEXT NOT NULL,
  domains_json TEXT NOT NULL,
  space        TEXT NOT NULL,
  space_key    TEXT,
  status       TEXT NOT NULL CHECK (status IN ('pending','active','closed')),
  mode         TEXT NOT NULL DEFAULT 'AGENT',
  approval_id  TEXT NOT NULL,
  http_hosts_json TEXT NOT NULL DEFAULT '[]',
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER,
  closed_at    INTEGER
);
CREATE INDEX idx_browser_tasks_status ON browser_tasks(status);