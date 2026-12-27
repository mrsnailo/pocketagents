# PocketAgents: On-Phone Agent Server — System Design & PRD

&#32;Version 1.3 · October 29, 2026 · Author: Shahid · Status: Phase 0 baseline locked; hardware validation pending

## 1. Summary

PocketAgents is a single-user, fully local multi-agent workflow system that runs on one Android phone. A native Kotlin app contains the chat client, a tiny always-on supervisor, and an embedded Node.js agent runtime. The runtime is **not** always on: it starts when you open the app or when a scheduled job is due, and it is stopped (the process is killed) when work finishes. The only network traffic is outbound calls to LLM providers and websites.

### Decisions locked

| Area | Decision |
| --- | --- |
| Users | Only the owner, on this one phone |
| Client and server location | Same phone; communication over `127.0.0.1` only |
| Wake and sleep | Tiny always-on native supervisor (Kotlin foreground service) |
| Runtime packaging | Native Kotlin app embedding Node via the maintained **Node.js for Mobile Apps** fork (gmaclennan/nodejs-mobile, Node 24), not the unmaintained upstream; start with a pinned prebuilt release and verify its checksum |
| Android support floor | Android 12 / API 31+, arm64-v8a, at least 4 GB physical RAM; reference phone is the owner's Redmi Note 10S. Record installed Android/ROM/build/RAM at first device test; device-specific claims require that run |
| Client UI | Native Kotlin + Jetpack Compose |
| Routing | Minimal custom router; API-provider and CLI-agent routes are both executable in the Phase 1 phone MVP, with explicit route kinds, per-route safety policies, and no implicit cross-kind fallback |
| Initial live API provider | Google Gemini API through its documented OpenAI-compatible endpoint; a separate AI Studio API key is required. Antigravity account access and OpenCode app free models are not treated as reusable API credentials |
| Memory | SQLite (FTS5 + sqlite-vec); no Mem0 |
| Cloud | None required. Portable to cloud by design (section 15); optional remote admin tunnel (section 17) |

## 2. Goals and non-goals

### Goals

- Agents run scheduled and on-demand work without a cloud server.
- Idle cost near zero: the agent runtime uses 0 MB while asleep; the supervisor stays under about 25 MB.
- Chat-first mobile UX with approvals, similar in feel to Grok Bot or Claude Duet.
- Free-token friendly: automatic fallback across free-tier LLM API providers, subject to their terms and quotas.
- Every action that has side effects (send, post, deploy, spend) requires approval unless explicitly pre-authorized.&#32;

### Non-goals (v1)

- Multi-user access, remote chat clients, or sharing the phone with other people. A remote admin CLI is in scope (section 17).
- Running Docker, headless Chromium, or heavy local models on the phone.
- Running untrusted CLI processes with no enforced allowlist/sandbox/approval boundary. CLI-agent routes execute only under a host policy (allowlists, workspace/network/env, timeouts/output caps, process-tree cancellation, approval) enforced by the adapter.
- Full OmniRoute parity (200+ providers, compression engines, dashboard).
- Autonomous coding of large projects on the phone (see section 12, optional ToolHost).

## 3. Architecture

One APK, two Android processes.

```
+----------------------------- PocketAgents APK ------------------------------+
|                                                                            |
|  Process :main (always alive, ~20-25 MB)       Process :agent (on demand)  |
|  +-------------------------------------+      +--------------------------+ |
|  | Compose UI (chat, approvals, jobs)  |<---->| nodejs-mobile (Node)     | |
|  | Supervisor foreground service       | WS   |  - Agent harness         | |
|  |  - Scheduler (AlarmManager)         |127.0 |  - LLM router (minimal)  | |
|  |  - Lifecycle state machine          |.0.1  |  - Tool registry/plugins | |
|  |  - Notification + approval inbox    |      |  - SQLite (memory, logs) | |
|  |  - Secure key store (Keystore)      |      |  - Browser tunnel client | |
|  |  - WebView host (browser tunnel)    |      +--------------------------+ |
|  +-------------------------------------+                  |                |
+-----------------------------------------------------------|----------------+
                                                            v
                                   Outbound HTTPS only: LLM providers, websites
```

### Why two processes

nodejs-mobile can start its Node instance only once per process (verify in Phase 0). Putting Node in a separate `:agent` process means **sleep = stop the service and let the process die**. That frees all of its memory, isolates runtime crashes from the UI, and makes a clean restart trivial.

## 4. Components

### 4.1 Supervisor (Kotlin, process :main)

Responsibilities:

1. Run as a foreground service with a persistent low-priority notification (required for reliable 24-hour life).
2. Register exact alarms with `AlarmManager.setExactAndAllowWhileIdle` from the Room schedule mirror. The runtime-owned SQLite `schedules` table is the source of truth; `schedule.sync` and `sleep.ready` update the supervisor mirror (D1). Re-register after boot (`BOOT_COMPLETED`), app update, and timezone change.
3. Own the **lifecycle state machine** (section 5): start and stop the `:agent` service.
4. Hold a partial wake lock only while a job is running, never while asleep.
5. Post local notifications for approvals, job results and errors. No FCM or other push is needed because everything is on the same device.
6. Store API keys in Android Keystore-backed encrypted storage and hand them to the runtime per session over the bridge. Keys are never written to the runtime's disk.
7. Host the hidden WebView for the browser tunnel.

On a rooted custom ROM, the owner should also: exempt the app from battery optimization, disable the phantom-process killer, and allow auto-start. The setup wizard walks through this.

### 4.2 Agent runtime (Node/TypeScript, process :agent)

- **Language/runtime:** TypeScript compiled to a single bundled JS file (esbuild), so no `node_modules` scan at startup. The Node version is Node 24 (via the maintained fork; see section 20.2); code must target that version.
- **HTTP/WS server:** a minimal WebSocket server bound to `127.0.0.1` (the `ws` package or Node's built-in where available). A random port and a per-session token are passed from the supervisor at launch.
- **Agent harness:** a small custom event-driven loop, not Mastra. Mastra and similar frameworks add startup time and RAM that matter on a phone. The harness provides: agent definitions (JSON), a tool-calling loop, a task queue with limited parallelism (default 2 concurrent agents), hand-offs through a shared state table, and approval gates.
- **Plugins:** standalone TypeScript modules with a JSON-schema tool definition, bundled at build time in v1. Dynamic loading from a folder can come later because it needs care for security.

### 4.3 Routing (API providers and CLI agents)

Keep the routing core small (target around 500 lines, no dashboard, no Redis), but distinguish model APIs from agent CLIs. A CLI agent is an external process that may use tools or modify files; it is not interchangeable with an OpenAI-compatible model endpoint.

| Route kind | Phase 1 behaviour |
| --- | --- |
| `api_provider` | Execute OpenAI-compatible chat/completions routes (streaming); first live adapter is Gemini API; fallback is ordered by agent combo on 429, 5xx, timeout or quota error |
| `cli_agent` | First-class route target in agent config and the routing contract. Phase 1 dispatches CLI-agent routes through a host adapter that enforces allowlisted executables/arguments, workspace-only FS, explicit env allowlist, network policy, time/output limits, process-tree cancellation, and approval boundary for side effects. No implicit cross-kind fallback; adapter reports enforced capabilities. |

API provider rows hold base URL, model metadata, limits and a Keystore secret reference. The first live route is Google's Gemini API using its documented OpenAI-compatible endpoint and a separate AI Studio API key; choose a supported free-tier model at implementation time and display the data-use terms. Antigravity account subscriptions and OpenCode app free models are not assumed to provide general-purpose API credentials. The router remains provider-agnostic so verified providers can be added without changing the harness.

A CLI-agent route identifies an installed executable by an allowlisted adapter ID (not an arbitrary command string), a pinned version, route-specific model/config, and requested capabilities. Phase 1 dispatches CLI-agent routes through the host adapter with enforced policy: workspace-only filesystem access; executable and argument allowlists; explicit environment-variable allowlist with secrets passed only through the secret port; network policy; active-run timeout; output caps with spill; cancellation of the complete process tree; and an approval boundary for side effects. The host reports which controls it actually enforces. If it cannot enforce the required policy, the route is unavailable and dispatch fails closed with `CLI_ROUTE_UNSUPPORTED`. Rootless PRoot in the app's UID is not, by itself, a security boundary. No adapter may reuse Antigravity/OpenCode private OAuth/session files or bypass their documented authentication/terms.

Shared routing behaviour: ordered combos, per-provider/model cooldowns in SQLite (`router_state`), circuit breaker open after 3 consecutive failures and half-open after cooldown, and usage/audit attribution by route kind. Never use a provider's free tier in a way that bypasses its terms or limits. Not in v1: prompt compression, semantic cache, A2A/MCP gateway, TLS fingerprinting.

### 4.4 Memory and storage

One SQLite database per project plus one global database, in WAL mode.

- **Relational:** sessions, messages, tasks, runs, approvals, schedules, usage.
- **Notes (long-term memory):** agent-written notes with title, body, tags, source and timestamps. The user can view and edit them in the UI.
- **Retrieval:** FTS5 for keyword search plus `sqlite-vec` for embeddings. Embeddings are optional: if no embedding provider is configured, FTS5-only retrieval is used.
- **Namespaces:** every project-scoped row carries `project_id`; global configuration/usage rows are scoped by their own keys and are not assigned a fabricated project ID. An agent can read only its own project's memory plus an explicit global namespace.
- **Retention:** raw tool outputs are truncated and compacted after N days; old conversations are summarized into notes; a storage budget (default 2 GB) triggers cleanup and warns before exceeding it.
- **Why not Mem0:** it adds dependencies and RAM for functionality the notes table already covers.

### 4.5 Tools

Built-in v1 tools: `http_fetch` (with allowlist), `web_search` (via a configured provider), `sqlite_query` (own project only), `notes_read/notes_write`, `file_read/file_write` (workspace folder only), `notify_user`, `request_approval`, `schedule_job`, `browser_action`.

### 4.6 Browser tunnel (WebView)

1. The agent emits a `BROWSER_ACTION` message (navigate, extract, click, fill) through the bridge.
2. The supervisor opens a hidden or visible WebView using the owner's existing logged-in cookies.
3. A small injected script performs the action and returns text or JSON.
4. If the app is not in a state that allows a WebView (for example a scheduled job at night with the screen off), the job is **queued as "needs browser"** and the user is notified. Headless Chromium on the phone is explicitly out of scope.

Safety: browser actions that submit forms, post, or purchase always require approval. The tunnel never exposes cookies to the agent, only action results.

### 4.7 Chat client (Jetpack Compose)

Screens:

- **Chat:** agent picker, streaming messages, tool-call chips, attachments (text and images).
- **Approvals inbox:** pending actions with diff/preview, Approve / Edit / Reject; also actionable from the notification.
- **Jobs:** schedules, last run status, run now, pause.
- **Agents:** name, instructions, typed route target (plus API fallback combo when applicable), tools, memory namespace, approval mode.
- **Memory:** browse and edit notes per project.
- **Usage:** tokens per provider, free-quota estimate, storage use, battery impact.
- **Health:** supervisor state, next wake time, last crash log.

Approval modes per agent (borrowed from open-duet): **Ask first**, **Accept edits**, **Plan only**.

## 5. Lifecycle state machine

| State | Meaning | Memory | Leaves when |
| --- | --- | --- | --- |
| ASLEEP | Only the supervisor is alive; alarms registered | \~20 MB | App opened, alarm fires, user taps Run now |
| WAKING | `:agent` service starting, Node booting, DB opening | rising | Runtime sends `ready` (target under 3 s) |
| ACTIVE | Agents working | \~100 to 150 MB | Queue empty and no open chat |
| IDLE | Grace period waiting for follow-ups | \~100 MB | New work (back to ACTIVE) or timer (default 2 min, 10 min if chat is open) |
| SLEEPING | Runtime flushes DB, sends `bye`, service stops | falling | Process exits, then ASLEEP |

Before sleeping, the runtime persists its handoff and any parked `waiting_approval` task state, then asks the supervisor to compute the **next wake time** from schedules, agent wake requests (`schedule_job`), and pending approval expiries. When all remaining work is parked waiting for approval, the runtime exits and releases its memory; the supervisor retains the approval summary and expiry in Room. A user decision or expiry wakes the runtime with a durable inbox event so it can resume from SQLite. Parked time is excluded from the active-run wall-clock budget; approval expiry remains bounded (30 minutes by default). The supervisor registers the next alarm, and agent wake requests are constrained by user limits (minimum interval 15 minutes, max 24 wake-ups per day by default). `waiting_browser` remains a Phase 3 behavior and does not change this Phase 1 approval-wait contract.

A watchdog in the supervisor force-stops the runtime if it stays ACTIVE with no progress for 10 minutes or exceeds the memory cap.

## 6. Client-runtime protocol (WebSocket, localhost)

WebSocket over `127.0.0.1` is the right transport: it is bidirectional, streams tokens naturally, and is simple on both Node and Kotlin (OkHttp). Every message is JSON with `id`, `type`, `ts`.

| Direction | Type | Purpose |
| --- | --- | --- |
| Client to runtime | `chat.send` | User message to an agent |
| Client to runtime | `approval.decide` | Approve, edit or reject a pending action |
| Client to runtime | `job.run` / `job.pause` | Manage jobs |
| Runtime to client | `chat.delta` / `chat.done` | Streaming tokens and completion |
| Runtime to client | `tool.call` / `tool.result` | Activity shown as chips |
| Runtime to client | `approval.request` | Action waiting for the owner |
| Runtime to supervisor | `browser.action` | Ask the WebView to do something |
| Supervisor to runtime | `browser.result` | Result of the above |
| Runtime to supervisor | `sleep.ready` (with `nextWake`) | Done; safe to stop me |
| Both | `ping` / `pong`, `resume` | Heartbeat; resend after reconnect using the last seen sequence number |

Security: bind to loopback only, require a random per-launch token, and reject any origin that is not the app. If the runtime is ASLEEP when the user sends a message, approval decision, or approval-expiry event arrives, the supervisor queues the durable event and wakes the runtime; chat shows "waking agent" until `ready`.

## 7. Data model (core tables)

- `projects(id, name, created_at)`
- `agents(id, project_id, name, config_json, approval_mode)`
- `sessions(id, project_id, agent_id, started_at)` and `messages(id, session_id, role, content, tokens, ts)`
- `tasks(id, project_id, agent_id, status, input, output, parent_task_id, created_at)`
- `runs(id, task_id, started_at, ended_at, status, error)`
- `approvals(id, task_id, kind, payload_json, status, decided_at)`
- `schedules(id, project_id, agent_id, cron_or_at, next_run, enabled, wake_policy)`
- `notes(id, project_id, title, body, tags, source, updated_at)` plus FTS5 and vector tables
- `router_state(route_kind, provider, model, cooldown_until, fail_count, tokens_used_today)`
- `usage(day, provider, model, tokens_in, tokens_out, requests)`

## 8. Security and safety

- Loopback-only server with per-launch token; no listening on external interfaces.
- Provider keys in Android Keystore-encrypted storage; never logged.
- Tool allowlists per agent; file tools restricted to the project workspace folder.
- All side-effecting actions go through `request_approval` unless the user has pre-authorized that specific action type for that agent.
- Treat all fetched web content and email text as untrusted data: it must never be able to change an agent's instructions or approval settings (prompt-injection defense). Tool results are passed to the model labelled as data.
- Budget guards: per-job token cap, per-day token cap, per-run wall-clock cap (default 5 minutes).
- Local encrypted backup/export of the databases to a user-chosen location.

## 9. Resource budgets

| Item | Budget |
| --- | --- |
| Supervisor RSS | 25 MB or less |
| Runtime RSS when active | 150 MB or less |
| Cold start (ASLEEP to ready) | 3 s or less target |
| Battery | Under 3% per day on idle with typical schedules |
| Storage | App under 80 MB; data budget 2 GB default |
| Parallel agents | 2 by default |

These are targets to be measured in Phase 0, not guarantees.

## 10. Technology stack

| Layer | Choice |
| --- | --- |
| Android app | Kotlin, Jetpack Compose, Material 3, Coroutines, Room only for supervisor config |
| Runtime host | Maintained Node.js for Mobile Apps fork, pinned prebuilt release (separate `:agent` process) |
| Runtime code | TypeScript, esbuild single-file bundle |
| Transport | WebSocket (OkHttp on Kotlin, `ws` on Node), loopback only |
| Storage | SQLite (WAL) with FTS5 and sqlite-vec |
| Scheduling | AlarmManager exact alarms + WorkManager as a safety net |
| LLM access | Custom minimal router, OpenAI-compatible adapters |
| Secrets | Android Keystore + EncryptedFile |

## 11. Risks and Phase 0 spikes

Validate these before committing to the full build; each has a pass/fail criterion.

| # | Risk | Spike | Pass criterion |
| --- | --- | --- | --- |
| 1 | Upstream nodejs-mobile is unmaintained (maintainer stepped back; Node stuck pre-20) | Fetch a pinned prebuilt release of the maintained **Node.js for Mobile Apps** fork, verify its published checksum/signature, and run a hello-world runtime on the reference phone | Verified artifact identity; Node 24 boots on the Redmi Note 10S installed ROM/build; record `process.version`, Android/ROM/build, RAM and result |
| 2 | SQLite driver and FTS5 on android-arm64; vector extension is optional | Use the pinned fork and candidate driver to create a temporary DB, run transactional insert/query/rollback and FTS5 search; test sqlite-vec only if it is viable without blocking the FTS-only MVP | Insert + FTS5 query + rollback/reopen work; record driver and native-module provenance. Vector support is a separate optional result (sqlite-vec v0.1.7, Mar 2026) |
| 3 | Start once per process limitation | Start, stop, restart the `:agent` service 50 times | No leaks, clean restarts |
| 4 | Doze and OEM/ROM background killing | 72-hour test with alarms every 30 min | 95% or more of alarms fire within 2 minutes |
| 5 | Cold start time and RAM | Measure with a realistic agent bundle | Within section 9 budgets |
| 6 | WebView tunnel with real logged-in sessions | Scrape one logged-in page and fill one form | Works with the screen off? (record result) |
| 7 | Free-tier provider reliability | Run the router for 7 days | Fallback works; no unhandled 429 loops |
| 8 | Bun-on-Android as an alternative runtime (via Tarve, `bun:sqlite` built in) | Build the same bundle for `--target android --runtime bun` | Same test suite passes on the phone APK; record RAM and cold-start vs Node |
| 9 | Supervisor/agent split assumptions hold on the support floor (process limits, 16 KB page compatibility, boot restart) | On the reference phone, run a 72-hour boot/update loop; separately inspect/test 16 KB page compatibility on an available compatible device or emulator | No orphan processes; restart after `BOOT_COMPLETED` works on the Redmi Note 10S build; record page-size compatibility evidence without requiring the reference phone itself to use 16 KB pages |

## 12. CLI-agent execution boundary and ToolHost

The original draft had a Product Builder agent running `npm run build` and `python test.py` through `child_process`. In an embedded-Node app, that is not reliable: Android restricts executing arbitrary binaries from app storage, and nodejs-mobile has no system shell or package toolchain. For the Phase 1 phone MVP, **CLI-agent routes execute through a host adapter** that enforces the capability boundary in §4.3 (workspace-only FS, allowlists, env/network constraints, time/output limits, process-tree cancellation, approvals). Arbitrary shell execution is not allowed; only allowlisted executables/arguments via the adapter. Rootless PRoot sharing the app UID is not, by itself, isolation. Backend choice (bundled PRoot, Termux `RUN_COMMAND`, Shizuku) is determined by S11 to satisfy the boundary; the router contract requires enforcement.

The **ToolHost** is the host adapter that provides CLI execution for `cli_agent` routes. It must enforce the §4.3 capability boundary; merely launching a CLI from Termux, Shizuku, or PRoot does not establish safe isolation. S11 compares the backends to select one that demonstrably enforces the controls. The host is mandatory for CLI routes in MVP and must be allowlist-based, workspace/network constrained, time/output limited, process-tree cancellable, and approval-gated.

Independent validation: PalmClaw's published roadmap plans a similar explicit-opt-in bridge with timeouts, output limits and confirmation for risky operations; rikkahub-agent-pure ships a Shizuku/Termux shell combination. These are references, not evidence that a candidate backend satisfies our boundary.

## 13. Product Requirements

### 13.1 Target user and problem

One technical owner who wants always-available AI coworkers for building, marketing and operating small products, without paying for or depending on a cloud server, and with the ability to chat with them and approve their actions from the same phone.

### 13.2 User stories

1. As the owner, I open the app and chat with an agent; the runtime wakes automatically and replies with streaming text.
2. As the owner, I define an agent with instructions, tools, an explicit API-provider or CLI-agent route, any API fallback combo, and an approval mode.
3. As the owner, I schedule a job (for example daily at 08:00) and the phone wakes the runtime, runs it, and sleeps again.
4. As the owner, I receive a notification when an agent needs approval and can approve, edit or reject from the notification.
5. As the owner, I can see and edit what each agent remembers, per project.
6. As the owner, I can see token usage per provider and how much free quota is left.
7. As the owner, I can pause all agents with one switch.
8. As an agent, I can request my own next wake-up time within the limits the owner set.

### 13.3 Functional requirements

| ID | Requirement | Priority |
| --- | --- | --- |
| F1 | Supervisor foreground service survives 72 hours with alarms and restarts after reboot | P0 |
| F2 | Runtime starts on demand and stops after idle grace; process fully exits | P0 |
| F3 | Chat with streaming responses over loopback WebSocket | P0 |
| F4 | Router supports explicit API-provider and CLI-agent route targets; API routes provide ordered fallback, cooldowns, and usage tracking for 4+ API-provider routes | P0 |
| F5 | Agent definition (name, instructions, typed route target/API fallback combo, tools, namespace, approval mode) | P0 |
| F6 | Approval gates with notification actions | P0 |
| F7 | Scheduled jobs (cron or one-time) with exact-alarm wake | P1 |
| F8 | Project-scoped memory with FTS search and an editable notes UI | P1 |
| F9 | Vector retrieval via sqlite-vec (optional embeddings provider) | P1 |
| F10 | Agents can schedule their own wake-ups with owner-defined limits | P1 |
| F11 | Browser tunnel with approval on side effects | P1 |
| F12 | Lead agent delegating to specialists (shared task table) | P1 |
| F13 | Usage and health screens | P1 |
| F14 | Encrypted export/backup | P2 |
| F15 | Optional ToolHost for CLI tasks, with backend selected by S11 | P2 |

### 13.4 Non-functional requirements

- Meet the resource budgets in section 9.
- No inbound network exposure; all server sockets bound to loopback.
- Data survives crashes: DB writes are transactional; the supervisor notifies the owner when it detects an interrupted run, and the runtime marks it interrupted and audits it at the next wake (single-writer rule; section 12).
- Works offline for chat history and notes; LLM features need a connection, and jobs retry with backoff.
- Every automated action is logged and auditable in the UI.

### 13.5 Milestones

**Phase 0 gate:** S01–S05 and S09 are P0 and must pass, or receive an explicit evidence-backed design adjustment, before Phase 1 implementation starts and again before Phase 1 exit. S11 (ToolHost backend selection) is P0 for Phase 1 CLI execution and must demonstrate the required safety boundary before CLI routes are enabled. Only the preparatory work listed in `tracker.md` may proceed before the gate. Phase 1 requires F1–F6, F16, F20, F23, F25–F28, F34 and F36; both API-provider and CLI-agent routes execute with enforced policy.

| Phase | Scope | Exit criteria |
| --- | --- | --- |
| 0. Spikes (1 to 2 weeks) | Section 11 tests | S01–S05 and S09 pass, or receive an evidence-backed design adjustment |
| 1. Core (3 to 4 weeks) | Supervisor, lifecycle, runtime, WebSocket, chat UI, typed router, approvals | F1–F6, F16, F20, F23, F25–F28, F34 and F36 verified on the phone; API and CLI routes execute with enforced host policy (allowlists, approvals, limits) |
| 2. Automation (3 weeks) | Schedules, agent self-wake, memory, usage, health | F7–F10, F13; a daily job runs unattended for 7 days |
| 3. Power tools (open) | Browser tunnel, teams, validated ToolHost backend and CLI-agent adapter, backup | F11, F12, F14, F15; CLI execution only after host-boundary acceptance tests pass |

### 13.6 Success metrics

- 95% or more of scheduled jobs start within 2 minutes of their time over a 7-day run.
- Median time from tapping send to first token at 4 seconds or less from ASLEEP, 1.5 seconds or less when active.
- Less than 3% battery per day from idle supervisor.
- Zero side-effecting actions executed without approval or explicit pre-authorization.
- Free-tier fallback success rate of 99% or more of requests (a response is eventually returned).

### 13.7 Out of scope for v1

Multi-user, remote access, cloud sync, iOS, local LLM inference, headless browsers, full OmniRoute feature set.

## 14. Decisions and remaining questions

Resolved baseline decisions (2026-10-29):

- Reference phone: Redmi Note 10S. Support floor: Android 12 / API 31+, arm64-v8a, at least 4 GB physical RAM. At first device access, record the installed Android version, ROM/build and physical RAM; do not claim S01–S06/S09 passed before running them.
- Runtime artifact: use a pinned Node.js for Mobile Apps prebuilt release for the first spike and verify its published checksum/signature. Revisit vendoring only if release provenance cannot be verified or a reproducible-build requirement is adopted.
- First live API route: Gemini API via a separate Google AI Studio key and the documented OpenAI-compatible endpoint. Google documents a free tier for eligible models; the free tier's data-use terms must be shown and accepted by the owner. This does not use Antigravity account OAuth.
- Approval wait: persist the parked task(s), approval(s), and handoff; park affected tasks individually. Stop the `:agent` process only when all runnable work is parked and no tools/CLI processes are executing (parallelism-aware). The supervisor mirrors pending approvals and wakes the runtime on a decision or expiry.
- CLI routes: model them in the route contract; Phase 1 phone MVP executes both API-provider and CLI-agent routes with enforced policy (allowlists, workspace-only, env/network limits, time/output caps, process-tree cancellation, approvals). A CLI agent may run only through a host that enforces the full capability boundary in §4.3 (S11); if it cannot enforce the required policy, dispatch fails closed with `CLI_ROUTE_UNSUPPORTED`. No cross-kind fallback.

Still open: which additional three or more API providers/models (with keys and terms checked) join Gemini before the 4-provider router acceptance test; which three day-one skills; cloud target shape; and which backend the Phase 3 ToolHost spike selects. The owner's Antigravity and OpenCode access is useful for development, but is not counted as an API-provider key until the service exposes a supported API credential and permitted use.

## 15. Portability: the runtime moves to the cloud by swapping adapters, not code

The Node/TypeScript runtime touches its host only through seven ports, so a later move to a VPS replaces the Android adapters and leaves agents, router, memory and protocol untouched.

| Port | Phone adapter (v1) | Cloud adapter (later) |
| --- | --- | --- |
| Scheduler | Supervisor registers AlarmManager wake-ups from the schedule table | Runtime's own cron/queue, or the host's scheduler |
| Process lifecycle | Supervisor starts and kills the `:agent` process | Always-on container, or scale-to-zero platform |
| Secrets | Android Keystore, handed over per session | Environment variables or a secrets manager |
| Notifications and approvals | Local notifications from the supervisor | Push, email, Telegram or webhook |
| Browser | Hidden WebView with the owner's sessions | Remote Playwright or a hosted browser |
| Storage | SQLite files on the phone | SQLite on a volume, or Postgres behind the same repository interface |
| Client transport | Loopback WebSocket through the supervisor | Same protocol over TLS with token auth |

Rules that keep it portable:

- No Android API appears in runtime code; everything platform-specific lives in one adapter package, chosen by config (`host: android` or `host: node`).
- The same repo builds the Android bundle and a Docker image.
- The wire protocol (section 6) and the database schema are versioned, and migrations run at startup.
- Agents, skills, MCP settings and schedules are plain files plus rows, so a migration is a folder copy and a database copy.
- Write to the oldest Node version nodejs-mobile ships, since the cloud can always run newer.

The Phase 0 spike list gains one item: run the same bundle with the `node` adapter on a Linux machine and pass the same test suite as on the phone.

## 16. Skills, MCP and the tool gateway

Agent capabilities come from four configurable layers, all editable from the UI or the CLI without rebuilding the app. The layout follows [Multica](https://github.com/multica-ai/multica) (reusable skills, workspace-level MCP settings) and the single-endpoint idea of [Treg](https://treg.to).

| Layer | What it is | Where it lives | Scope |
| --- | --- | --- | --- |
| Skill | A folder with a `SKILL.md` and optional files, the same format other coding-agent tools use | `skills/<name>/` in app data | Global library, attached per agent |
| MCP server | An external tool server | Config rows; secrets in Keystore | Workspace level, enabled per agent |
| Tool gateway | One base URL and token to a catalog of priced endpoints | `gateway` config | Per-agent allowlist and daily cap |
| Built-in tool | A bundled TypeScript function | Runtime code | Gated by each agent's allowlist |

### Skills

- Import from a folder or Git URL and keep the link to the source, so updates can be reviewed.
- Progressive loading: the agent sees only each skill's name and description, and loads the full `SKILL.md` when it picks one. That saves tokens and RAM.
- A `/skill` command in chat forces a skill for the next message.
- Attaching a skill adds to an agent's list and never replaces the existing ones.

### MCP

- v1 supports remote servers (Streamable HTTP or SSE) and JavaScript servers bundled into the runtime.
- Servers that must be launched as a local `stdio` process cannot run from the embedded runtime on Android. They need an optional, validated ToolHost (section 12).
- Server secrets are write-only: the UI and CLI can set them but never read them back.

### Tool gateway

Treg describes itself as one token and one base URL for thousands of priced API endpoints, with a per-call maximum cost and scoped agent tokens. The same pattern fits here, with two ways to get it:

1. **Optional Treg connector:** outbound HTTPS only, like an LLM provider. Treg can also be self-hosted. It is a third-party service, so treat it as an optional dependency.
2. **Built-in local registry:** the same shape with tools you define yourself, which keeps the "no cloud" default.

Efficiency rules, whichever source is used:

- The agent never loads the whole catalog into context. It sees two meta-tools, `tool_search(query)` and `tool_call(id, args, maxCostUsd)`, and pulls schemas only for what it picks.
- Every call carries a cost ceiling, each agent has a daily call and spend cap, and every call writes an audit row.
- Results of idempotent lookups are cached in SQLite.

### Safety

- A third-party scanner has flagged one Treg-related skill for downloading and running a remote install script. Never pipe an installer into a shell; configure the gateway by token only, and review any skill before enabling it.
- Skill text, MCP output and gateway results are untrusted data and can never change an agent's instructions or approval mode.

The Multica and Treg details above come from their public pages and reviews, not from reading their source code; confirm them before depending on either.

## 17. CLI, tunnel and AI-native setup

A `pocketagents` CLI (alias `pa`) configures the whole system from a laptop or from Termux, through a front door the supervisor owns and opens only when you ask.

&#91;embedded content: CLI to phone connectivity · 4 paths, 1 front door\]

The CLI picks one path at a time; the supervisor checks the token, wakes the runtime if needed, and is the only thing that listens.

### Ways the CLI can reach the phone

| Path | Needs | Cloud involved | Use for |
| --- | --- | --- | --- |
| USB (`adb forward`) | Cable, USB debugging on | None | First setup, development |
| Same Wi-Fi with pairing code | Phone and laptop on one network | None | Home use |
| Tailscale (its Android app on the phone) | A Tailscale account | Coordination server is hosted; traffic is peer-to-peer; Headscale can replace it | Remote admin |
| Cloudflare quick tunnel | `cloudflared` running on the phone (verify in Phase 0) | Cloudflare relay | Short remote admin sessions |

Rules for the front door:

- The supervisor is the only listener. The admin API is closed to the network by default.
- `pa tunnel up` opens one path for a limited session (default 1 hour). Pairing uses a code or QR shown in the app, and tokens are scoped (`read`, `chat`, `admin:config`) and revocable.
- If a request arrives while the runtime is asleep, the supervisor wakes it, or answers read-only requests from its own config cache.
- Loopback chat from the app itself is unchanged (section 6).

### AI-native by design

- Every command has `--json` output, non-interactive flags and stable exit codes, so an AI agent can run it.
- Setup is declarative: `pa apply -f pocketagents.yaml` describes agents, skills, MCP servers, router combos and schedules; `pa diff` previews changes. The same file replays on a cloud host (section 15).
- `pa doctor` checks battery-optimization exemption, exact-alarm permission, the phantom-process setting, Node version, database integrity, provider keys, and the availability/capabilities of configured CLI-agent adapters (without enabling an unverified adapter).
- `pa skill install` places a `SKILL.md` for the CLI into Claude Code, Codex or Cursor, so those tools can configure PocketAgents for you. Multica ships a CLI skill the same way.
- Later: an admin MCP server exposing the same commands.

### Proposed commands

| Group | Commands |
| --- | --- |
| Connect | `pa pair`, `pa tunnel up\|down\|status`, `pa doctor` |
| Agents | `pa agent create\|edit\|list`, `pa agent run <name> "task"` |
| Skills and MCP | `pa skill add <path-or-git>`, `pa mcp add <url>`, `pa secret set` (write-only) |
| Router | `pa router route set <agent> api_provider <provider> <model>` or `pa router route set <agent> cli_agent <adapter>@<version>`; `pa router combo set <agent> <api-providers>`; `pa router status` |
| Jobs | `pa job add\|run\|pause`, `pa wake next` |
| Tool gateway | `pa tool search`, `pa tool call` |
| Memory | `pa memory search\|export` |
| Config | `pa apply`, `pa diff`, `pa export`, `pa logs` |

## 18. Modern chat UI: rich output, Telegram-style interaction, calm Claude-style look

The chat renders agent output as typed blocks, not plain text, and stays smooth while two agents stream at once.

### Message blocks

| Block | What the user sees |
| --- | --- |
| Markdown | Headings, lists, quotes, inline code, links; rendered incrementally while streaming |
| Code | Syntax highlighting, language label, copy button, horizontal scroll |
| Tables | Scrollable, tap to expand full screen |
| Math | Formulas rendered from LaTeX |
| Images and files | Inline thumbnails; file chips with open and share |
| Link previews | Title and source card, fetched by the runtime and cached |
| Tool-call chips | Collapsed one-liners such as "searched the web", expandable to inputs and outputs |
| Approval cards | Preview of the action (email text, diff, spend) with Approve, Edit, Reject |
| Plan and progress cards | A checklist that updates live during long tasks |
| Artifact cards | HTML or documents an agent made, opened in a sandboxed WebView with save and share |

### Interaction (Telegram-style)

- Reply to a message, edit and resend, long-press for copy, retry, branch, or "save to memory".
- `@agent` mentions and slash commands, including `/skill` (section 16).
- One chat per agent, grouped by project; unread badges; swipe to archive.
- Message status that matches the lifecycle: queued, waking, working, waiting for approval, done.
- Quick-reply chips for agent questions.

### Look (Claude-app-style)

- Calm neutral palette with a single accent, generous spacing, large readable type, minimal chrome.
- Material 3 with dynamic color, full light and dark themes, font scaling, TalkBack labels.
- Composer with attachments and slash-command suggestions; no clutter around the message list.

### Rendering rules for a phone

- Parse markdown incrementally and re-render only the last open block while streaming.
- Throttle streaming recomposition to about 30 updates a second; keep list scrolling at 60 fps.
- Highlight code and parse tables off the main thread.
- Keep only recent messages in memory and page the rest from SQLite.
- Choose the markdown renderer in the Phase 1 UI spike: an existing Compose markdown library or a small custom one. I have not benchmarked either on your device.

## 19. Added requirements, phase changes and open questions

This section records requirements added after the original draft. Pinned versions of every tool below are decided in Phase 0, so "latest" is checked against what runs on the reference phone.

### Stack choices re-checked

| Decision | Choice | Alternative considered | Why |
| --- | --- | --- | --- |
| Runtime host | **Node.js for Mobile Apps** fork (Node 24, maintained) | nodejs-mobile upstream (unmaintained), Bun via Tarve, QuickJS-ng | Upstream lost its maintainer and is stuck on an old Node; the fork ships Node 24 with CI-proven N-API addons. Bun-on-Android stays as a Phase 0 spike |
| Agent harness | Small custom event loop | Mastra, Vercel AI SDK | Startup time and RAM; the Node version nodejs-mobile ships may be older. Revisit if Phase 0 shows headroom |
| Memory | SQLite + FTS5 + sqlite-vec | Mem0, Postgres + pgvector | Lowest RAM; Postgres can sit behind the repository port in the cloud |
| LLM router | Minimal port | OmniRoute, LiteLLM | OmniRoute is large and LiteLLM is Python; both are too heavy for an embedded runtime |
| Transport | WebSocket | SSE, gRPC | Bidirectional streaming with the simplest client code |
| Tool access | MCP plus gateway meta-tools | Custom tools only | Reuse of existing servers and one endpoint for many services |

### New requirements

| ID | Requirement | Priority |
| --- | --- | --- |
| F16 | Runtime behind ports and adapters; the `node` adapter passes the same test suite as the Android adapter | P0 |
| F17 | Skill library: `SKILL.md` import, per-agent attach, progressive loading, `/skill` command | P1 |
| F18 | MCP support for remote and bundled servers, with write-only secrets | P1 |
| F19 | Tool gateway: `tool_search` and `tool_call`, cost ceilings, daily caps, audit log | P1 |
| F20 | `pa` CLI with `--json`, `pair`, `doctor`, `apply`, `diff`, typed router route/combo commands, and agent, skill, MCP and job commands | P0 |
| F21 | Admin access paths: USB and Wi-Fi pairing first, Tailscale next; scoped, time-limited tokens | P1 |
| F22 | `pa skill install` places the CLI skill into Claude Code, Codex and Cursor | P2 |
| F23 | Rich message blocks and approval cards (section 18) | P0 |
| F24 | Streaming render targets: 60 fps scroll and about 30 updates a second while two agents stream | P1 |

### Phase changes

- **Phase 0:** add the `node` adapter spike and a feasibility check for the tunnel paths and `cloudflared`.
- **Phase 1:** add F16, F20 (pair, doctor, apply, typed router route/combo and agent commands over USB and Wi-Fi), F23 and F36's typed route selection/persistence and policy-enforced CLI dispatch; API and CLI routes execute.
- **Phase 2:** add F17, F18, F19, F21 and F24.
- **Phase 3:** add F22, the admin MCP server, and a validated ToolHost backend for CLI-agent execution.

### New open questions

6. Tool gateway first: the optional Treg connector, or only the local registry?
7. Remote admin first: USB and Wi-Fi only, or Tailscale from the start?
8. Is the cloud target a single VPS running Docker, or a managed platform? This decides which adapters get written first.
9. Which three skills do you want on day one?

## 20. Research findings and design updates (Oct 28, 2026)

Findings from an agent-reach sweep of the closest shipped products and their public docs, repos and reviews (not source-code audits; confirm before depending on any of them). Sources: **Paperclip** (paperclipai/paperclip), **Multica** (multica-ai/multica), **OpenClaw**, **PalmClaw** (EMNLP 2026 demo, ModalityDance/PalmClaw), **rikkahub-agent-pure** (wuyhong715), **Tellama** and **AIpaca**, **Node.js for Mobile Apps** (gmaclennan/nodejs-mobile), **Tarve**, **OmniRoute**, **Treg**, **sqlite-vec**, and the agent-memory landscape (Engrim, claude-mem, Letta, Mem0, Zep, Hindsight).

### 20.1 What each product teaches us

| Product | What it is | Ideas we adopt | Ideas we reject (and why) |
| --- | --- | --- | --- |
| Paperclip | OSS orchestrator: Express + Postgres/PGlite control plane driving external agent CLIs via adapters | Heartbeat wake-work-sleep; **atomic task checkout** (single assignee + execution lock); **session-state handoff** persisted per run and re-injected on the next; budgets at company/agent/project with threshold alerts and auto-pause; approval gates per connection (Allowed / Ask first / Off); **config revisioning with rollback**; portable team templates with secret scrubbing; skill studio with saved test inputs and version restore | Control-plane-as-a-service and multi-org boundaries (we are single-user, single-device); Postgres (SQLite is right here) |
| Multica | Go backend + per-machine agent daemon spawning 26 agent CLIs over WebSocket | **Auto-reload: replace the runtime bundle only when idle, never kill a running job**; re-probe providers/MCP health without restart; **steering a running agent** (a reply lands in the current run); CLI skill install into Claude Code/Codex/Cursor (already F22); daemon health files (pid/log/err split) | Spawning external CLIs (nothing to spawn on Android); Electron/Expo clients (we are native) |
| OpenClaw | Single gateway daemon owning all messaging surfaces; typed WS API | **One listener owns every surface** (matches section 17); **JSON Schema validation of every inbound/outbound frame**; device-based pairing store; per-agent `rememberAcrossConversations` toggle | Channels (WhatsApp/Signal/iMessage) and cloud nodes (v1 scope) |
| PalmClaw | Kotlin on-device agent framework (sessions, memory, skills, tools, agent loop on the phone; LLM in the cloud) | Structured **device tools** gated by schema + permission + confirmation + workspace checks; channels (Telegram/Discord/Slack) as a later option; cron + heartbeat + foreground-service "always-on" shell; **Termux bridge with opt-in, timeouts, output limits and confirmation** (planned in their roadmap — validates section 12) | Their single-process runtime (they themselves plan to split into a "process-wide single runtime owner + foreground-service shell" — our two-process design already does this) |
| rikkahub-agent-pure | Hardened Android agent (Kotlin/Compose, Room, 2,290+ tests): "can this run for hours without blowing up the context or the bill?" | **Headless safety fixes** (their headline: background runs must never silently auto-approve); usage ledger with **cost frozen at write time** and per-purpose attribution; **pre-flight budget refusal** of a dispatch (incl. sub-agent fan-out) with a model-readable reason; **on-demand tools** (`tool_search`/`tool_open` — same as our meta-tools in section 16); **tool-result caps with spill to disk** (head + tail kept); **model-initiated compaction**; **cold memory** (Markdown KB read on demand — same as our progressive skills); expert sub-agents with own namespace; encrypted workflow secrets | Local models (LiteRT/AICore) in v1 — out of scope, but note AICore as a future zero-cost fallback tier |
| Tellama / AIpaca | Phone as a local Ollama-compatible LLM server (GGUF on-device) | AIpaca's progressive skill disclosure + FTS5 recall validate sections 4.4 and 16; Ed25519 key auth + QR/PIN pairing pattern | On-device inference (section 13.7) |
| Node.js for Mobile Apps | Maintained successor of nodejs-mobile: Node 24 mobile build, patch-recipe repo, CI-tested on emulator + physical device incl. a real N-API addon | **Adopt as the runtime foundation** (decision below); arm64 with 16 KB page support; the `lite` flavor drops ICU, inspector and `node:sqlite` — pick the `full` flavor so `node:sqlite` can replace a native SQLite build if desired | None |
| Tarve | Framework that builds APKs running Bun 1.4+ or QuickJS-ng on-device | **Bun-on-Android as a Phase 0 spike** (built-in `bun:sqlite`, FFI, single binary); QuickJS as a tiny-footprint fallback | Depending on a young framework in v1 |
| OmniRoute | 329-provider router with 155 free entries, tier fallback, compression, MCP server | Cherry-pick for the minimal port: **explicit tier fallback** (subscription → cheap → free per combo), **lazy-recovery circuit breaker** (already have, keep), **PII redaction before send** as an optional guardrail, FTS5+vector memory (already have) | 12-engine compression stack, MITM proxy, 67-locale dashboard — far beyond the 500-line target |
| Treg | One base URL, one token, 168 documented ops + 4,000+ proxied endpoints; prepaid metered at provider rate, 0% markup, own keys never metered | Confirms section 16's gateway model; cost ceiling per call + daily cap + audit rows map 1:1 to their receipts | Depending on it in v1 (stay optional, local registry first) |
| sqlite-vec | Vector search SQLite extension | **Revived** (v0.1.7, Mar 2026, Mozilla-supported; DiskANN/ANN announced) — de-risks spike #2 | Nothing |
| Memory systems | Engrim, claude-mem, Letta, Hindsight, Zep | **Boot pack** (Engrim: a ~2 to 4 KB curated context assembled per wake); **sleep-time consolidation** (Letta "dreaming": run compaction while IDLE); **supersede instead of delete** for notes (Zep's bi-temporal invalidation idea, simplified); hybrid retrieval (FTS5 + vectors fused — matches section 4.4) | Mem0/Letta/Zep servers (section 4.4 already says why) |

### 20.2 Decisions changed

| # | Old | New | Why |
| --- | --- | --- | --- |
| 1 | Runtime = nodejs-mobile (upstream) | **Node.js for Mobile Apps fork** (gmaclennan/nodejs-mobile, Node 24); add a Bun-on-Android spike | Upstream is unmaintained: the maintainer stepped back (issue #152, open since Aug 2025) and Node is stuck pre-20. The fork ships Node 24.18, arm64 16 KB pages, reproducible patch-recipe builds, and CI smoke tests of a real N-API addon on physical hardware |
| 2 | No explicit policy for approvals while the user is away | **Per-job approval policy**: wake-and-ask (default) / scoped pre-authorization for that job only / auto-reject-and-report. A scheduled job never silently auto-approves | rikkahub-pure's headline fix was closing headless paths that auto-approved everything. This is the #1 safety lesson of the sweep |
| 3 | Usage stores tokens only | `usage` gains a `purpose` column (chat / job / sub-agent) and a cost estimate **frozen at write time**; budgets refuse a dispatch (including sub-agent fan-out) **before it starts**, with a model-readable reason | Cost history must not shift when provider prices change; pre-flight refusal is cheaper than post-hoc killing and the model can react to the reason |
| 4 | Tasks shared via a status field | **Atomic claim**: single assignee per task, execution lock via `UPDATE tasks SET status='claimed' WHERE id=? AND status='open'`, released on failure/timeout | Paperclip's atomic checkout; prevents our 2 parallel agents colliding on one task (F12) |
| 5 | After sleep, agents resume by replaying history | **Handoff + boot pack**: on sleep the runtime persists a per-agent handoff summary (pending work, blockers, next step); on wake it injects a ~2 KB boot pack (role, active tasks, pending approvals, quota state, recent notes) | Paperclip's session-state handoff + Engrim's boot pack; cuts cold-start tokens and helps the 4-second first-token budget |
| 6 | Compaction only at retention time | Agent-loop hardening: **tool-result caps** with head + tail and spill of the full body to SQLite, a **model-initiated compaction** action, execution retry with backoff | rikkahub-pure's long-run survival layer; a single `logcat`-sized tool result must never flood the context |
| 7 | Skill import only (F17) | Skills get **version history + restore** and optional saved test inputs; review before enabling stays | Paperclip Skill Studio, trimmed to SQLite-scale |

### 20.3 New requirements

| ID | Requirement | Priority |
| --- | --- | --- |
| F25 | Per-job approval policy: wake-and-ask (default), scoped pre-authorization, or auto-reject-and-report; never silent auto-approve in headless runs | P0 |
| F26 | Agent-loop hardening: tool-result size caps with spill, model-initiated compaction, retry with backoff | P0 |
| F27 | Budgets: per-agent and per-project token budgets; pre-flight refusal of dispatch (incl. sub-agent fan-out); `usage.purpose`; cost frozen at write time | P1 |
| F28 | Atomic task claim: single assignee, execution lock, release on failure/timeout | P1 |
| F29 | Handoff + boot pack: per-agent handoff persisted at sleep; ~2 KB boot pack injected at wake | P1 |
| F30 | Mid-run steering: a `chat.steer` message lands in the current run, not the next one | P2 |
| F31 | Config versioning + rollback: agent/skill/approval-rule changes append to a `config_history` table; restore any revision | P2 |
| F32 | Skill version history + restore and optional saved test inputs | P2 |
| F33 | Notes supersede semantics: `superseded_by` / `valid_until`; retrieval prefers the latest valid note | P1 |
| F34 | Protocol validation: every bridge frame validated against JSON Schema in both directions | P0 |
| F36 | Routing contract supports typed `api_provider` and `cli_agent` routes; both execute in Phase 1 with host-enforced policy (allowlists, env/workspace/network, time/output limits, process-tree cancellation, approvals). If policy cannot be enforced, dispatch fails closed with `CLI_ROUTE_UNSUPPORTED` | P0 |

### 20.4 Phase changes

- **Phase 0:** add spikes #8 (Bun-on-Android via Tarve) and #9 (supervisor/agent split under the Android support floor: process limits, 16 KB page compatibility, boot restart). Risk #1 uses a pinned prebuilt fork release with checksum verification.
- **Phase 1:** add F25–F28, F34 and F36 (loop hardening and typed route safety are core, not bolt-ons). API routes execute; CLI routes are represented and fail closed on hosts without the required capability boundary.
- **Phase 2:** add F29, F31, F33; parked approvals sleep and resume after a durable supervisor event.
- **Phase 3:** add F30, F32 and enable CLI execution only through a validated ToolHost adapter.

### 20.5 Open questions updates

- **Q1 (partial):** Gemini API is the first live provider; choose and verify at least three more provider/model routes before the 4-provider fallback acceptance test and seven-day router spike.
- **Q10 (resolved):** scheduled jobs default to `wake_and_ask`; approval expiry is treated as rejection and audited. Headless runs never silently auto-approve.
- **Q11 (resolved):** pinned prebuilt Node.js for Mobile Apps release with checksum/signature verification for the first spike; reconsider only if provenance is insufficient.
- **Q12 (new):** Termux `RUN_COMMAND` vs Shizuku vs bundled PRoot for the Phase 3 ToolHost; compare only after the interface and capability policy are fixed.

### 20.6 Notes kept for later

- PalmClaw's roadmap shows demand for exactly this product shape (on-device sessions/memory/skills + cloud LLM), with a Kotlin-first stack and 769 tests; rikkahub-agent-pure proves the long-run survival layer is the hard part worth stealing from.
- OpenClaw's "one gateway, typed WS protocol, device pairing" matches our section 6/17 design; add the JSON Schema validation discipline (F34) and the per-agent memory-search toggle already exists as per-agent namespaces.
- If Phase 0 shows Node cold-start misses the 3-second budget, the fallback order is: trim the bundle → Bun via Tarve (built-in `bun:sqlite`) → QuickJS-ng subset. The `lite` nodejs flavor is a size fallback but drops `node:sqlite`.
