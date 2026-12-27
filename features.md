# PocketAgents — Feature List

Version 0.2 (Phase 4) · Derived from PRD v1.3 (F1–F36) · Status: development baseline

## MVP definition

**MVP = PRD Phase 1 exit criteria**: F1–F6, F16, F20, F23, F25–F28, F34, F36 working end to end on the reference Redmi Note 10S, with P0 spikes S01–S05, S09, and S11 passed or explicitly adjusted from recorded evidence. Phase 1 supports selecting, persisting, and dispatching both API-provider and CLI-agent routes with policy-enforced execution; if policy cannot be enforced, CLI dispatch fails closed with `CLI_ROUTE_UNSUPPORTED`. Everything below "Must" ships in later phases.

## Must-haves (MVP — Phase 1)

Phase 0 hardware gate: reference phone is Redmi Note 10S; support floor is Android 12/API 31+, arm64-v8a, ≥4 GB physical RAM. Record actual Android version, ROM/build and physical RAM during device runs. S01–S05 and S09 remain unpassed until that evidence is captured.

| ID | Feature | Source |
| --- | --- | --- |
| F1 | Supervisor foreground service: 72 h survival, boot restart, alarms | PRD §13.3 |
| F2 | On-demand runtime with full process exit at sleep | PRD §13.3 |
| F3 | Chat with streaming responses over loopback WebSocket | PRD §13.3 |
| F4 | Router supports API-provider and CLI-agent targets; API routes provide ordered fallback, cooldowns, usage tracking, and 4+ configured API-provider routes | PRD §13.3 |
| F5 | Agent definition (name, instructions, typed route target/API fallback combo, tools, namespace, approval mode) | PRD §13.3 |
| F6 | Approval gates with notification actions | PRD §13.3 |
| F16 | Runtime behind host ports; `node` adapter passes the same test suite | PRD §19 |
| F20 | `pa` CLI: `--json`, `pair`, `doctor`, `apply`, `diff`, agent commands | PRD §19 |
| F23 | Rich message blocks and approval cards | PRD §19 |
| F25 | Per-job approval policy — never silent auto-approve headless | PRD §20.3 |
| F26 | Agent-loop hardening: result caps + spill, compaction, retry | PRD §20.3 |
| F27 | Budgets: per-agent/project, pre-flight refusal, `usage.purpose`, frozen cost | PRD §20.3 |
| F28 | Atomic task claim: single assignee, execution lock, lease release | PRD §20.3 |
| F34 | JSON Schema validation of every bridge frame, both directions | PRD §20.3 |
| F36 | Typed `api_provider` and `cli_agent` router targets; Phase 1 supports selecting/storing both, dispatches API routes, and fails closed for CLI until a validated host adapter is available | PRD §20.3 / §4.3 |

### Acceptance criteria

**F1 — Supervisor survives and restores**
- Foreground service posts its persistent low-priority notification within 5 s of app start.
- Over a 72-hour test: service is alive or auto-restarted with zero user interaction; 95%+ of alarms fire within 2 minutes.
- After device reboot, the supervisor is running within 2 minutes (`BOOT_COMPLETED`) and alarms are re-registered.
- Partial wake lock is held only while a job runs; battery drain < 3%/day on idle.

**F2 — On-demand runtime, clean sleep**
- ASLEEP → `ready` in ≤ 3 s (measured in spike #5).
- After sleep, `:agent` has no process (`adb shell ps` shows none) and its RSS is fully reclaimed.
- 50 consecutive start/stop cycles: no leaks, no failed restarts (spike #3).
- Watchdog force-stops the runtime after 10 minutes without progress.

**F3 — Streaming chat**
- Median first token: ≤ 4 s from ASLEEP, ≤ 1.5 s from ACTIVE (20-run sample).
- Deltas stream and render incrementally; list stays smooth at ≤ 30 updates/s.
- `chat.done` is sent only after the message row and usage row are committed.
- Reconnect mid-stream restores missed content via `chat.resync`; messages sent while WAKING are delivered after `ready`.

**F4 — Router**
- At least 4 API-provider routes configured through UI/CLI, each with an OpenAI-compatible adapter; Gemini API is the first live route after a separate AI Studio key is entered and its free-tier data-use terms are acknowledged.
- UI/CLI agent configuration can select, persist, and report either an API-provider route or a registered CLI-agent ID/version; API fallback combos remain API-only.
- CLI agents are not counted toward the 4-provider requirement; their configs use typed `cli_agent` targets and their execution safety is covered by F36.
- 429, 5xx, timeout, or quota error → automatic fallback to the next provider in the combo.
- Circuit breaker: opens after 3 consecutive failures; half-opens after cooldown.
- Every request writes a `usage` row (tokens in/out, `purpose`, cost frozen at write time).
- 7-day run (spike #7): no unhandled 429 loops; ≥ 99% of requests eventually get a response.

**F5 — Agent definition**
- Create/edit/delete agents from UI and CLI with: name, instructions, explicit route kind/target, API fallback combo when the route is `api_provider`, tools allowlist, memory namespace, approval mode, memory toggle.
- A configured `cli_agent` route is dispatched through a policy-enforcing host adapter; if the adapter cannot enforce required policy, dispatch fails closed with `CLI_ROUTE_UNSUPPORTED` and never falls back to an API provider.
- Invalid config is rejected with a specific error before saving; valid config applies without an app rebuild.
- Every change appends a `config_history` revision.

**F6 — Approval gates**
- A side-effecting tool call cannot execute before its approval row leaves `pending` — proven by an automated test that blocks the action.
- Backgrounded app: approval notification with Approve / Edit / Reject appears within 2 s of `approval.request`.
- Approve executes the original payload; Edit executes `edited_payload_json` only after allowlist re-validation; Reject aborts and reports to the run.
- Every decision writes `approvals` (status, decided_at, decided_by) and `audit_log`.

**F16 — Host-port portability**
- The same esbuild bundle passes the identical test suite with `host=android` (on the phone) and `host=node` (on Linux).
- Zero Android API references exist in runtime code outside `adapters/`.
- CI runs the `host=node` suite on every commit.

**F20 — `pa` CLI**
- `pa pair`, `pa doctor`, `pa apply -f`, `pa diff`, `pa agent create|edit|list|run` work over adb forward and Wi-Fi pairing.
- Every command supports `--json` and returns stable exit codes (0 success, 1 error, 2 usage).
- Scoped tokens are enforced: a `read` token gets 403 on any write endpoint.
- `pa doctor` reports: battery-optimization exemption, exact-alarm permission, Node version, DB integrity, provider keys present.

**F23 — Rich message blocks** (split resolved 2026-10-28; reference = the `In demo` column of `design/design-system.md` §4.10)
- MVP (Phase 1): markdown, tool chips, approval cards, and plan/progress cards render from `blocks_json` — the blocks the reference prototype actually demonstrates.
- Deferred to Phase 2 (T2.14): code, table, math, file chips, link previews, artifact cards — component specs exist in the design system, visual passes land in the prototype before implementers build them (resolves D4).
- Streaming re-renders only the open block; code highlighting and table parsing run off the main thread.
- Phase 1 verifies incremental rendering and bounded recomposition; the 60 fps / two-agent performance target is Phase 2 F24.

**F25 — Headless approval policy**
- A scheduled job with `wake_and_ask` parks its task in `waiting_approval` and notifies — it never proceeds silently.
- `scoped_preauth` executes only actions matching `preauth_json`; anything else requests approval.
- `auto_reject` records `auto_rejected`, skips the action, and reports it in the job output.
- A test proves no code path auto-approves a side effect during a headless run.

**F26 — Agent-loop hardening**
- A tool result over the size cap puts head + tail in context and spills the full body to `tool_results`; `tool.result.truncated=true`.
- A compaction action is available to the model and to the user.
- Failed tool calls retry with exponential backoff up to a max count, then fail the run with the reason.

**F27 — Budgets**
- `budgets` rows are enforced for: tokens/day, tokens/job, cost/day, wall-clock per run (default 5 min).
- Dispatch — including sub-agent fan-out — is refused **before** it starts when a budget would be exceeded; the refusal reason is model-readable.
- `usage.purpose` is set on every write; `cost_usd_micros` never changes after it is written.

**F28 — Atomic task claim**
- Two concurrent claimers on one open task: exactly one wins (single `UPDATE ... WHERE status='open'`).
- The loser observes the claim and backs off instead of double-executing.
- Expired leases return tasks to `open`; a crash has the same effect without coordination.

**F36 — Typed API and CLI routes**
- Route configuration distinguishes `api_provider` and `cli_agent`; each agent selects a route kind explicitly, and the selection persists and is accurately reported. API fallback combos contain API routes only; CLI routes never silently fall back to API routes or vice versa.
- Phase 1 UI and CLI can set, edit, and display a CLI-agent target by registered adapter ID and pinned version; round-trip reads preserve that target. CLI routes are dispatched through the policy-enforcing host adapter selected by S11.
- Unknown adapter/version and adapter config fields outside that adapter's allowlisted schema are rejected before saving; route config cannot choose executable paths, shell text, capabilities, inherited environment, or private OAuth/session credentials.
- Provider keys are never included in route JSON or persisted in runtime logs/files.
- If the host adapter cannot enforce required policy, dispatching a `cli_agent` route returns stable non-retryable `CLI_ROUTE_UNSUPPORTED`.
- A CLI adapter can dispatch only an allowlisted executable ID and pinned version; arbitrary executable paths, shell strings, unrestricted arguments, and inherited environment are rejected.
- Bootstrap policy defines allowed executables/arguments, workspace, network and environment scope, timeout/output limits, process-tree cancellation and approval requirements. Host capability evidence must show those controls are actually enforced; user config cannot assert capabilities.
- Rootless PRoot sharing the app UID does not satisfy filesystem isolation; no private Antigravity/OpenCode OAuth session reuse.

**F34 — Frame validation**
- Every inbound and outbound bridge frame is validated against its JSON Schema (`shared/protocol/`).
- A failing frame is dropped with `error 1004`; the socket stays open.
- Generated types from the schemas are used on both sides (no hand-written duplicates).

## Should-haves (Phase 2)

| ID | Feature |
| --- | --- |
| F7 | Scheduled jobs (cron or one-time) with exact-alarm wake |
| F8 | Project-scoped memory, FTS5 search, editable notes UI |
| F9 | Vector retrieval via sqlite-vec (optional embeddings provider) |
| F10 | Agents schedule their own wake-ups within owner-set limits |
| F13 | Usage and health screens |
| F17 | Skill library: import, per-agent attach, progressive loading, `/skill` |
| F18 | MCP support: remote + bundled servers, write-only secrets |
| F19 | Tool gateway: `tool_search` / `tool_call`, cost ceilings, daily caps, audit — **local registry only in v1** (Q6 resolved; Treg connector is a later optional registry) |
| F21 | Admin paths: USB + Wi-Fi pairing first, Tailscale next; scoped tokens |
| F24 | Streaming targets: 60 fps scroll, ~30 updates/s with two agents |
| F29 | Handoff + boot pack (~2 KB) persisted at sleep, injected at wake |
| F31 | Config versioning + rollback via `config_history` |
| F33 | Notes supersede semantics (`superseded_by` / `valid_until`) |
| F35 | Pause-all master switch (user story 7): one toggle on the Health screen; alarms keep registering, jobs skip with `cancelled`; bridge frame `pause_all` (api-docs §1.4, D16) |

## Could-haves (Phase 3)

| ID | Feature |
| --- | --- |
| F11 | Browser tunnel with approval on side effects |
| F12 | Lead agent delegating to specialists (shared task table) |
| F14 | Encrypted export/backup |
| F15 | Optional validated ToolHost for CLI tasks; choose backend only after S11, with bootstrap policy and capability evidence (D19) |
| F22 | `pa skill install` into Claude Code, Codex, Cursor |
| F30 | Mid-run steering (`chat.steer` lands in the current run) |
| F32 | Skill version history + restore, saved test inputs |

## Won't-haves (v1 — PRD §13.7)

Multi-user access; remote chat clients beyond the admin CLI; cloud sync; iOS; local LLM inference (LiteRT/AICore); headless browsers (Playwright/Chromium on-device); full OmniRoute parity; Docker on the phone.
