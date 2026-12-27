-- R4 background agents: a schedule carries what the agent is asked to do, and every firing is a
-- row in schedule_runs (run history, "Run now", the Home inbox).
--
-- schedules.prompt: the message the agent receives on each run. NULL = a schedule from before
-- R4; such a schedule is recorded as `skipped` (NO_PROMPT) and never reaches a model.
-- schedules.title: the owner's name for it (also the name of the chat its runs go to).
-- schedules.notify: 0 = the run finishes silently (history only); approvals still notify.
-- schedules.session_id: the chat the runs are written to, created on the first run.
-- schedules.approval_window_ms: how long an unattended run waits for the owner to approve a
-- change from the notification before the change is denied. NULL = the default.
-- schedules.template: the built-in template the schedule was made from ('daily_briefing'), or NULL.
ALTER TABLE schedules ADD COLUMN title TEXT;
ALTER TABLE schedules ADD COLUMN prompt TEXT;
ALTER TABLE schedules ADD COLUMN notify INTEGER NOT NULL DEFAULT 1;
ALTER TABLE schedules ADD COLUMN session_id TEXT;
ALTER TABLE schedules ADD COLUMN approval_window_ms INTEGER;
ALTER TABLE schedules ADD COLUMN template TEXT;

-- status: running | completed | silent (finished with nothing to report) | failed | stopped |
-- paused | skipped (never reached a model: no prompt, agent disabled, execution paused).
-- trigger: alarm | manual.
CREATE TABLE IF NOT EXISTS schedule_runs (
  id TEXT PRIMARY KEY,
  schedule_id TEXT NOT NULL,
  session_id TEXT,
  agent_id TEXT NOT NULL,
  trigger TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT,
  error_code TEXT,
  approvals_asked INTEGER NOT NULL DEFAULT 0,
  approvals_denied INTEGER NOT NULL DEFAULT 0,
  notified INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_schedule_runs_schedule ON schedule_runs(schedule_id, started_at);
CREATE INDEX IF NOT EXISTS idx_schedule_runs_started ON schedule_runs(started_at);
