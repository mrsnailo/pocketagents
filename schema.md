# PocketAgents — Database Schema

Version 0.2 (Phase 2) · Derived from PRD v1.3 + `architecture.md` v0.2 · Status: development baseline

Note: the original template asked for PostgreSQL. The PRD locks SQLite (§1, §4.4) because everything runs on one phone. This document is therefore **SQLite DDL** (standard SQL, SQLite dialect) plus Kotlin **Room entities** for supervisor-local state. The storage port (PRD §15) keeps a cloud Postgres migration possible later behind the same repository interface.

## 1. Storage layout

| File | Owner | Contents |
| --- | --- | --- |
| `app_data/db/global.db` | Runtime only | projects, agents, skills, MCP, providers, preauthorizations, config history, router state, usage, budgets, audit log, app config, link cache |
| `app_data/db/p_<project_id>.db` | Runtime only | sessions, messages, tasks, runs, approvals, schedules, notes (+FTS5 + vec), handoffs, tool-result spill |
| Room (`supervisor.db`) | Supervisor only | lifecycle flags, schedule mirror, inbox queue, next wake, approval mirror (D17) |

- All three in WAL mode; `PRAGMA foreign_keys = ON`.
- Forward-only migrations via `PRAGMA user_version`, run by the runtime at startup (§7).
- Attachments and workspace files live on disk under the project workspace; the DB stores references inside `blocks_json`.
- IDs are UUID strings; timestamps are unix milliseconds (INTEGER).

## 2. Global database — DDL

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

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
                 CHECK (purpose IN ('chat','job','sub_agent','embedding','other')),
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
```

Example `agents.config_json` for an API route (only API routes participate in fallback):

```json
{
  "route": { "kind": "api_provider", "providerId": "gemini", "model": "<verified-model-id>" },
  "apiFallbackCombo": [
    { "providerId": "gemini", "model": "<verified-model-id>" },
    { "providerId": "provider_b", "model": "<verified-model-id>" }
  ],
  "tools": ["http_fetch", "web_search", "notes_read", "notes_write"],
  "memoryNamespace": "default",
  "temperature": 0.2,
  "rememberAcrossConversations": true
}
```

A CLI-agent route instead sets `route` to `{ "kind": "cli_agent", "adapterId": "opencode", "version": "<pinned-version>", "config": {} }` and does not have an API fallback combo. The adapter ID/version must exist in the host-managed `cli_adapters` registry. The host's bootstrap policy supplies allowed executables, arguments, workspace, network/environment scope, time/output limits, cancellation and approval requirements; config cannot broaden that policy. Route kind is explicit and there is never implicit fallback between CLI agents and API providers.

## 3. Project database — DDL (template, instantiated as `p_<project_id>.db`)

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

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
```

## 4. Full-text and vector search

```sql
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
```

```sql
-- sqlite-vec (created only when an embeddings provider is configured, F9).
-- Dimension is fixed at creation from the provider (384 shown as example).
-- Exact vec0 syntax is validated in spike #2.
CREATE VIRTUAL TABLE notes_vec USING vec0(
  embedding FLOAT[384]
);

-- KNN retrieval joining back to notes via rowid (syntax confirmed in spike #2):
SELECT n.*
FROM notes n
JOIN notes_vec v ON v.rowid = n.rowid
WHERE v.embedding MATCH ?1 AND k = 10;
```

FTS-only mode: when no embeddings provider exists, `notes_vec` is absent and retrieval is `notes_fts` MATCH queries only (PRD §4.4).

## 5. Supervisor Room entities (process `:main`, Kotlin)

Authoritative only for alarm registration and lifecycle — never for agent data (D1, D6).

```kotlin
@Entity(tableName = "lifecycle_flags")
data class LifecycleFlag(
    @PrimaryKey val key: String,     // "state", "pause_all", "last_transition_at"
    val value: String
)

@Entity(tableName = "schedule_mirror")
data class ScheduleMirror(
    @PrimaryKey val id: String,
    val projectId: String,
    val agentId: String,
    val nextRun: Long,
    val enabled: Boolean
)

@Entity(tableName = "inbox_queue")
data class InboxItem(
    @PrimaryKey val id: String,
    val type: String,                // chat.send | job.run | approval.decide | approval.expire | config.*
    val payloadJson: String,
    val createdAt: Long,
    val deliveredAt: Long? = null,
    val attemptCount: Int = 0
)

@Entity(tableName = "next_wake")
data class NextWake(
    @PrimaryKey val id: Int = 1,     // single-row table
    val atMillis: Long?
)

// D17 (was gap A6): pending approvals are mirrored so they survive reboot or
// a dismissed notification while the runtime is ASLEEP. Written from
// `approval.request` frames, cleared on `approval.decide` / `approval.expired`
// / `config.sync`. Never stores payload beyond the summary line.
@Entity(tableName = "approval_mirror")
data class ApprovalMirror(
  @PrimaryKey val id: String,
  val taskId: String,
  val runId: String,
  val kind: String,
  val toolName: String?,
  val summary: String,
  val policy: String,
  val expiresAt: Long
)

```

## 6. Invariants

1. **Single writer:** only the runtime opens `global.db` and project DBs. The supervisor never touches them (architecture.md §5).
2. **Namespace scoping:** every row in a project DB carries `project_id`; the harness enforces that queries scope by it (PRD §4.4).
3. **Approval gating:** a side-effecting tool call references a decided `approval_id` or a matching `preauthorizations` row — enforced in the harness layer, since SQLite cannot express it across tables.
4. **Frozen cost:** `usage.cost_usd_micros` is computed and written once at completion time; never updated later (F27).
5. **Claim discipline:** `tasks.claimed_by` is only ever set via the atomic `UPDATE ... WHERE status='open'` form; leases always carry `claim_expires_at` (F28).
6. **Notes supersede:** note updates for corrections create a new note with `superseded_by`; the original row is never deleted (F33).
7. **No secrets in SQLite:** provider keys and MCP secrets live in the Android Keystore. Reference scheme (resolution C4): alias `secret:provider:<name>` and `secret:mcp:<name>`, where `<name>` matches `providers.name` / `mcp_servers.name` — the row tables enumerate *which* secrets exist (never their values), which is what `pa doctor` checks. Gateway tokens: `secret:gateway:<id>`. Wipe rule: deleting a provider/MCP row deletes its alias in the same runtime→supervisor `config.sync` step; there is no list-values endpoint anywhere.

## 7. Migration policy

- `PRAGMA user_version` is the migration counter. Migrations live in `runtime/migrations/<n>_<name>.sql`, forward-only, applied transactionally at startup before `ready`.
- Any schema change that cannot be expressed forward-only goes through export → new DB → import (encrypted backup is the safety net, F14).
- Room uses its own migration path for supervisor entities.
- Schema version is reported in the `ready` frame and checked by the supervisor (`api-docs.md` §1.3).

## 8. Decisions made here

- **D7 — Table placement:** global DB holds config, router state, usage, budgets, audit; project DBs hold conversational/operational data. Rationale: cross-project quota and router state are queried globally; per-project data is deleted/exported with its project.
- **D8 — `usage` stays a daily rollup** (PRD §7 shape) extended with `purpose` + frozen cost; per-action detail lives in `audit_log`, not in `usage`.

Open items: exact `vec0` DDL and dimension (spike #2); SQLite driver — `node:sqlite` vs native build (D5, spike #2).
