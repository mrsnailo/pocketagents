


-- project_id is redundant with the DB file but kept for export/merge
-- and because the PRD requires it on every row (§4.4).

CREATE TABLE sessions (
  id              TEXT PRIMARY KEY,
  project_id      TEXT NOT NULL,
  agent_id        TEXT NOT NULL,
  title           TEXT,
  started_at      INTEGER NOT NULL,
  ended_at        INTEGER,
  last_message_at INTEGER,
  archived_at     INTEGER,              -- §18 swipe-to-archive; null = active
  unread_count    INTEGER NOT NULL DEFAULT 0  -- §18 badges; cleared on open
);
CREATE INDEX idx_sessions_agent ON sessions(agent_id, last_message_at DESC);

CREATE TABLE messages (
  id          TEXT PRIMARY KEY,
  session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  role        TEXT NOT NULL CHECK (role IN ('user','assistant','tool','system')),
  content      TEXT NOT NULL,              -- plain-text form
  blocks_json TEXT NOT NULL DEFAULT '[]',  -- rich blocks per PRD §18
  tokens      INTEGER NOT NULL DEFAULT 0,
  ts          INTEGER NOT NULL,
  seq         INTEGER NOT NULL,            -- ordering + resume resend
  reply_to    TEXT REFERENCES messages(id),          -- §18 reply
  edited_at   INTEGER,                               -- §18 edit-and-resend
  edit_of     TEXT REFERENCES messages(id),          -- edited copy points at original
  parent_message_id TEXT REFERENCES messages(id)     -- §18 branch (message DAG)
);
CREATE INDEX idx_messages_session ON messages(session_id, seq);

CREATE TABLE tasks (
  id                TEXT PRIMARY KEY,
  project_id        TEXT NOT NULL,
  agent_id          TEXT NOT NULL,
  parent_task_id    TEXT REFERENCES tasks(id),        -- delegation (F12)
  status            TEXT NOT NULL DEFAULT 'open'
                    CHECK (status IN ('open','claimed','running','waiting_approval',
                                      'waiting_browser','done','failed','cancelled')),
  claimed_by        TEXT,                 -- run id holding the execution lock (F28)
  claim_expires_at  INTEGER,              -- lease; expired leases release the claim
  input_json        TEXT NOT NULL DEFAULT '{}',
  output_json       TEXT,
  error             TEXT,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);
CREATE INDEX idx_tasks_status ON tasks(status, updated_at);

-- F28 atomic claim (single assignee + execution lock):
--   UPDATE tasks SET status='claimed', claimed_by=?, claim_expires_at=?
--   WHERE id=? AND status='open';
-- release on failure/timeout:
--   UPDATE tasks SET status='open', claimed_by=NULL, claim_expires_at=NULL
--   WHERE id=? AND status='claimed';

CREATE TABLE runs (
  id         TEXT PRIMARY KEY,
  task_id    TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  started_at INTEGER NOT NULL,
  ended_at   INTEGER,
  status     TEXT NOT NULL DEFAULT 'running'
             CHECK (status IN ('running','done','failed','cancelled','interrupted')),
  error      TEXT,
  tokens_in  INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_runs_task ON runs(task_id);

CREATE TABLE approvals (
  id                  TEXT PRIMARY KEY,
  task_id             TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  run_id              TEXT REFERENCES runs(id) ON DELETE CASCADE,
  kind                TEXT NOT NULL,      -- 'tool_call' | 'browser_action' | 'send' | 'post' | 'deploy' | 'spend'
  tool_name           TEXT,
  payload_json        TEXT NOT NULL,      -- exact action params; never executed before a decision
  status              TEXT NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending','approved','edited','rejected','expired','auto_rejected')),
  edited_payload_json TEXT,               -- set when the owner chose Edit
  policy              TEXT NOT NULL DEFAULT 'wake_and_ask'
                      CHECK (policy IN ('wake_and_ask','scoped_preauth','auto_reject')),  -- F25
  expires_at          INTEGER NOT NULL,
  decided_at          INTEGER,
  decided_by          TEXT
);
CREATE INDEX idx_approvals_pending ON approvals(status, expires_at);

CREATE TABLE schedules (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  agent_id   TEXT NOT NULL,
  cron_expr  TEXT,                       -- null for one-time
  run_at     INTEGER,                    -- one-time timestamp; null for cron
  next_run   INTEGER NOT NULL,
  enabled    INTEGER NOT NULL DEFAULT 1,
  wake_policy TEXT NOT NULL DEFAULT 'wake_and_ask'
             CHECK (wake_policy IN ('wake_and_ask','scoped_preauth','auto_reject')),
  preauth_json TEXT,                     -- scoped pre-auth spec when wake_policy='scoped_preauth'
  last_run_at INTEGER,
  last_status TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_schedules_next ON schedules(enabled, next_run);

CREATE TABLE notes (
  id            TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL,
  title         TEXT NOT NULL,
  body          TEXT NOT NULL,
  tags          TEXT NOT NULL DEFAULT '[]',   -- JSON array
  source        TEXT NOT NULL DEFAULT 'agent' CHECK (source IN ('agent','user','summary')),
  superseded_by TEXT REFERENCES notes(id),    -- F33: supersede, never delete
  valid_until   INTEGER,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX idx_notes_project ON notes(project_id, updated_at DESC);

CREATE TABLE handoffs (
  agent_id             TEXT PRIMARY KEY,
  summary              TEXT NOT NULL,     -- pending work, blockers, next step (F29)
  pending_approval_ids TEXT NOT NULL DEFAULT '[]',
  active_task_ids      TEXT NOT NULL DEFAULT '[]',
  written_at           INTEGER NOT NULL
);
-- the ~2 KB boot pack (F29) is assembled at wake from handoffs + open tasks +
-- pending approvals + quota state; it is not stored as a separate table.

CREATE TABLE tool_results (               -- spill for oversized tool outputs (F26)
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id     TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  tool_name  TEXT NOT NULL,
  call_ts    INTEGER NOT NULL,
  full_body  TEXT NOT NULL,               -- model context gets head + tail only
  truncated  INTEGER NOT NULL DEFAULT 0
);

-- FTS5 external-content table: notes stays the canonical store
CREATE VIRTUAL TABLE notes_fts USING fts5(
  title, body, tags,
  content='notes', content_rowid='rowid'
);

CREATE TRIGGER notes_ai AFTER INSERT ON notes BEGIN
  INSERT INTO notes_fts(rowid, title, body, tags)
  VALUES (new.rowid, new.title, new.body, new.tags);
END;
CREATE TRIGGER notes_ad AFTER DELETE ON notes BEGIN
  INSERT INTO notes_fts(notes_fts, rowid, title, body, tags)
  VALUES ('delete', old.rowid, old.title, old.body, old.tags);
END;
CREATE TRIGGER notes_au AFTER UPDATE ON notes BEGIN
  INSERT INTO notes_fts(notes_fts, rowid, title, body, tags)
  VALUES ('delete', old.rowid, old.title, old.body, old.tags);
  INSERT INTO notes_fts(rowid, title, body, tags)
  VALUES (new.rowid, new.title, new.body, new.tags);
END;
