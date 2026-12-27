# Tool Access & Agent Efficiency — Spec v2

Branch: `feature/tool-evaluation`
Supersedes: `docs/tool-access-improvement-spec-v1.md` (archived for the decision trail).
Inputs: v1 + outside review (Codex, session `01a1a993-7920-7bf2-90c9-080594d99a72`, verdict "clean: none" = review passed with findings listed below) cross-checked against source; PRD §F11/F26 and the approval/sleep contract (PRD §"parked work" at PRD line ~154).

Status: **Draft for owner review.** Every code claim cites `file:line` verified on this branch.

---

## 0. What changed between v1 and v2 (decision log)

| Area | v1 | v2 | Why |
|---|---|---|---|
| Order of work | tools + loop first, safety bolted on | **Safety/protocol/cancellation/durability foundation (M0) before any autonomous loop** | Review: authorization, normalized outcomes, cancellation, and durable ownership are prerequisites, not integration details |
| Approval (DR4) | In-memory 120 s pause inside a 120 s turn deadline | **Durable parking per PRD**: parked work survives runtime stop, allows sleep, parked time excluded from budgets; headless follows its configured policy (`wake_and_ask`), not blanket fail-closed | v1 contradicted PRD and itself |
| Provider transcript | Loop implied; `ChatMessage` reused as-is | **Complete tool-call protocol defined first**: assistant `tool_calls`, tool `tool_call_id`, argument assembly, validated-completion gating | Current `ChatMessage` cannot represent a tool exchange; summaries cannot substitute in-flight |
| Authorization | Gateway kept; caller-supplied `isSideEffecting` override retained | **Classification authoritative at the boundary**; call-scoped, single-use, expiring approvals bound to server+tool; `mcp.call_tool` legacy path routed through the gateway; disabled-tool rejections audited | Gateway currently trusts the caller (gateway.ts:165) and a bypass path exists (bridge/index.ts:785) |
| Tool outcomes | Circuit breaker assumed success/failure semantics | **Normalize wrapped results first** (`{ok:false}` nested in outer `{ok:true}` is misaudited today) | mcp/index.ts:425 handler-resolution deletes the failure signal |
| Discovery | Manifest paged into system message; schemas wire+system | **Executable descriptors (serverId, namespaced name, schema) over the wire only**; no schemaless advertised capabilities | Search drops serverId (mcp/index.ts:351-382); duplicate system schemas waste context |
| Fallback (DR5) | "No fallback after content" | **Fragment-lock vs executable-gate + candidate pinning on continuation requests** | Calling the fallback entry again restarts selection (model-groups.ts) |
| SSRF (DR7) | Resolve-then-validate redirects | **Connection-address enforcement (TOCTOU/DNS-rebinding closed), deny userinfo, streamed decoded-body cap, response cancellation, PRD HTTP allowlist** | Resolve-then-fetch permits a second resolution |
| File I/O (M3) | Native Kotlin corridor | **Evaluate bounded async `node:fs` host adapter first** (runtime already lives in the app process; portability preserved). Native mediation only where an Android API is genuinely required; if native is later justified: descriptor-based containment, atomic writes, project identity from the registry, no `startsWith` prefixes | v1 built a second RPC subsystem on an unproven need; `startsWith` accepts sibling prefixes |
| Keys (M2) | "Reuse masked-input pattern" | **Credential custody end-to-end first**: native `ProviderCredentialStore` allowlist + runtime secret classification + `keys.test` extension + acknowledge-before-save, then UI rows | Brave/Tavily are absent from native allowlists; `keys.test` probes chat providers only |
| Capabilities (DR2) | `supportsToolCalls` added to `model_groups` v1 validator | **Runtime catalog metadata (candidate-adjacent), outside the v1 `model_groups` document**; explicit skip-vs-toolless semantics | v1 contradicted its own non-goal ("no change to model_groups contract") |
| Seeding (DR6) | Idempotent upsert + attach every startup | **Versioned seed-once init**: never re-attach after owner opt-out; never overwrite `enabled` state; name-collision reconciliation | v1 reversed owner choices |
| Memory (M4) | "Last 200 by updated_at" | **Bounded indexed retrieval with explicit LIMIT + deterministic ordering; embedding identity = model + dim**; description corrected: FTS is indexed, semantic path is the unbounded scan | `updated_at >= ?` doesn't bound row count; v1 mislabeled FTS |
| Estimation | 6–8 days to M4 | Re-scoped with explicit assumption list; CI runs per PR update (per `docs/ci-validation.md`) | Review flagged divergence from CI policy |

---

## 1. Executive summary

The chat agent cannot call tools autonomously today: the streaming path passes messages straight to `router.streamWithFallback` (`runtime/src/bridge/index.ts:1563-1593`) and the request body contains exactly `{model, messages, stream, temperature, max_tokens}` (`runtime/src/router/client.ts:95-101`). Tools are reachable only through client-driven frames (`tool_call` bridge/index.ts:808, `mcp.call_tool` bridge/index.ts:763) or the `cli_agent` route (bridge/index.ts:1492-1520).

Before that gap can be closed, an outside review confirmed (and this spec treats as blocking) that five prerequisites are missing from current code:

1. Gateway authorization is advisory: the caller overrides side-effect classification (`tools/gateway.ts:165` → `opts.isSideEffecting ?? isToolSideEffecting(tool)`), approvals are not call-scoped, and `mcp.call_tool` (bridge/index.ts:763-799) enforces enablement + tool-name-only approvals outside the gateway.
2. MCP call/time-out semantics lose failure truth: a bundled handler resolving `{ok:false}` becomes outer `{ok:true, result}` (mcp/index.ts:419-425), and `Promise.race` timeouts leave the handler running (mcp/index.ts:417-430).
3. Approval records are memory-lifetime objects without agent/session binding (`runtime/src/approval/index.ts:3`) — insufficient for durable parking.
4. `ChatMessage` (`router/client.ts:1-4`) cannot express assistant tool calls or tool results with IDs.
5. Cancellation does not reach tool execution (neither gateway nor MCP accepts a signal).

v2 therefore ships **M0 (foundation) → M1 (narrow read-only loop, one verified provider) → M2 (tools with full key custody, split from vision) → M3 (file access via node:fs evaluation, native only if justified) → M4 (bounded semantic memory) → M5 (deferred spikes)**. Anything called "M0" is blocking, not boilerplate.

---

## 2. Verified facts this spec builds on

| # | Fact | Evidence |
|---|---|---|
| F1 | No tool support in chat path | bridge/index.ts:1563-1593, client.ts:95-101 |
| F2 | Gateway enforcement chain exists (enablement, agent-server attach, approval, ceilings, audit) | tools/gateway.ts:90-330 |
| F3 | But classification is caller-overridable; name-prefix fallback only | gateway.ts:7-25, :165 |
| F4 | `mcp.call_tool` path duplicates safety without the gateway | bridge/index.ts:763-799 |
| F5 | MCP result wrapping masks handler failures; timeouts orphan handlers | mcp/index.ts:419-430 |
| F6 | Approvals are in-memory; no agent/session fields persisted | approval/index.ts:3; approval request shape at browser/index.ts:59-67 |
| F7 | `ChatMessage` supports role string `'tool'` but no call-ID anatomy | client.ts:1-4 |
| F8 | ToolHost port + Node impl exist (`runtime/adapters/toolhost/index.ts`); Android implementation does not | v1 §C1 |
| F9 | Bundled `web-search` registration is in-memory only; nothing seeds `mcp_servers`/`agent_mcp` on this branch | mcp/index.ts:333-339; :290-296 |
| F10 | Hybrid memory search: unbounded semantic load + indexed FTS query | memory/index.ts:276-347 |
| F11 | Production constructs `NotesManager` with no embedding provider → semantic path falls back to FTS | index.ts:95 |
| F12 | `ChatViewModel` does not handle a `chat.status` frame (new contract, both sides) | android ChatViewModel.kt (grep: only approval `tool_call` payload at :640) |
| F13 | Native credential allowlist covers catalog chat providers only | android ProviderCredentialStore.kt:24 |
| F14 | Existing spill helpers write synchronously under `/tmp`; `tagData` escapes nothing | loop/index.ts:5-28 |

---

## 3. Design decisions

### DR1 — Provider-native tool calling; no text-tag protocol
Unchanged from v1 (rationale: injection surface, malformed-JSON silent failures). v2 adds the transcript contract (§4.1) and the validated-completion gate before any execution.

### DR2 — Capability in runtime catalog metadata; outside `model_groups` v1
Introduce a runtime-owned `ProviderCapabilities` store (e.g. `runtime/src/router/capabilities.ts`) keyed by `{provider, model}`, consulted by the loop — **not** fields on the `model_groups` v1 document and not validator-required revisioned flags (v1 self-contradiction). Semantics are fixed now:

- A candidate without a verified `toolCalls: true` capability is **skipped for tool-bearing turns** and eligible for plain completion turns; the group does not lose the candidate for both.
- If every candidate lacks the capability, the turn runs tool-free (identical stream to today) and a `chat.status` note records `tools_skipped: NO_CAPABLE_CANDIDATE`.
- Live verification of ONE provider/model pair is a milestone gate (M1b); the matrix expansion is its own chunk and is not assumed.

Compatibility endpoints (OpenAI-shaped) do not establish model-level support (review).

### DR3 — Classification authoritative at the execution boundary
- Tool registration records classification + capability metadata (`sideEffecting: boolean`, `mutatesProject: boolean`); `isToolSideEffecting` name-prefix inference is retained only as a lint-time default for legacy, and **overrides from callers are removed** — `gateway.callTool` derives side-effecting from registration, never from `opts.isSideEffecting`.
- Unknown/unregistered tool names default to side-effecting (approval-required), including `read_*` and `search_*` prefixes (unless a registration says otherwise).
- The legacy `mcp.call_tool` frame (bridge/index.ts:763-799) is demoted to a thin wrapper over `ToolGateway.callTool` with a system actor, so all enforcement + audit lives in exactly one place.
- Disabled-tool rejection writes an audit row (today it returns early, gateway.ts:120-128 → bridge/index.ts:775-784 duplicates the behavior without an audit record).

### DR4 — Durable parking, not in-memory pause
When a side-effecting call needs approval mid-loop:

1. The loop persists a **turn checkpoint** (§4.4): intent (tool, args, serverId, project/session/agent), started-at, and the approval id; then parks the turn.
2. The chat emits a terminal-for-now state (`chat.status 'waiting_approval'` + a persisted assistant-side tool-run marker), and **the runtime is free to end the turn and sleep** — matching PRD §parked-work: parked work survives runtime termination, waiting time excludes park duration from execution budgets, and delivery resumes on the owner's decision.
3. Approval records gain `agentId`, `sessionId`, `projectWorkspaceKey`, `serverId`, `argsDigest` (allowlisted, bounded — never raw args), single-use consumption, and expiry-at-execution semantics ("still approved at the moment of execution, after any resume").
4. Headless/scheduled runs are **not** blanket fail-closed: they follow their configured approval policy; `wake_and_ask` parks and wakes the owner exactly as PRD specifies. A run whose policy is `deny_unattended` fails closed and records it.
5. On decision: `approved` → the parked turn is resumed from checkpoint (restart-safe: a runtime restart rehydrates parked turns from durable storage before accepting new work); `denied/expired` → explicit failure propagation to the parked thread, preserving any partial output, with audit.

No fixed "pause timeout inside the loop" exists; park expiry is the approval record's own TTL (30 min today, owner-tunable).

### DR5 — Fragment-lock vs executable-gate; pinned continuation
- The loop considers a provider "committed" (fallback locked) the moment the **first `tool_calls` fragment** is observed in a stream, and separately refuses to execute until arguments validate against the registered inputSchema (assembled JSON.parse + schema validation; unknown/duplicate indices terminate the turn with a structured error).
- A stream that ends without validated completion produces **no execution** — EOF alone flips nothing (truncated arguments may belong to an interrupted response).
- Continuation model requests after a tool result **pin the candidate that produced the tool call** (explicit candidate, not a fresh `streamWithFallback` entry, which would restart selection per model-groups.ts:129-…). No provider failover after fragment-lock or any emitted text (AGENTS §5).

### DR6 — Versioned seed-once; owner choices win
- `runtime/src/bootstrap/tool-seeds.ts` runs a versioned init: for each builtin server row (`bundled.web-search`, `bundled.web-fetch`, …) it inserts only if absent (by stable id; visible name collision with a different id → explicit `SEED_NAME_CONFLICT` surfaced in Diagnostics, never a silent overwrite), and never flips `enabled` state or re-attaches after an owner opt-out (existing `agent_mcp` row absent ⇒ stays absent).
- A `seed_version` config row records applied seeds; version bumps idempotent.
- Missing seeds must not block runtime start; Diagnostics shows availability honestly.

### DR7 — SSRF: validation bound to the connection
- Scheme allowlist `http`/`https`; reject `file:`, `ftp:`, `javascript:`, `data:`, `blob:`; reject URL userinfo and non-standard ports; enforce the **PRD's HTTP allowlist** for website access targets (v1 omitted this; PRD lookup is part of M2 acceptance).
- Resolve the hostname once; dial **only the validated IP set** (connection-address enforcement) so a second DNS resolution cannot differ — DNS failure resolves fail-closed, never "try again for real."
- Private-range blocklist covering: loopback v4/v6, IPv4-mapped IPv6, RFC1918 (10/8, 172.16/12, 192.168/16), 0.0.0.0/8, CGNAT 100.64/10, link-local (169.254/16, fe80::/10), ULA fc00::/7, and non-global unicast generally.
- `redirect: 'manual'`, ≤5 hops, each hop re-validated against destination IP sets as above.
- **Decoded streamed body cap**: byte-limit applied during stream reads (not after full buffering); response cancelled immediately past cap. Deadline default 15 s (`AbortController`).
- Per-**profile** limits: text profile (content-type allowlist `text/html`, `text/plain`, `text/markdown`, `application/json`, decoded cap 64 KB) vs binary-image profile (image MIME types, cap 5 MB) — vision and text-fetch share the transport code but not the policy (v1 conflated them).
- GET does not prove readiness for read-only classification: `web_fetch` stays read-only in policy terms because the PRD HTTP allowlist governs targets; any target outside the allowlist is rejected regardless of method.

### DR8 — Bounded context accounting (whole request)
- A single budget covers the final request: system+manifest text + history + tool-result messages + reserved completion space. History selection uses **bounded SQL pagination** (`LIMIT` with a max-candidate ceiling, newest-first, oldest trimmed, `[truncated]` notice) — v1's "select everything then trim in JS" is rejected (unbounded phone memory on large sessions).
- Complete conversational/tool exchanges are preserved inside the budget (assistant `tool_calls` message + its tool results move as a unit; never a bare tool result without its call).
- Defaults: 12 K chars history, 32 K total tool-result text per turn, 8 K per-result cap with F26 spill; all four numbers are one accounting rule, verified by a unit test that computes the final request size.

### DR9 — Capability-by-capability need for native mediation
- File access: runtime already executes inside the app's private storage domain. **Default: bounded async `node:fs` host adapter** (`workspaceFs` port in portable runtime with injected `fs`), preserving `host=node` portability. Native Kotlin mediation only if/when a requirement genuinely needs an Android API (document provider/SAF, storage-encryption interplay) — decide at M3 exit, not assumed in the spec.
- Every workspace op resolves `projectId → workspaceDir` from the **project registry** (`runtime/src/projects/manager.ts:112`), never a hard-coded `filesDir/.../workspace` layout; per-call resolution, no chdir-equivalents; project-type restrictions honored (`notes_only` → blocked, bridge/index.ts:1181-1194 already shows the boundary pattern).
- If native mediation is later built: descriptor-based containment (open within a validated dir fd; containment checked at the syscall, not by path string), atomic writes (temp + rename + expected-version check for edits), and frames carrying explicit project identity. Path-prefix string checks (`startsWith`) are rejected as containment (sibling-prefix escapes).

### DR10 — Keys: custody first, UI last (M2 internal ordering)
- Add Brave/Tavily to the native `ProviderCredentialStore` allowlist + service-specific validation, save-acknowledge-before-reported-success, restoration at startup with failure handling (AGENTS §5 custody contract) **before** adding any Settings UI.
- Extend `keys.test` to probe tool providers (currently catalog chat providers only).
- Runtime `secrets` classification distinguishes tool keys from provider keys so tool keys can be audited/restored without being offered to chat routing.
- Vision key reuse of `openrouter_api_key` is a policy decision recorded in Settings (same key serving chat + tool); never logged, never echoed in results.

### DR11 — Cancellation end-to-end
- `gateway.callTool` gains `signal`; `McpManager.callTool` passes it into handlers (bundled handlers accept/propagate; remote clients forward best-effort) and replaces the orphaning `Promise.race` timeout with deadline-cancellation semantics: timed-out work is cancelled; if an operation already committed observable change, the result is `OUTCOME_UNKNOWN` and audited as such — never "failed" as a substitute for "unknown."

### DR12 — Normalized tool outcomes
- Bundled handlers return `McpToolResult`-shaped values; `McpManager.callTool` wraps handler **resolution** into `{ok:true, result}` **only** for genuine success and preserves `{ok:false, error}` propagations. Outer code (gateway audit, loop circuit) test against a single truth: `result.status: 'ok' | 'error' | 'timeout' | 'unknown'` — forced by a unit test on the wrap path (mcp/index.ts:419-430 today).

---

## 4. Execution contract (precludes "missing entirely" items)

### 4.1 Provider tool-call transcript (blocking M1)
Extend `ChatMessage` + SSE parsing:

```ts
type ChatMessage =
  | { role: 'system'|'user'|'assistant'|'tool'; content: string }
  | { role: 'assistant'; content: string; toolCalls?: AssistantToolCall[] }
// AssistantToolCall = { callId: string; name: string; arguments: string(accumulated) }
  | { role: 'tool'; content: string; toolCallId: string };
```

Parser: accumulate per `index` (duplicate/interleaved indices → structured parse error); flush on validated completion; mixed text+tool responses handled explicitly.

### 4.2 Executable descriptors over the wire
`ToolGateway.searchTools` returns `ToolDescriptor[]`: `{ serverId, tool (namespaced `server.tool` for the model), displayName, schema, sideEffecting, availability }`, disabled tools filtered. The loop passes complete schemas in the request's `tools` param **only** — no schema duplication into the system message; the manifest message carries just names + one-line descriptions for dropped tools.

### 4.3 Durable turn/action state machine
`runtime/src/chat/tool-turns.ts` + a `tool_turns` project-DB table (migration, additive):

- States: `intent → awaiting_approval → executing → awaiting_model → done | failed | denied`.
- Checkpoint at each transition (restart-safe: on runtime start, rehydrate non-terminal turns; an `executing` turn whose tool-committed effects are uncertain resumes as `failed(OUTCOME_UNKNOWN)`, never re-executes a mutation blindly — retry rule: **only `awaiting_model`/`awaiting_approval` turns resume; side-effect executions never replay**).
- Every state transition emits an audit event; terminal states clear `chat.status` frames on the next connect (12).

### 4.4 Concurrency ownership
- Same-session tool execution serialized (a session's side-effect queue is FIFO; parallelism applies only across *distinct* read-only tools in one loop step — and that parallelism is capped at 3 to bound phone resources).
- Immutable turn snapshot: project/workspace resolved once per turn and pinned (a mid-turn `projects.switch` cannot repoint a tool at another project — the bridge already snapshots project context for the request at bridge/index.ts:1388-1391; the turn extends this to tools).
- Global execution limits: ≤3 concurrent tool executions process-wide, ≤1 active model request per session.
- Atomic budget reservation: approval/cost checks plus usage recording are one transactional step at approval time; post-execution ceiling breaches replace the "spend then reject" dead-end with a pre-execution reservation (post-fact spend already committed by the provider cannot be unspent — audit notes it and future reservations are blocked).

### 4.5 Resource bounds (numbers are settings-derived defaults, all unit-enforced)
- Per turn: ≤6 tool executions (M1: read-only), ≤24,000 chars of argument bytes (sum), assistant output cap (stream budget), ≤32 K tool-result text (DR8), spill quota 50 MB/turn-window with retention 24 h + startup cleanup, disk-full → spill disabled + `[spill_failed]` marker (spill helpers made async under the workspace/private dir, never `/tmp`).
- Gateway audit `detail_json` uses an **allowlist** shape (bounded: serverId, tool, argsDigest, decision, reason, cost, workspaceRootKey); nested/redacted key-shaped values (`*_api_key`, `bearer`, `authorization`) are dropped recursively — tests cover nested + text-embedded credentials cases.

### 4.6 Exhaustion semantics
- Loop exhaustion (iterations/deadline) → explicit terminal `failed(LOOP_EXHAUSTED)` message with partial output + last audit reference; never a silent `undefined`.
- Late tool results after a turn terminal → audited as `late_result`, not re-injected.
- Tools disabled mid-park → resumed turn surfaces `TOOL_DISABLED_CIRCUIT` failure honestly; carried `decision_pending` approval records are superseded via their own decision records (an owner "denied later" cannot be overwritten by resume).
- Revoked permissions between decision and execution → expiry-at-execution check (DR4) applies.

---

## 5. Workstreams (resequenced)

### M0 — Foundation (blocking; no autonomous behavior ships before this)
1. `ChatMessage` transcript contract + SSE `tool_calls` parsing with validated-completion gate (§4.1) — **no execution yet**; parser unit tests include truncated/duplicate/interleaved fragments.
2. Gateway authorization hardening (DR3): registration-authoritative classification, call-scoped approvals readiness (server/tool binding), `mcp.call_tool` converged onto the gateway, disabled-tool audit rows.
3. MCP outcome normalization (DR12) + cancellation plumbing (DR11): `signal` through gateway → McpManager → handlers; timeout replaced by bounded cancellation + `OUTCOME_UNKNOWN` truth.
4. `chat.status` frame protocol + Android consumer: `ChatViewModel` handles `tool_running`/`waiting_approval`/`tool_done` and terminal clearing; replay/resync behavior defined (existing resync path extended); amber LED/caret pulse reuse, reduced-motion honored.
5. `ChatMessage`/frames/shared protocol change is a **one PR-gap**: update `shared/types/frames.ts` snapshots and the Kotlin consumer in the same change as the runtime types (never a two-sided silent drift).

### M1 — Narrow autonomous loop (read-only, single provider)
1. **M1a**: tool-free/candidate-skip semantics (DR2) + descriptors (§4.2) + turn state machine (§4.3) + history pagination (DR8) + cancellation in loop.
2. **M1b**: live single-pair verification: ONE provider/model verified through a complete tool round trip (search → result → continuation answer) with the capability added to the runtime catalog store only after the round trip passes. No other provider claims toolCalls until verified individually.
3. **M1c**: enable the loop for read-only `web_search` only (no parallelism, no cache, no custom circuit breaker, no vision, no writes). Everything else in v1's "efficiency" list (E2 parallel calls, E3 dedupe, E8 cache) is **deferred to M1d** — each multiplies failure states; the core transaction ships alone.
4. **M1d** (separate PR): parallel read-only execution (cap 3), de-dupe, per-turn circuit counters, web_fetch/session cache — each behind its own unit test naming the failure state it adds.

### M2 — Tools + custody (split deliverables, independent PRs)
1. **M2a custody first** (DR10): native allowlist + validation + restore path for brave/tavily; `keys.test` extension; runtime secret classification.
2. **M2b**: `web_fetch` bundled tool (DR7 text profile), registered read-only, loop-discoverable; no cache until M1d's framework exists.
3. **M2c**: `image_analysis` (DR7 binary profile + OpenRouter implementation actually verified — availability derives from the verified capability, not "another vision provider configured"); separate PR, may slip independently.
4. **M2d**: Settings UI rows (last, once custody + tools land): Providers screen masked inputs; Tools screen rows for `web_fetch`/`vision`/`file_io` with honest availability probes.

### M3 — File access via `node:fs` host adapter (evaluation-gated)
- Build the bounded `workspaceFs` port (portable) + `read_file`/`list_dir`/`write_file` bundled tools; `write_file` side-effecting through DR4 durable parking.
- Registry-driven `workspaceDir` resolution (DR9); project-type restrictions enforced.
- Native Kotlin mediation scheduled **only** from measured need (M3 exit review decides: does any required op actually need an Android API?). If yes, the corridor design from v1 applies **with the v2 corrections**: descriptor containment, atomic writes, project identity in frames.

### M4 — Bounded semantic memory
- Explicit-LIMIT indexed retrieval (candidate set fixed ≤ 200 rows, deterministic ordering, indexed by recency column); candidates are "bounded retrieval," not "recent-only" — old relevant notes remain reachable via the FTS path.
- Embedding identity = `{model, dim, version}`; vectors from a previous identity are ignored (not deleted).
- Description fix adopted: FTS5 remains the primary (indexed) recall path; the unbounded component is the in-memory semantic scan, which this bounds.

### M5 — Deferred spikes (unchanged: git executor probe, BrowserTunnel wiring)
- Note adopted: browser wrapping requires dispatch wiring beyond `sendAction()` (bridge broadcasts separately, browser/index.ts:73) — a scope fact recorded for M5 planning, not M2 as v1 suggested.

---

## 6. Security review checklist (per-milestone merge gate)

Unchanged from v1 (§6 table) + additions:
| Area | Requirement | Evidence |
|---|---|---|
| Legacy path convergence | `mcp.call_tool` audits through the gateway | bridge diff + audit tests |
| Outcome truth | `{ok:false}` handler propagation preserved through wraps | mcp wrap unit test |
| Cancellation | observable‑side-effect timeout → `OUTCOME_UNKNOWN`, audited | DR11 test |
| DNS/rebinding | validated-IP connection binding; fail-closed DNS | DR7 tests |
| Arg/audit hygiene | allowlisted audit detail; no raw args | §4.5 rule + tests |
| Replay safety | no mutation replay after restart; `OUTCOME_UNKNOWN` never re-executes | state machine test with forced restart |
| Budget atomicity | reservation-before-execution (no spend-then-reject) | §4.4 test |
| Database migrations | additive only; no reseed/deletion | AGENTS §5 |

---

## 7. Efficiency spec (revised, testable)

E1 ≤7 model requests/turn (M1c: ≤4 until tool-complex turns prove out). E2 parallel read-only cap 3 (M1d). E3 de-dupe (M1d). E4 cap/spill unchanged + async spill + quota. E5 whole-request budget (DR8: one accounting rule). E6 ~30 Hz cadence unchanged. E7 circuit counters (M1d). E8 cache TTL 30 min (M1d). E9 `chat.status` union unchanged + terminal clearing on next connect. E10 cancellation reaches tool execution (M0) — the v1 wording ("gateway receives the signal") becomes a tested contract, not an aspiration.

---

## 8. Test plan

Layered per milestone:
- **M0**: parser fault matrix (truncated args, dup indices, mixed text/tool); legacy-path convergence audit tests; wrap-propagation test; cancellation propagation + `OUTCOME_UNKNOWN`; `chat_status` Android consumer test (junction: replay/resync).
- **M1**: capability skip semantics; fragment-lock vs executable-gate; candidate pinning; pagination + whole-request accounting; DR7 full IP-class matrix incl. redirect hops (each hop re-validated); restart rehydration (kill -9 equivalents in test harness, simulated scheduling only).
- **M2**: custody fixure flow (native save-ack, restore failure → fail-closed, never real provider files); `web_fetch` allowlist + policy; vision binary profile caps.
- **M3**: workspace registry resolution; type-laws: traversal (`..`, nested escapes), project-type restrictions (`notes_only`), write approval flow through durable parking (park → decide → resume), no-replay rule under simulated restart.
- **M4**: bounded retrieval with >2,000-note fixture; identity-version ignoring; no regression to note superseding/audit.
- **Emulator (manual)**: M0 status frames; M1c first autonomous search demo; M2d settings flows; M3 write-approval flow inside a project workspace; large-font/narrow/keyboard checks; sends-while-asleep unaffected; no bottom-nav regression.
- **Provider matrix**: live checks only (explicitly not mocked); each provider addition to `toolCalls` capability requires its own round-trip evidence recorded in the capabilities store tests as a fixtures-verified list of which are live-verified.

Budgets referenced: runtime RSS ≤150 MB, cold start ≤3 s, APK <80 MB — measured at M1d and M3 (per AGENTS §7), not asserted.

---

## 9. Milestones & acceptance (re-scoped, no fake day counts)

| Milestone | Ships | Gates |
|---|---|---|
| M0 | Transcript contract, authorization hardening, outcome normalization, cancellation, `chat_status` both sides | Zero autonomous calls; Android+runtime in one PR for shared protocol; audit tests |
| M1a/M1b/M1c/M1d | Narrow read-only loop → live-verified single provider → `web_search` loop → parallelism/cache/circuits | Each its own PR; M1b gate is a live tool round trip; tool-free streams byte-identical |
| M2a/b/c/d | Custody → `web_fetch` → `image_analysis` → Settings UI | Custody before UI; each a separate PR |
| M3 | `workspaceFs` port + file tools (node:fs) | Registry-resolved workspace; parking tested under restart; native-mediation decision recorded (pro/con) at M3 exit review |
| M4 | Bounded semantic retrieval (+ embedding identity) | >2,000-note fixture latency/memory bound; old-note reachability preserved |
| M5 | Spikes (git probe, browser wiring) | Post M1–M4 review only |

Assumption list re-establishing honest estimates (owner-adjustable):
- M0+M1a+M1b+M1c are one coherent "loop can exist" chunk — the largest single change (~2–3 focused PRs; no calendar estimate asserted, tracked in `tracker.md`).
- CI: run per PR update per `docs/ci-validation.md` (runtime+Android changes; Android required when shared/protocol/Kotlin files change).
- No solid "X days" claims: tracker records PR-level progress instead (v1 6–8-day figure was rejected).

---

## 10. Open questions for owner

1. **PRD HTTP allowlist contents for `web_fetch` targets** — interacts directly with DR7; needed before M2b acceptance.
2. **Parking UX**: park-immediately-and-sleep (per PRD default) vs. show-in-chat-until-someone-comes; default assumed park-and-sleep + Asks notification.
3. **M3 direction**: node:fs-first accepted? Any known requirement that already forces native (SAF/document provider)?
4. **Vision provider**: is OpenRouter-with-`openrouter_api_key` acceptable for tool vision, or is a distinct tool key preferred? (DR10 records which.)
5. **Capabilities skip-vs-toolless** for ineligible candidates (§DR2): skip-with-status-note (proposed) vs. toolless-turn-forced.
6. **Budgets**: confirm DR8/E-series defaults (12 K/32 K/8 K/spill 50 MB) as per-agent-configurable ranges.

## 11. Explicit non-goals

Unchanged from v1 §11, plus: no `model_groups` v1 contract changes (capabilities live outside it), no parallelism/caching/circuit code until M1d, no native file corridor before the M3 exit review, and no verification claim about provider tool-call support without a recorded live round trip.
