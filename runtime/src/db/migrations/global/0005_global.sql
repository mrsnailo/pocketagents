-- Forward migration: recreate `usage` so existing databases (which applied
-- 0001_global.sql before 'cli_agent' was added to the purpose CHECK) accept
-- the 'cli_agent' purpose recorded by the CLI agent route. Existing usage
-- rows are preserved; the new CHECK is a superset of the old one.
CREATE TABLE usage_new (
  id             INTEGER PRIMARY KEY,
  day            TEXT NOT NULL,
  route_kind     TEXT NOT NULL DEFAULT 'api_provider'
                 CHECK (route_kind IN ('api_provider','cli_agent')),
  provider       TEXT NOT NULL,
  model          TEXT NOT NULL,
  purpose        TEXT NOT NULL DEFAULT 'chat'
                 CHECK (purpose IN ('chat','job','sub_agent','embedding','other','cli_agent')),
  tokens_in      INTEGER NOT NULL DEFAULT 0,
  tokens_out     INTEGER NOT NULL DEFAULT 0,
  requests       INTEGER NOT NULL DEFAULT 0,
  cost_usd_micros INTEGER NOT NULL DEFAULT 0,
  project_id     TEXT NOT NULL DEFAULT '',
  agent_id       TEXT NOT NULL DEFAULT '',
  UNIQUE (day, route_kind, provider, model, purpose, project_id, agent_id)
);
INSERT INTO usage_new (id, day, route_kind, provider, model, purpose, tokens_in, tokens_out, requests, cost_usd_micros, project_id, agent_id)
  SELECT id, day, route_kind, provider, model, purpose, tokens_in, tokens_out, requests, cost_usd_micros, project_id, agent_id FROM usage;
DROP TABLE usage;
ALTER TABLE usage_new RENAME TO usage;
CREATE INDEX IF NOT EXISTS idx_usage_day ON usage(day);
