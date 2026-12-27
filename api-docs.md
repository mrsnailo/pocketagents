# PocketAgents — API Contract

Version 0.2 (Phase 2) · Derived from PRD v1.3 + `architecture.md` v0.2 · Status: development baseline

Covers two surfaces:
1. **Bridge API** — WebSocket between supervisor (`:main`) and runtime (`:agent`), loopback only.
2. **Admin API** — HTTP behind the supervisor's front door, used by the `pa` CLI (PRD §17).

Payloads are TypeScript interfaces; these are the source for the JSON Schemas in `shared/` that both processes validate against (F34).

## 1. Bridge API (WebSocket)

### 1.1 Transport and launch

- The **runtime binds** the WS server on `127.0.0.1:<random port>`; the **supervisor connects** as the client (OkHttp). Non-loopback bind = fatal error.
- Launch bundle (service Intent extras from supervisor): `port`, `token` (random per launch), and non-secret `host` config (`"android"`, DB paths, workspace dir). Never pass credentials in Intent extras, process arguments, logs, or disk.
- Every message is one JSON frame. The first frame in each direction must be `ready` (runtime → supervisor) / `hello` (supervisor → runtime) with the token. After authentication, the supervisor may send `secret.provide` for the selected API adapter only; it is an ephemeral one-session handoff held in memory and excluded from replay buffers, persistence, and logs. CLI secrets are supplied via the validated host's secret port, not route config.

### 1.2 Envelope and sequencing

```ts
interface Frame<T = unknown> {
  id: string;    // uuid v4, echoed in error frames as refId
  type: string;  // message type, e.g. "chat.send"
  ts: number;    // unix ms
  seq: number;   // per-direction monotonic counter assigned by the sender
  data?: T;
}
```

- Receivers track `lastSeenSeq` per direction.
- On (re)connect, the client sends `resume {lastSeenSeq}`; the peer replays frames after that `seq` from a ring buffer of the last 200 frames (D10). Chat content is not replayed from the buffer — use `chat.resync`.
- Frame validation: every frame is validated against its JSON Schema before dispatch (F34). A frame that fails validation is dropped and answered with `error` code `1004`.

### 1.3 Handshake and lifecycle

| Step | Frame | Direction |
| --- | --- | --- |
| 1. Wake | supervisor starts `:agent` service with launch bundle | — |
| 2. Connect | supervisor connects WS, sends `hello {token}` | S → R |
| 3. Ready | runtime opens DBs, runs migrations, sends `ready` | R → S |
| 4. Work | message catalog below | both |
| 5. Heartbeat | `ping` every 15 s from either side; `pong` replies. 45 s of silence = watchdog treats runtime as dead | both |
| 6. Sleep | runtime flushes DB, writes handoffs, sends `sleep.ready {nextWake}`; supervisor registers the exact alarm, sends `bye`, stops the service | R → S → R |

While the runtime is WAKING, chat/job messages are queued in the supervisor's Room inbox and flushed after `ready` (PRD §6).

### 1.4 Message catalog

#### Config writes from the UI (D16 — resolves A1)

The Compose UI talks to the supervisor only (architecture §4.4); supervisor-originated config writes travel as bridge frames and are written by the runtime (single-writer). All frames reuse the §1.2 envelope. Agent config accepts typed `api_provider` or `cli_agent` route targets. Phase 1 saves/reports both and dispatches CLI routes through a policy-enforcing host adapter selected by S11; if enforcement cannot be guaranteed, dispatch returns `CLI_ROUTE_UNSUPPORTED`.

| Type | Direction | Data | Replies |
| --- | --- | --- | --- |
| `config.set` | S → R | `{ entity: 'agent' \| 'skill' \| 'mcp_server' \| 'preauthorization' \| 'session', id?: string, patch: object }` — omitted `id` = create; `session` patch covers archive/rename (`archivedAt`, `title`); unread_count is written by the runtime on delivery | `config.sync`, `error 2001` |
| `config.delete` | S → R | `{ entity, id }` — runtime also sweeps dependent rows (project-delete cascade, Keystore alias wipe via supervisor) | `config.sync`, `error` |
| `config.sync` | R → S | `{ entity, id, revision, changedBy: 'user' \| 'cli' \| 'agent:<id>' }` — sent after every write; every `config.set`/`delete` appends one `config_history` revision (F31) | — |
| `note.write` | S → R | `{ projectId, note: { id?, title, body, tags } }` — F8; corrections create a new note + `superseded_by` on the old row (F33) | `note.sync` (R → S, same shape + id) |
| `pause_all` | S → R | `{ paused: boolean }` — F35 master switch; alarms still register, jobs skip with `cancelled` (app-flow §4) | `system.state` (R → S) `{ paused }` |

#### Chat

| Type | Direction | Data | Replies |
| --- | --- | --- | --- |
| `chat.send` | S → R | `ChatSend` | `chat.delta`*, `chat.done`, `error` |
| `chat.delta` | R → S | `ChatDelta` | — |
| `chat.done` | R → S | `ChatDone` | — |
| `chat.steer` | S → R | `ChatSteer` (F30) | `chat.delta`*, `chat.done`, `error` |
| `chat.resync` | S → R | `ChatResync` | `chat.history` |

```ts
interface ChatSend {
  agentId: string;
  sessionId?: string;              // omitted → runtime creates a new session
  content: string;
  attachments?: { name: string; mime: string; path: string }[];
  skillHint?: string;              // "/skill" override for this message
  replyToMessageId?: string;
  editOfMessageId?: string;        // §18 edit-and-resend: replaces that message's
                                   // content; original kept, edited_at set (D18)
  branchFromMessageId?: string;    // §18 branch: new DAG root at that message
}
interface ChatDelta {
  messageId: string;
  blockId: string;
  blockType: 'markdown' | 'code' | 'table' | 'math' | 'tool_chip' | 'approval_card'
            | 'plan' | 'artifact' | 'file' | 'link_preview';
  delta: string;                   // incremental text; JSON patch string for 'plan'
  done?: boolean;                  // block complete
}
interface ChatDone {
  messageId: string;
  sessionId: string;
  usage: { tokensIn: number; tokensOut: number; provider: string; model: string;
           costUsdMicros: number; purpose: 'chat' };
}
interface ChatSteer { runId: string; sessionId: string; content: string }
interface ChatResync { sessionId: string }
interface ChatHistory { sessionId: string; messages: { id: string; role: string;
                        content: string; blocksJson: string; ts: number }[] }
```

`chat.done` implies the usage row was committed (purpose `chat`, cost frozen) before the frame is sent.

#### Approvals

| Type | Direction | Data | Replies |
| --- | --- | --- | --- |
| `approval.request` | R → S | `ApprovalRequest` | `approval.decide`, `error` |
| `approval.decide` | S → R | `ApprovalDecide` (must include stable eventId for inbox replay) | `error` on 4001/4002/4003/4004; ack only after durable commit |
| `approval.expire` | S → R | `{ approvalId: string, eventId: string }` (supervisor-initiated expiry event, replayable) | `error` on 4001/4002/4003/4004; idempotent; precedence rules apply |
| `approval.expired` | R → S | `{ approvalId: string }` (informational/report) | — |

```ts
interface ApprovalRequest {
  approvalId: string;
  taskId: string;
  runId: string;
  kind: 'tool_call' | 'browser_action' | 'send' | 'post' | 'deploy' | 'spend';
  toolName?: string;
  summary: string;                 // human-readable one-liner for the card
  payload: unknown;                // exact action params — never executed pre-decision
  expiresAt: number;               // now + 30 min default (D9)
  policy: 'wake_and_ask' | 'scoped_preauth' | 'auto_reject';   // F25
  notify: boolean;                 // true → post a system notification (headless)
}
interface ApprovalDecide {
  approvalId: string;
  decision: 'approve' | 'reject' | 'edit';
  editedPayload?: unknown;         // required when decision='edit'
  note?: string;
}
```

Side-effect rule: the tool executes only after a decided approval (`approve` → original payload, `edit` → edited payload) or when a matching `preauthorizations` row covers the call. `expired` and `auto_reject` are treated as rejections and audited.

Parked-state and expiry rules (D15, updated for approval sleep/resume):
- For `waiting_approval`, the runtime commits task/run/approval/handoff state to SQLite, mirrors the approval summary + expiry to Room, registers expiry wake, and exits. The supervisor keeps the notification actionable across reboot without opening the runtime database.
- A user decision is persisted as a durable supervisor inbox event with a stable eventId (generated at decision time, replay-stable across launches). The supervisor acknowledges the decision only after the runtime commits the decision and deduplication record to SQLite; the Room event is retained until that acknowledgment. On crash between delivery and commit, replay uses the stable eventId for idempotent reprocessing. Waking/expiry/resume behavior: the runtime is woken by the event, applies the matching SQLite approval before resuming the loop, and records `deliveredAt` only at durable commit time. Expiry is delivered as `approval.expire` (supervisor→runtime) with its own stable eventId and is subject to the same commit-before-ack and idempotency rules; `approval.expired` is the runtime→supervisor informational report. Precedence: if a decision is committed before expiry is processed, the decision stands (expiry becomes a no-op/idempotent discard); if expiry is committed first, it causes rejection and a subsequent decision is rejected as already resolved. Duplicate decision/expiry events are idempotent; no pending approval is executed twice.
- Parked time is excluded from the active-run wall-clock budget. Active execution still has a bounded F27 run cap; approval expiry remains 30 minutes by default. A 10-minute no-progress watchdog does not run while the runtime is asleep.
- `waiting_browser` is Phase 3 only; its screen-off behavior does not imply that the runtime must remain alive.
- Quiet hours (Q4 resolution) suppress **notification posting only** (`notify` is held until the window ends); approval expiry, parking, and job results behave unchanged.

#### Activity (tool chips)

| Type | Direction | Data |
| --- | --- | --- |
| `tool.call` | R → S | `{ runId, callId, toolName, argsPreview: string }` |
| `tool.result` | R → S | `{ runId, callId, ok: boolean, summary: string, truncated: boolean }` |

#### Jobs

| Type | Direction | Data | Replies |
| --- | --- | --- | --- |
| `job.run` | S → R | `{ scheduleId: string; force?: boolean }` | `job.status`*, `error` |
| `job.pause` | S → R | `{ scheduleId: string; paused: boolean }` | `job.status`, `error` |
| `job.status` | R → S | `{ scheduleId, state: 'running' \| 'waiting_approval' \| 'waiting_browser' \| 'done' \| 'failed', detail?: string }` | — |

#### Schedules (D1, D11)

| Type | Direction | Data |
| --- | --- | --- |
| `schedule.update` | S → R | `{ schedule: Schedule }` — user edit from UI/CLI; runtime is the SQLite writer |
| `schedule.sync` | R → S | `ScheduleSync` — sent after every schedule change and at `sleep.ready`; R4 adds `templates` (built-in schedule templates) |
| `schedule.dispatch_due` | S → R | `{}` — run every due schedule (R4: each one a headless turn). Reply `schedule.dispatched { count, due, trigger? }` at once; nothing due = no run, no model call |
| `schedule.runs` | S → R | `{ scheduleId?, limit? }` → `schedule.runs { projectId, scheduleId, runs: ScheduleRun[] }`, newest first (R4 run history) |
| `schedule.run` | R → S | `ScheduleRun` — a run started or ended (R4) |
| `turn.finished` | R → app | `{ sessionId, agentId, agentName, projectId, kind: 'chat' \| 'schedule' \| 'resume', status, notify, preview, scheduleId?, scheduleTitle?, runId?, runStatus? }` — the supervisor posts "Agent replied" when `notify` and the owner is not looking at that chat (R4) |
| `turns.activity` | R → app | `{ active, turns: [{ sessionId, agentId, agentName, kind, startedAt }] }` — unsequenced; sent at handshake and whenever a turn starts or ends; the supervisor keeps the phone awake while `active > 0` (R4) |

```ts
interface Schedule { id: string; projectId: string; agentId: string;
  cronExpr?: string; runAt?: number; nextRun: number; enabled: boolean;
  wakePolicy: 'wake_and_ask' | 'scoped_preauth' | 'auto_reject'; preauthJson?: string;
  // R4: the task. A schedule without a prompt is recorded as `skipped` and never reaches a model.
  title?: string; prompt?: string; notify?: boolean; approvalWindowMs?: number; template?: string;
  sessionId?: string /* read-only: the chat the runs are written to */ }
interface ScheduleRun { id: string; scheduleId: string; sessionId: string | null; agentId: string;
  trigger: 'alarm' | 'manual'; status: 'running' | 'completed' | 'silent' | 'failed' | 'stopped' | 'paused' | 'skipped';
  summary: string | null; errorCode: string | null; approvalsAsked: number; approvalsDenied: number;
  notified: boolean; startedAt: number; finishedAt: number | null }
interface ScheduleSync {
  schedules: { id: string; projectId: string; agentId: string;
               nextRun: number; enabled: boolean }[];
  nextWake: number | null;         // min(next_run) or null
}
```

The supervisor mirrors this into Room and re-registers the exact alarm.

#### Browser tunnel (PRD §4.6)

| Type | Direction | Data |
| --- | --- | --- |
| `browser.action` | R → S | `BrowserAction` |
| `browser.result` | S → R | `BrowserResult` |

```ts
interface BrowserAction {
  actionId: string;
  action: 'navigate' | 'extract' | 'click' | 'fill';
  url?: string; selector?: string; value?: string;
  needsApproval: boolean;          // submit/post/purchase → must go through approval.request first
  visible: boolean;                // show the WebView vs hidden
}
interface BrowserResult { actionId: string; ok: boolean;
  resultText?: string; resultJson?: unknown; error?: string }
```

#### Routing

Routing is internal to the runtime; frames report the selected route and dispatch outcome without sending credentials or local executable paths over the bridge.

```ts
type RouteTarget =
  | { kind: 'api_provider'; providerId: string; model: string }
  | { kind: 'cli_agent'; adapterId: string; version: string; config: Record<string, string | number | boolean> };

// API fallback combos contain only api_provider targets. CLI is selected
// explicitly and dispatched by a host adapter; there is no cross-kind fallback.

interface RouteStatus {
  routeKind: 'api_provider' | 'cli_agent';
  routeId: string;
  state: 'selected' | 'streaming' | 'done' | 'failed' | 'unsupported';
  errorCode?: 'CLI_ROUTE_UNSUPPORTED' | 'ROUTE_NOT_ALLOWED' | 'ROUTE_TIMEOUT' | 'ROUTE_OUTPUT_LIMIT';
}
```

- Provider credentials are obtained by secret reference from the supervisor; they appear only in the dedicated ephemeral `secret.provide` frame to the selected API adapter, never in ordinary bridge frames, agent config JSON, replay buffers, logs, process arguments, or disk.
- CLI `adapterId`/`version` resolves only through the host-managed `cli_adapters` registry; config cannot supply executable paths, shell snippets, unrestricted arguments, environment inheritance, or capabilities.
- Phase 1 implements dispatch for both `api_provider` and `cli_agent`. A `cli_agent` request requires a host adapter that enforces the required capabilities; if enforcement cannot be verified, dispatch returns non-retryable `CLI_ROUTE_UNSUPPORTED`. The router does not silently change route kinds.
- CLI adapters are a first-class route type, but Android MVP execution is API-first. A later host may advertise `workspace_only_fs`, `exec_allowlist`, `env_allowlist`, `network_policy`, `timeout`, `output_cap`, `process_tree_cancel`, and `approval_bridge`. Bootstrap policy defines allowed executables/arguments and scopes; dispatch requires every capability needed by that policy. Capabilities are evidence-backed host facts, not booleans set by user config. Rootless PRoot in the app UID is not filesystem isolation.

#### Secrets

| Type | Direction | Data | Replies |
| --- | --- | --- | --- |
| `secret.provide` | S → R | `{ requestId, providerId, credential }` — ephemeral selected-route credential only | `secret.ready` |
| `secret.ready` | R → S | `{ requestId, accepted: boolean }` — no credential echoed | — |

The bridge validates `providerId` against the selected API route, holds the credential only in adapter memory for the active session, and excludes these frames from replay, persistence, logs, and diagnostic dumps. A CLI host receives only secrets explicitly named in its bootstrap environment allowlist through the secret port; never via inherited environment or arbitrary route config.

#### System

| Type | Direction | Data |
| --- | --- | --- |
| `hello` | S → R | `{ token: string }` |
| `ready` | R → S | `{ runtimeVersion: string; schemaVersion: number; protocolVersion: number }` |
| `bye` | S → R | `{}` — flush and exit |
| `sleep.ready` | R → S | `{ nextWake: number \| null; handoffWritten: boolean }` |
| `ping` / `pong` | both | `{ t: number }` |
| `resume` | S → R | `{ lastSeenSeq: number }` |
| `error` | either | `ErrorFrame` |

### 1.5 Error model

```ts
interface ErrorFrame {
  refId?: string;        // id of the frame that caused it
  code: number;
  error: string;         // short stable name
  detail?: string;
  retryable: boolean;
}
```

| Code | Name | Retryable | Meaning |
| --- | --- | --- | --- |
| 1001 | `BAD_FRAME` | no | Not valid JSON / missing envelope fields |
| 1002 | `UNKNOWN_TYPE` | no | Message type not in the catalog |
| 1003 | `BAD_TOKEN` | no | `hello` token mismatch — supervisor tears the socket down |
| 1004 | `SCHEMA_VIOLATION` | no | Frame failed JSON Schema validation (F34) |
| 1005 | `SEQ_GAP` | yes | Missed frames detected — peer should `resume` |
| 2001 | `AGENT_NOT_FOUND` | no | `agentId` unknown or disabled |
| 2002 | `SESSION_NOT_FOUND` | no | `sessionId` unknown |
| 2003 | `QUEUE_FULL` | yes | Task queue at parallelism limit |
| 2004 | `NOT_READY` | yes | Runtime still booting |
| 3001 | `ALL_PROVIDERS_FAILED` | yes | Every provider in the combo failed |
| 3002 | `QUOTA_EXCEEDED` | yes | Provider reports quota; combo will fall back |
| 3003 | `BUDGET_REFUSED` | no | Pre-flight budget check refused the dispatch (F27); detail carries a model-readable reason |
| 3004 | `CLI_ROUTE_UNSUPPORTED` | no | No host adapter is available with the required CLI safety capabilities (F36) |
| 4001 | `APPROVAL_NOT_FOUND` | no | `approvalId` unknown |
| 4002 | `APPROVAL_DECIDED` | no | Already approved/rejected/edited |
| 4003 | `APPROVAL_EXPIRED` | no | Past `expiresAt` |
| 4004 | `APPROVAL_EDIT_REJECTED` | no | Edited payload failed the agent's allowlist re-check (mandatory; app-flow §3) |
| 5001 | `NEEDS_BROWSER` | no | Job queued as "needs browser"; user notified |
| 5002 | `BROWSER_FAILED` | yes | WebView action failed |
| 6001 | `STORAGE_BUDGET` | no | Data budget exceeded — cleanup required |
| 6002 | `DB_ERROR` | no | SQLite error; runtime logs and notifies |
| 9001 | `INTERNAL` | no | Unexpected runtime error |

## 2. Admin API (HTTP, `pa` CLI front door)

- Owned by the **supervisor**, the only listener. Disabled by default; enabled per session via `pa tunnel up` over one of the PRD §17 paths (adb forward, Wi-Fi pairing, Tailscale, quick tunnel).
- Auth: `Authorization: Bearer <scoped-token>`. Scopes: `read`, `chat`, `admin:config`. Tokens are revocable and time-limited (default 1 h session).
- While the runtime is ASLEEP: `read` endpoints answer from the supervisor's config cache; `chat`/write endpoints first wake the runtime (`POST /api/v1/wake`), then proceed.
- Base path: `/api/v1`. Requests and responses are JSON.

| Method & path | Scope | Purpose |
| --- | --- | --- |
| `GET /api/v1/status` | read | Supervisor state, runtime state, next wake time, versions |
| `POST /api/v1/wake` | chat | Wake the runtime; 202 accepted, 409 if already ACTIVE |
| `GET /api/v1/agents` · `POST /api/v1/agents` · `PUT /api/v1/agents/{id}` · `DELETE /api/v1/agents/{id}` | admin:config / read for GET | Agent CRUD; every change appends a `config_history` revision (F31) |
| `POST /api/v1/agents/{id}/run` | chat | `{ input }` → enqueue a task; returns `{ taskId }` |
| `GET /api/v1/approvals` · `POST /api/v1/approvals/{id}/decide` | chat | List pending; decide `{ decision, editedPayload?, note? }` |
| `GET /api/v1/jobs` · `POST /api/v1/jobs` · `PUT /api/v1/jobs/{id}` · `POST /api/v1/jobs/{id}/run` · `POST /api/v1/jobs/{id}/pause` | chat / read (GET) | Schedule CRUD and control (C5 fix): `pa job add` → POST, `pa job add --update` → PUT, `pa wake next <agent> --in <min>` → POST with a one-time `runAt`; writes travel `schedule.update` → `schedule.sync` (D11) |
| `PUT /api/v1/skills` · `PUT /api/v1/mcp` · `PUT /api/v1/secrets` | admin:config | Import/configure; secrets are write-only (never readable back) |
| `POST /api/v1/apply` | admin:config | Declarative `pocketagents.yaml` apply; returns per-entity results |
| `POST /api/v1/diff` | admin:config | Preview of what `apply` would change |
| `GET /api/v1/memory/search?q=` | read | FTS5 search over notes (project filter optional) |
| `GET /api/v1/usage` | read | Usage rollups per provider/model/purpose/day |
| `GET /api/v1/logs` | read | Recent audit + error log entries |

Deferred to Phase 3 with F14: `GET /api/v1/export` (encrypted DB export) — `pa export` exists in the command table (PRD §17) but returns `404` until Phase 3; the CLI should say "not yet available" rather than fail opaquely.

HTTP status mapping: `401` invalid/expired token · `403` scope denied · `404` unknown entity · `409` runtime busy or already decided · `402` budget refused (`3003`) · `502` all providers failed (`3001`). Every error body is `{ code, error, detail?, retryable }` using the §1.5 table, so CLI and UI share one error model.

## 3. JSON Schema validation (F34)

- `shared/protocol/*.schema.json` — one schema per message type; the TypeScript interfaces above are the spec, schemas are generated from them.
- Runtime (Node): validate with `ajv` (bundled). Supervisor (Kotlin): validate with a JVM JSON-Schema library — pick in Phase 1 (candidate: networknt/json-schema-validator).
- Validation failure → drop frame + `error 1004`. Never close the socket for a validation failure.

## 4. Decisions made here

- **D9 — Approval expiry:** default 30 minutes, set per request; `expired` is treated as a rejection and audited.
- **D10 — Replay buffer:** 200-frame ring buffer per direction; chat content re-sync uses `chat.resync`, not the buffer.
- **D11 — Schedule writes:** user edits travel as `schedule.update` (supervisor → runtime) and are confirmed back by `schedule.sync` (runtime → supervisor) — preserves the single-writer rule while keeping the supervisor's Room mirror current.
- **D14 — Config reconciliation:** `pa apply` diffs per-entity against live config, never silently deletes UI-created entities; UI and CLI share one `config_history` stream (app-flow §8).
- **D15 — Approval park/resume:** `waiting_approval` is durably checkpointed, mirrored to Room, and lets the runtime sleep; user decision/expiry wakes the runtime and resumes as approve/edit/reject. Parked time does not consume the active-run wall-clock budget. `waiting_browser` remains Phase 3 behavior.
- **D16 — UI config writes are bridge frames:** `config.set/delete/sync`, `note.write/sync`, `pause_all` (§1.4 Config writes) — the supervisor stays the UI's only counterpart; the runtime stays the only SQLite writer.
- **D17 — Approval mirror:** supervisor persists pending approvals in Room (`approval_mirror`, schema.md §5) so they survive reboot while the runtime is asleep.
- **D18 — §18 interaction fields:** `editOfMessageId` / `branchFromMessageId` on `chat.send`; archive/rename via `config.set` on `session`.
- **D20 — Typed routing:** `api_provider` and `cli_agent` are distinct first-class route kinds. Phase 1 supports selecting, persisting, reporting, and dispatching both via a policy-enforcing host adapter (S11). If the adapter cannot enforce the bootstrap safety boundary, `cli_agent` dispatch returns stable, non-retryable code 3004. No cross-kind fallback.

Open items: provider adapter list (Q1); JVM JSON-Schema library choice; `chat.history` pagination for very long sessions. CLI-agent execution requires the host adapter selected by S11 to enforce the F36 capability boundary; if not enforceable, dispatch fails closed.
