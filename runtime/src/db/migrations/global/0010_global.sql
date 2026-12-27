-- Forward migration: usage_events per-request ledger (U1)
-- One row per model request or paid tool call.
-- Retention: 90 days of events; the existing daily `usage` table stays as the permanent rollup and budget source.

CREATE TABLE usage_events (
  id              INTEGER PRIMARY KEY,
  ts              INTEGER NOT NULL,          -- epoch ms
  project_id      TEXT NOT NULL DEFAULT '',
  agent_id        TEXT NOT NULL DEFAULT '',
  session_id      TEXT NOT NULL DEFAULT '',
  turn_id         TEXT NOT NULL DEFAULT '',
  round           INTEGER NOT NULL DEFAULT 0,
  route_kind      TEXT NOT NULL DEFAULT 'api_provider'
                     CHECK (route_kind IN ('api_provider','cli_agent','mcp')),
  provider        TEXT NOT NULL DEFAULT '',
  model           TEXT NOT NULL DEFAULT '',
  purpose         TEXT NOT NULL DEFAULT 'chat'
                     CHECK (purpose IN ('chat','tool_round','summary','compaction','job','sub_agent','embedding','cli_agent','tool')),
  tokens_in       INTEGER NOT NULL DEFAULT 0,
  tokens_out      INTEGER NOT NULL DEFAULT 0,
  tokens_cached   INTEGER NOT NULL DEFAULT 0,
  tokens_reasoning INTEGER NOT NULL DEFAULT 0,
  estimated       INTEGER NOT NULL DEFAULT 0,  -- 1 = estimated (chars/4), 0 = real provider usage
  cost_usd_micros INTEGER NOT NULL DEFAULT 0,
  free            INTEGER NOT NULL DEFAULT 0,  -- 1 = free model (:free/keyless), 0 = paid
  latency_ms      INTEGER NOT NULL DEFAULT 0,
  ok              INTEGER NOT NULL DEFAULT 1,
  error_code      TEXT,
  stop_reason     TEXT
);

CREATE INDEX IF NOT EXISTS idx_usage_events_ts ON usage_events(ts);
CREATE INDEX IF NOT EXISTS idx_usage_events_agent_ts ON usage_events(agent_id, ts);
CREATE INDEX IF NOT EXISTS idx_usage_events_session_ts ON usage_events(session_id, ts);
CREATE INDEX IF NOT EXISTS idx_usage_events_model_ts ON usage_events(model, ts);
CREATE INDEX IF NOT EXISTS idx_usage_events_turn ON usage_events(turn_id);