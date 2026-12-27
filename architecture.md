# PocketAgents — System Architecture

Version 0.2 (Phase 1) · Derived from *PocketAgents On-Phone Agent Server — System Design & PRD.md* v1.3 (2026-10-29) · Status: development baseline

This document is the technical foundation for the repository. The PRD remains the source of truth for product decisions; where this document makes a technical choice the PRD leaves open, it is marked **DECISION** and listed in §10.

## 1. System overview

PocketAgents is a single-user, fully local multi-agent system on one Android phone, packaged as one APK with two Android processes:

- **`:main`** — always alive (≤ 25 MB RSS): Jetpack Compose UI, supervisor foreground service, scheduler, lifecycle state machine, secret store, WebView browser tunnel.
- **`:agent`** — on demand (≤ 150 MB RSS): Node 24 runtime (maintained **Node.js for Mobile Apps** fork, gmaclennan/nodejs-mobile), agent harness, LLM router, SQLite memory, tool registry. The process is killed entirely when work finishes.

Communication: WebSocket over `127.0.0.1` only — random port, per-launch token. The runtime binds the socket; the supervisor connects as the client. The only traffic leaving the device is outbound HTTPS to LLM providers, allowlisted websites, search, and MCP servers.

## 2. High-level architecture

```mermaid
flowchart LR
  subgraph PHONE["Android phone — one APK"]
    subgraph MAIN["Process :main — always alive (≤ 25 MB)"]
      UI["Compose UI: chat · approvals · jobs · agents · memory · usage · health"]
      SUP["Supervisor foreground service"]
      LSM["Lifecycle state machine"]
      SCHED["Scheduler — AlarmManager exact alarms"]
      KEYS["Secrets — Android Keystore + EncryptedFile"]
      WV["Hidden WebView — browser tunnel"]
      ROOM[("Room — schedule mirror, approval inbox, lifecycle flags")]
      UI --- SUP
      SUP --- LSM
      SUP --- SCHED
      SUP --- KEYS
      SUP --- WV
      SUP --- ROOM
    end
    subgraph AGENT["Process :agent — on demand (≤ 150 MB)"]
      NODE["Node 24 — single-file esbuild bundle"]
      HARNESS["Agent harness — event loop, task queue (2), handoffs, approvals"]
      ROUTER["Typed router — API-provider combos + CLI-agent adapter routes"]
      DB[("SQLite WAL + FTS5 + sqlite-vec — sessions, tasks, runs, approvals, schedules, notes, router_state, usage")]
      TOOLS["Tool registry — built-ins + skills + MCP + gateway meta-tools"]
      NODE --- HARNESS
      HARNESS --- ROUTER
      HARNESS --- TOOLS
      HARNESS --- DB
    end
    MAIN <-->|"WebSocket 127.0.0.1 · random port · per-launch token"| NODE
  end
  ROUTER -->|"API route · outbound HTTPS"| LLM["LLM API providers"]
  ROUTER -.->|"CLI route · validated host adapter only"| CLI["External CLI agent"]
  TOOLS -->|"outbound HTTPS · allowlist"| WEB["Websites, search, MCP servers"]
  WV -->|"outbound HTTPS · owner cookies"| WEB
```

## 3. Lifecycle state machine

Owned entirely by the supervisor. The runtime never decides when it dies; it only proposes the next wake time.

```mermaid
stateDiagram-v2
  [*] --> ASLEEP
  ASLEEP --> WAKING: app opened · alarm fired · Run now
  WAKING --> ACTIVE: runtime ready (≤ 3 s target)
  ACTIVE --> IDLE: queue empty · no open chat
  IDLE --> ACTIVE: new message · job starts
  IDLE --> SLEEPING: grace timer (2 min · 10 min if chat open)
  SLEEPING --> ASLEEP: runtime bye · process exits
  ACTIVE --> WAITING_APPROVAL: approval requested · park affected task(s), checkpoint state; stop :agent only if no other active/runnable tasks or executing tools remain (parallelism-aware)
  WAITING_APPROVAL --> WAKING: decision or expiry event persisted by supervisor
  WAITING_APPROVAL --> ASLEEP: approval remains pending · supervisor retains mirror and expiry alarm
  note right of ACTIVE: watchdog: 10 min without progress or RAM cap → force stop · mark run failed · notify owner
  note right of WAITING_APPROVAL: parked time does not consume active run budget; :agent is not resident
```

- **ASLEEP** (~20 MB): only the supervisor lives; exact alarms registered.
- **WAKING**: `:agent` service starting — Node booting, DB opening. Messages are queued in the supervisor inbox until `ready`.
- **ACTIVE** (~100–150 MB): agents working.
- **IDLE**: grace period for follow-ups; default 2 minutes, 10 minutes while a chat is open.
- **SLEEPING**: runtime flushes DB, writes handoffs, sends `sleep.ready(nextWake)`, receives `bye`, process exits.
- **WAITING_APPROVAL**: durable task/run/approval checkpoint exists; supervisor Room stores the actionable summary and expiry; `:agent` exits. Decision and expiry events are persisted in the supervisor inbox and replayed after wake. Time parked does not count against the active-run wall-clock budget.

## 4. Component responsibilities

### 4.1 Supervisor (Kotlin, process `:main`)

| Concern | Responsibility |
| --- | --- |
| Foreground service | Persistent low-priority notification; restarts after `BOOT_COMPLETED`, app update, and timezone change |
| Lifecycle state machine | Single source of truth for ASLEEP/WAKING/ACTIVE/IDLE/SLEEPING; drives start/stop of the `:agent` service |
| Scheduler | Exact alarms (`setExactAndAllowWhileIdle`) from the Room schedule mirror (D1); WorkManager safety net |
| Approval inbox | Pending approvals as notifications with Approve / Edit / Reject actions; queues chat messages while WAKING |
| Secrets | Android Keystore + EncryptedFile; keys handed to the runtime per session over the bridge; never written to runtime disk |
| Browser tunnel | Executes `browser.action` in WebView with owner cookies; side effects require approval; screen-off jobs wait for browser access |
| Watchdog | Stops runtime after 10 minutes without progress or RAM-cap breach; parked `waiting_approval` jobs release runtime memory and are resumed on a durable decision/expiry event (D15) |

### 4.2 Agent runtime (Node 24 + TypeScript, process `:agent`)

Single-file esbuild bundle; no runtime `node_modules` scan. Modules:

| Module | Responsibility |
| --- | --- |
| `bridge` | Loopback WebSocket server; per-launch token check; JSON Schema validation of every frame (F34); sequence-number resend after reconnect |
| `harness` | Event-driven loop; agent definitions; task queue (parallelism 2); approval gates; checkpoint/resume; boot-pack injection and handoff persistence |
| `router` | Typed `api_provider` and `cli_agent` routes. Both execute in Phase 1 through an allowlisted host adapter with enforced safety policy (allowlists, workspace/env/network, time/output limits, process-tree cancellation, approvals). If policy cannot be enforced, dispatch fails closed with `CLI_ROUTE_UNSUPPORTED`. No implicit cross-kind fallback. |
| `tools` | Registry with per-agent allowlists; built-ins per PRD §4.5; later skills/MCP/gateway layers; capped and spilled tool results (F26) |
| `db` | SQLite WAL; forward-only migrations; global + per-project databases; FTS5 and optional sqlite-vec; retention and compaction |
| `memory` | Notes with supersede semantics (F33); boot-pack assembly and handoff summaries |
| `adapters` | Host ports (`android` or `node`); platform-specific code lives here |


### 4.3 Browser tunnel (WebView)

The agent emits `browser.action` over the bridge; the supervisor performs it in a hidden/visible WebView using the owner's logged-in cookies and returns text/JSON via `browser.result`. The tunnel never exposes cookies to the agent — only action results. Side-effecting actions (submit, post, purchase) always pass an approval gate first. Headless Chromium is out of scope.

### 4.4 Chat client (Jetpack Compose)

Screens: Chat, Approvals inbox, Jobs, Agents, Memory, Usage, Health. Rich message blocks, Telegram-style interaction, Claude-style look — rendering rules per PRD §18. One Composable per screen; UI talks to the supervisor layer only, never to the runtime socket directly.

## 5. State management strategy

Three tiers, each with exactly one owner:

**Tier 1 — Durable truth (SQLite, runtime-owned).** `projects`, `agents`, `sessions`, `messages`, `tasks`, `runs`, `approvals`, `schedules`, `notes` (+FTS5/vector), `router_state`, `usage`, `config_history`, `handoffs`. WAL mode; single writer (the runtime). Survives process death and app updates. The runtime repairs interrupted runs at next wake; the supervisor can notify immediately but never writes runtime SQLite (D12).

**Tier 2 — Supervisor state (Room + memory, supervisor-owned).** Lifecycle state, schedule mirror, durable inbox (chat/job/config/approval decisions/expiry events), `approval_mirror`, `nextWake`. Mirrors are authoritative for alarm/notification delivery only; runtime SQLite remains the source of truth for agent data. The supervisor never opens runtime SQLite. `schedule.sync` and `sleep.ready` update the schedule mirror; approval decisions/expiry are durably queued and replayed after wake.

**Tier 3 — Ephemeral (runtime process memory).** Task queue, agent-loop position, per-run context. Checkpointed to SQLite at run boundaries; a crash restarts from the last persisted state, never mid-tool silently.

Cross-process consistency rules:

- One writer per store: runtime → SQLite, supervisor → Room. The supervisor never opens the runtime's SQLite.
- Reconnect resend: each side tracks the last-seen sequence number; `resume` replays what the peer missed (PRD §6).
- Approvals are first-class rows. A side-effecting tool call references a decided `approval_id` or a matching pre-authorization policy entry — never neither (F25, F6).
- Every bridge frame is validated against JSON Schema in both directions (F34).

## 6. Component interactions — the wake/chat/sleep journey

```mermaid
sequenceDiagram
  participant U as Owner (Compose UI)
  participant S as Supervisor (:main)
  participant R as Runtime (:agent, Node 24)
  participant D as SQLite (WAL)
  participant L as LLM providers

  Note over S: ASLEEP — only supervisor alive
  U->>S: open app / send message
  S->>S: state → WAKING · queue message in inbox
  S->>R: start :agent service (port, token, keys, host=android)
  R->>D: open DBs · run migrations
  R-->>S: ready (seq, schema + protocol versions)
  S->>S: state → ACTIVE · flush queued messages
  S->>R: chat.send (agent, session, content)
  R->>L: chat/completions (stream, combo #1)
  L-->>R: tokens
  R-->>S: chat.delta × N
  R-->>S: chat.done (usage: tokens, purpose=chat, cost frozen)
  R->>D: commit messages · usage ledger
  Note over S,R: queue empty → IDLE (2 min · 10 min if chat open)
  R->>D: flush · write handoff + boot pack · checkpoint runs
  R-->>S: sleep.ready (nextWake from schedules + agent wake requests)
  S->>S: register exact alarm · state → SLEEPING
  S->>R: bye · stop service
  R->>R: process exits · state → ASLEEP
```

Other journeys (approval decision flow, scheduled headless job with per-job approval policy, browser tunnel round-trip, crash recovery) are detailed in `app-flow.md` (Phase 3).

## 7. Data and storage

- Two database scopes: one **global** DB (router state, usage, config history) and one DB **per project** (sessions, messages, tasks, runs, approvals, notes) — all WAL mode.
- Every project-scoped row carries `project_id`; global configuration and usage rows are scoped by their own keys. An agent reads only its own project plus an explicit global namespace (PRD §4.4).
- Retrieval: FTS5 keyword search always; sqlite-vec vectors when an embeddings provider is configured.
- Retention: raw tool outputs truncated/compacted after N days; old conversations summarized into notes; 2 GB default budget triggers cleanup and warns before exceeding.
- PRD v1.3 additions relevant to the model: typed API/CLI routing (F36), `usage.purpose` (F27), `config_history` (F31), `notes.superseded_by` (F33), handoff storage (F29), skill version history (F32).
- Full DDL lives in `schema.md` (Phase 2). Supervisor-side Room schema is defined there too.

## 8. Security model

- **Transport:** loopback-only sockets, random port, per-launch token, reject non-app origins (PRD §6). No inbound exposure anywhere.
- **Secrets:** provider keys in Android Keystore-backed storage; handed to the runtime per session; never logged, never on runtime disk.
- **Authorizations:** tool allowlists per agent; file tools restricted to the project workspace; every side-effecting action requires a decided approval or explicit pre-authorization.
- **Headless safety (F25):** a scheduled job never silently auto-approves — per-job policy is wake-and-ask (default), scoped pre-authorization for that job only, or auto-reject-and-report.
- **Prompt-injection defense:** all fetched web content, skill text, MCP output and tool results are labeled as data when passed to the model; they can never change instructions or approval settings.
- **Budgets:** per-job and per-day token caps, per-run wall-clock cap (default 5 min), pre-flight refusal of dispatch with a model-readable reason (F27).
- **Audit:** every automated action writes an audit row and is visible in the UI.
- **Backup:** local encrypted export of the databases to a user-chosen location.

## 9. Resource budgets and failure handling

| Item | Budget |
| --- | --- |
| Supervisor RSS | ≤ 25 MB |
| Runtime RSS active | ≤ 150 MB |
| Cold start (ASLEEP → ready) | ≤ 3 s target |
| Battery (idle supervisor) | < 3% per day |
| APK / data | < 80 MB app · 2 GB data default |
| Parallel agents | 2 default |

Failure modes:

- **Runtime crash:** watchdog marks the run failed, notifies the owner, re-arms the next alarm. Next wake starts clean from persisted state.
- **Supervisor killed:** system restarts the foreground service; WorkManager is the safety net; alarms re-register on `BOOT_COMPLETED`.
- **Alarm missed (Doze/OEM):** exact alarms + battery-optimization exemption; measured by spike #4 (95% within 2 minutes) and spike #9 (phantom-process killer, 16 KB pages).
- **DB corruption:** WAL + transactional writes; encrypted export/backup is the recovery path.

## 10. Decisions made in this document

These resolve points the PRD leaves open. Veto any of them before Phase 2.

- **D1 — Schedule authority:** the SQLite `schedules` table is the source of truth (runtime writes it via `schedule_job` and user edits). The supervisor keeps a Room **mirror** for alarm registration, updated by a new bridge message `schedule.sync` (runtime → supervisor on every change) and recomputed at `sleep.ready(nextWake)`. Rationale: the mirror lets the supervisor re-register alarms after `BOOT_COMPLETED` without waking the runtime, and two authoritative copies would drift.
- **D2 — Repository layout:** monorepo as in §11; doc files at root, code split into `android/`, `runtime/`, `shared/`, `spikes/`.
- **D3 — Runtime module boundaries:** `bridge`, `harness`, `router`, `tools`, `db`, `memory`, `adapters` — modules import interfaces only; platform-specific code is confined to `adapters/` (PRD §15 portability rule).
- **D4 — Protocol contract source:** JSON Schemas in `shared/` are the single source of truth for bridge frames; Kotlin and TypeScript both generate/validate from them (F34).
- **D5 — SQLite driver (pending spike #2):** prefer `node:sqlite` (the fork's `full` flavor keeps it); switch to a native `better-sqlite3`-style build only if sqlite-vec requires it.
- **D6 — Supervisor Room tables:** `lifecycle_flags`, `schedule_mirror`, `inbox_queue`, `next_wake` — schema detailed in Phase 2. Extended by **D17** with `approval_mirror` (pending approvals survive reboot while the runtime is asleep; `schema.md` §5).

Decisions **D14–D20** (yaml/UI reconciliation, approval park/resume, UI config frames, approval mirror, §18 interaction fields, typed routing) are recorded in `api-docs.md` §4 and `memory.md`.

## 11. Repository layout

```text
pocket-agents/
├── architecture.md                                  # this file
├── schema.md · api-docs.md · app-flow.md            # Phases 2–3
├── features.md · tracker.md · memory.md             # Phases 4–5
├── .clinerules                                      # coding constraints (Phase 1)
├── design/                                          # UI prototype + design references
├── PocketAgents On-Phone Agent Server — System Design & PRD.md   # product source of truth
├── android/                                         # Kotlin app, process :main
│   └── app/src/main/java/…/{ui, supervisor, bridge, webview}/
├── runtime/                                         # TypeScript bundle, process :agent
│   └── src/{bridge, harness, router, tools, db, memory, adapters}/
├── shared/                                          # protocol JSON Schemas + message types
└── spikes/                                          # Phase 0 scripts 01…09 (PRD §11)
```

## 12. Remaining implementation decisions

- Provider adapter list beyond Gemini (Q1): select and verify three or more additional API-provider routes before the four-provider acceptance test.
- JVM JSON-Schema validation library and pagination for long `chat.history` sessions remain Phase 1 implementation choices (see `api-docs.md`).
- CLI routes are part of the routing contract and execute in Phase 1 via the ToolHost adapter selected by S11, which must enforce the F36 capability boundary. If enforcement cannot be guaranteed, dispatch fails closed with `CLI_ROUTE_UNSUPPORTED`.
