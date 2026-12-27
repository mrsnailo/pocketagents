CREATE TABLE approvals (
  approval_id   TEXT PRIMARY KEY,
  task_id       TEXT,
  run_id        TEXT,
  kind          TEXT,
  tool_name     TEXT,
  summary       TEXT,
  payload_json  TEXT,          -- JSON-encoded payload (may be null)
  expires_at    INTEGER NOT NULL,
  policy        TEXT,
  notify        INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','edited','expired')),
  event_id      TEXT,
  created_at    INTEGER NOT NULL
);
CREATE INDEX idx_approvals_status ON approvals(status);
CREATE INDEX idx_approvals_expires_at ON approvals(expires_at);
