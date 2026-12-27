-- R6 jobs: a schedule is work the agent does by itself, in one of three modes.
--   once        run_at (as before)
--   recurring   cron_expr (as before)
--   continuous  run, then wait delay_ms after the run ends, then run again (never overlapping)
-- notify_policy: always | changes | never (failures always notify); NULL = derived from notify.
-- Stop conditions: max_runs, until_at, or the agent ends the job (agent_can_end, reply JOB_DONE).
ALTER TABLE schedules ADD COLUMN mode TEXT;
ALTER TABLE schedules ADD COLUMN delay_ms INTEGER;
ALTER TABLE schedules ADD COLUMN notify_policy TEXT;
ALTER TABLE schedules ADD COLUMN max_runs INTEGER;
ALTER TABLE schedules ADD COLUMN until_at INTEGER;
ALTER TABLE schedules ADD COLUMN run_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE schedules ADD COLUMN ended_reason TEXT;
ALTER TABLE schedules ADD COLUMN agent_can_end INTEGER NOT NULL DEFAULT 0;
ALTER TABLE schedules ADD COLUMN created_by TEXT;
