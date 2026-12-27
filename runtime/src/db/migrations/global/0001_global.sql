


CREATE TABLE projects (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  workspace_dir TEXT NOT NULL DEFAULT '',
  created_at    INTEGER NOT NULL
);

CREATE TABLE agents (
  id            TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  description   TEXT NOT NULL DEFAULT '',
  instructions  TEXT NOT NULL,
  -- config_json: model combo, tools allowlist, temperature, memory namespace,
  -- rememberAcrossConversations; see example below
  config_json   TEXT NOT NULL DEFAULT '{}',
  approval_mode TEXT NOT NULL DEFAULT 'ask_first'
                CHECK (approval_mode IN ('ask_first','accept_edits','plan_only')),
  enabled       INTEGER NOT NULL DEFAULT 1,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX idx_agents_project ON agents(project_id);

CREATE TABLE skills (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL,
  source      TEXT NOT NULL,          -- folder path or git URL
  source_ref  TEXT,                   -- commit/branch, when git
  enabled     INTEGER NOT NULL DEFAULT 0,  -- review before enabling
  created_at  INTEGER NOT NULL
);

CREATE TABLE skill_versions (
  id           TEXT PRIMARY KEY,
  skill_id     TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  version      INTEGER NOT NULL,
  content_json TEXT NOT NULL,         -- SKILL.md + bundled files snapshot (F32)
  test_input   TEXT,                  -- optional saved test input (F32)
  created_at   INTEGER NOT NULL,
  UNIQUE (skill_id, version)
);

CREATE TABLE agent_skills (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  PRIMARY KEY (agent_id, skill_id)
);

CREATE TABLE mcp_servers (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE,
  transport   TEXT NOT NULL CHECK (transport IN ('streamable_http','sse','bundled_js')),
  endpoint    TEXT,                   -- null for bundled_js
  enabled     INTEGER NOT NULL DEFAULT 0,
  config_json TEXT NOT NULL DEFAULT '{}'
  -- secrets are write-only and live in the Android Keystore, never here
);

CREATE TABLE agent_mcp (
  agent_id  TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  PRIMARY KEY (agent_id, server_id)
);

CREATE TABLE providers (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE,
  base_url    TEXT NOT NULL,
  models_json TEXT NOT NULL DEFAULT '[]',
  free_tier   INTEGER NOT NULL DEFAULT 0,
  enabled     INTEGER NOT NULL DEFAULT 1,
  config_json TEXT NOT NULL DEFAULT '{}'
  -- API keys live in Android Keystore, referenced by provider id; never stored here.
);

-- Host-installed / built-in CLI adapters are distinct from model API providers.
-- This registry is host-managed: agent config selects an id/version but cannot
-- register an executable path, shell command, raw arguments, or capabilities.
CREATE TABLE cli_adapters (
  id              TEXT NOT NULL,
  version         TEXT NOT NULL,
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  enabled         INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (id, version)
);

CREATE TABLE preauthorizations (
  id             TEXT PRIMARY KEY,
  project_id     TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  agent_id       TEXT REFERENCES agents(id) ON DELETE CASCADE,  -- null = all agents in project
  action_pattern TEXT NOT NULL,      -- e.g. 'http_fetch:POST:https://api.example.com/*'
  -- Grammar (resolution B7): exactly 3 colon-separated fields
  -- tool:method:URL-glob. `*` matches within one path segment, `**` across
  -- segments; scheme+host must match literally (no wildcard host). The harness
  -- re-evaluates the pattern against the FINAL call args at execution time —
  -- a pre-auth is never cached against pre-match args.
  scope          TEXT NOT NULL CHECK (scope IN ('agent','job')),
  job_id         TEXT,               -- set when scope='job' (F25 scoped pre-auth)
  -- No FK possible: `schedules` live in the project DB, this table is global.
  -- On project delete, the runtime sweeps preauthorizations rows with that
  -- project_id (and their dangling job scopes) in the same transaction (C2).
  expires_at     INTEGER,
  created_at     INTEGER NOT NULL
);

CREATE TABLE config_history (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_type   TEXT NOT NULL,       -- 'agent' | 'skill' | 'mcp_server' | 'preauthorization'
  -- schedules are intentionally NOT versioned (F31 scope); their history is
  -- the audit_log 'schedule.changed' rows (resolves C6 ambiguity).
  entity_id     TEXT NOT NULL,
  revision      INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL,
  changed_by    TEXT NOT NULL,       -- 'user' | 'cli' | 'agent:<id>'
  created_at    INTEGER NOT NULL
);
CREATE INDEX idx_config_history_entity ON config_history(entity_type, entity_id, revision);

CREATE TABLE router_state (
  route_kind        TEXT NOT NULL CHECK (route_kind IN ('api_provider','cli_agent')),
  provider          TEXT NOT NULL,          -- provider id or CLI adapter id
  model             TEXT NOT NULL,          -- model id or CLI adapter version/target
  cooldown_until    INTEGER NOT NULL DEFAULT 0,
  fail_count        INTEGER NOT NULL DEFAULT 0,  -- circuit opens at 3, half-open after cooldown
  tokens_used_today INTEGER NOT NULL DEFAULT 0,
  day               TEXT NOT NULL,               -- 'YYYY-MM-DD'
  PRIMARY KEY (route_kind, provider, model)
);
-- Day rollover: on first use, `if day != today then tokens_used_today=0,
-- fail_count=0, day=today` — single writer (the runtime) makes it race-free.
-- Free-quota estimate = provider's own daily ceiling entered in
-- providers.config_json (`free_tier_daily_tokens`) minus tokens_used_today;
-- if the provider publishes no limit, the UI shows tokens today vs the
-- owner's own cap instead (resolution B6).

CREATE TABLE usage (
  id             INTEGER PRIMARY KEY,
  day            TEXT NOT NULL,       -- 'YYYY-MM-DD'
  route_kind     TEXT NOT NULL DEFAULT 'api_provider'
                 CHECK (route_kind IN ('api_provider','cli_agent')),
  provider       TEXT NOT NULL,       -- API provider id or CLI adapter id
  model          TEXT NOT NULL,       -- model id or CLI adapter version/target
  purpose        TEXT NOT NULL DEFAULT 'chat'
                 CHECK (purpose IN ('chat','job','sub_agent','embedding','other','cli_agent')),
  tokens_in      INTEGER NOT NULL DEFAULT 0,
  tokens_out     INTEGER NOT NULL DEFAULT 0,
  requests       INTEGER NOT NULL DEFAULT 0,
  cost_usd_micros INTEGER NOT NULL DEFAULT 0,  -- frozen at write time (F27)
  -- '' = not scoped to a project/agent. SQLite UNIQUE treats NULLs as
  -- distinct, which would defeat the rollup upsert. No FK by design:
  -- usage history outlives project/agent deletes.
  project_id     TEXT NOT NULL DEFAULT '',
  agent_id       TEXT NOT NULL DEFAULT '',
  UNIQUE (day, route_kind, provider, model, purpose, project_id, agent_id)
);
CREATE INDEX idx_usage_day ON usage(day);

CREATE TABLE budgets (
  id          TEXT PRIMARY KEY,
  scope       TEXT NOT NULL CHECK (scope IN ('project','agent')),
  scope_id    TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('tokens_day','tokens_job','cost_day','wall_clock_ms')),
  limit_value INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  UNIQUE (scope, scope_id, kind)
);

CREATE TABLE audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts          INTEGER NOT NULL,
  actor       TEXT NOT NULL,          -- 'user' | 'cli' | 'system' | 'agent:<id>'
  action      TEXT NOT NULL,          -- 'approval.decided' | 'tool.called' | 'schedule.changed' | ...
  entity_type TEXT,
  entity_id   TEXT,
  detail_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX idx_audit_ts ON audit_log(ts);

CREATE TABLE app_config (
  key        TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
-- keys: wake.min_interval_ms, wake.max_per_day, idle.grace_ms, idle.grace_chat_ms,
-- quiet_hours, storage.budget_bytes, run.wall_clock_ms, run.token_cap,
-- gateway.base_url, gateway.daily_cap_usd, embeddings.provider, retention.days
-- CLI route config may select adapter IDs/capabilities, never raw shell commands, executable paths or inherited environment.

CREATE TABLE link_cache (              -- link previews (PRD §18)
  url         TEXT PRIMARY KEY,
  title       TEXT,
  description TEXT,
  image_path  TEXT,
  fetched_at  INTEGER NOT NULL
);
