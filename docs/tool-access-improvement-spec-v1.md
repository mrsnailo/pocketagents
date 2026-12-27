# Tool Access & Agent Efficiency — Senior Engineering Spec

Branch: `feature/tool-evaluation`
Inputs reviewed: `docs/tool-capability-evaluation.md`, `docs/tool-host-adapter-requirements.md` (both verified line-by-line against source), AGENTS.md §3/§5, PRD model-group/routing contract, Layout v2 chat contract.

Status: **Draft for owner review**. This doc is evidence-grounded; every claim cites `file:line` verified on this branch (Nov 5 2026).

---

## 1. Executive summary

Both evaluation documents ask the right question ("can we add tools X, Y, Z?") but both **miss the binding constraint**: the chat agent cannot call any tool autonomously today. The entire tool stack (`ToolGateway`, `McpManager`, bundled servers, approvals, audit) is only reachable through **client-driven bridge frames** (`tool_call` at `bridge/index.ts:808`, `mcp.call_tool` at `bridge/index.ts:763-799`) or the `cli_agent` route (`bridge/index.ts:1492-1520`). The normal chat path passes the conversation straight to `router.streamWithFallback` (`bridge/index.ts:1563-1593`), and `router/client.ts:74-103` never sends a `tools` field — the request body is exactly `{ model, messages, stream, temperature, max_tokens }`. There is no tool-schema injection, no `tool_calls` delta parsing, no loop, no `role: 'tool'` message injection.

**Consequence: adding `web_fetch`, `image_analysis`, or file I/O without fixing the loop produces a drawer full of tools that the model never picks up during a conversation.** The efficiency work must therefore ship in this order:

1. **M1 — native tool-calling loop in chat** (the real unlock; largest ROI).
2. **M2 — new read-only bundled tools** (`web_fetch`, `image_analysis`) + key custody.
3. **M3 — workspace file I/O via native host adapter** (needs the reverse-direction frame corridor; do not ship before M1 is green).
4. **M4 — bounded semantic memory** (efficiency, not capability).
5. **M5 — deferred spikes** (git executor, browser tool wrapping), explicitly separated.

Adding tools is worth roughly one engineering week; the loop is where "agent efficiency" is actually won or lost.

---

## 2. Corrections to the two evaluation docs

These must be fixed in the evaluation docs before implementation starts, so no worker builds against a false premise.

| # | Claim in docs | Reality (verified) | Impact |
|---|---|---|---|
| C1 | "`runtime/src/adapters/toolhost/index.ts` — the ToolHost port is imported but does not exist" (`tool-host-adapter-requirements.md:87`) | The port **exists** at `runtime/adapters/toolhost/index.ts` with a full Node implementation (`SandboxToolHost`, `runtime/src/index.ts:29`, `:114-119`): workspace cwd containment + symlink-escape check (`toolhost/index.ts:306-344`), env allowlist (`:70-78`), timeouts (`:162-183`), output caps (`:392-416`), cancel with SIGKILL escalation (`:272-304`). | What's actually missing is the **Android Kotlin implementation** of the port + its on-device selection. The doc's "effort = major feature" estimate is inflated for file I/O; the boundary plumbing exists. |
| C2 | "`isToolSideEffecting` returns `false` (read-only)" for `web_fetch` with no change (`tool-capability-evaluation.md:147`) | `isToolSideEffecting` (`tools/gateway.ts:7-25`) is a name-prefix heuristic; `web_fetch` matches none of the safe prefixes, so it is **side-effecting by default**. Any new tool must be classified explicitly (§4 DR2). | Silent approval-gating of every `web_fetch` call, or worse — someone "fixes" it by weakening the heuristic. |
| C3 | "Browser nav is read-only, no approval" (`tool-host-adapter-requirements.md:48`) | Existing `BrowserTunnel` classifies `navigate` as side-effecting (`browser/index.ts:34`) per PRD §F11. | Contract conflict between docs and code. Spec takes the conservative existing behavior (§4 DR9). |
| C4 | SSRF guard list: `127.0.0.1`, `10.x`, `192.168.x`, `169.254.x` (`tool-capability-evaluation.md:121`) | Missing `172.16.0.0/12`, `0.0.0.0/8`, CGNAT `100.64.0.0/10`, IPv6 loopback/ULA/link-local, IPv4-mapped IPv6 (`::ffff:10.x`), and any statement about **redirects** (native `fetch` follows redirects; the final URL may resolve to a private address). | `fetch("http://[attacker-host]")` → 302 → `http://192.168.1.1/` would bypass the naive guard. §6 specifies the full guard with per-hop revalidation, `redirect: 'manual'`, ≤5 hops. |
| C5 | Puter.js `img2txt` as fallback vision path (`tool-capability-evaluation.md:62`) | Puter.js is a browser SDK loaded via `<script>`; in a single esbuild bundle with dynamic loading/eval prohibited (AGENTS.md §3), it is not integrable, and mobile ToS is unclear. | Dropped. OpenRouter is the sole vision path (`§5` M2). |
| C6 | Doc implies bundled `web-search` server is automatically discoverable (`tool-capability-evaluation.md:23`) | `registerBundledServer` registers **in memory only** (`mcp/index.ts:333-339`). `listToolsForAgent` (`mcp/index.ts:351-382`) filters strictly on `agent_mcp` rows, and nothing on this branch seeds an `mcp_servers` row for `web-search`. If no seed exists on-device, `ToolGateway.searchTools` returns zero tools — there is **no UI surface** for it. | New bundled tools must be seeded idempotently into `mcp_servers` + `agent_mcp` (§4 DR6). Verify the current web-search seed state on-device first. |
| C7 | "Full session history is passed to the model" is never examined | `streamAssistantResponse` selects **all** messages of the session with no cap (`bridge/index.ts:1524-1529`). Adding tool transcripts to context makes this an unbounded phone-memory + cost liability. | §4 DR8: history trim to a bounded context budget is a prerequisite of the loop, not a follow-up. |
| C8 | "Recommended: limit semantic re-rank to last 200 notes" | Correct in spirit; `MockEmbeddingProvider` is confirmed a 16-dim bag-of-words hash (`memory/embeddings.ts:28-54`), and hybrid search performs two full scans (`memory/index.ts:325-347`). No bounding exists today. | Adopted into M4 with concrete bounds. |

---

## 3. Verified current state (evidence base)

- Chat path: single-shot streaming, no tool support — `bridge/index.ts:1475-1618`, `router/client.ts:74-165`.
- Router model-group fallback with circuit breakers and no-failover-after-content — `router/index.ts` (`streamWithFallback`), `AllCandidatesFailedError` (`model-groups.ts:80-90`).
- Tool access from client only — `tool_call` (`bridge/index.ts:808-828`), `mcp.call_tool` (`bridge/index.ts:763-799`).
- Gateway enforcement chain: settings enablement → agent-server attachment → approval (pre-approved `approvalId` + name match) → per-call ceiling → daily cap → execution → audit rows on every decision (`tools/gateway.ts:90-330`).
- Approval model: `ApprovalManager` with `request()` (`browser/index.ts:59-67` shows the `kind`, `policy: 'wake_and_ask'`, `notify` shape; expiry 30 min `bridge/index.ts:93`).
- Bundled-server pattern to copy — `web-search` handler: `runtime/src/index.ts:121-161`; capability-verified provider code with `BRAVE_API_KEY_MISSING` explicit errors.
- ToolHost port + Node implementation: `runtime/adapters/toolhost/index.ts` (C1).
- Hardening utilities already present but unused on this path: `AgentLoopHardening.capResult` / `spillResult` (F26 spill) / `tagData` prompt-injection delimiters / `retry` / `runLoopWithSteering` (`loop/index.ts`).
- Tool settings: `ToolConfig` union + `inferAvailability` (`tools/settings.ts:40-45`, `126-135`); unknown kinds → `'unsupported'`; revision-tracked saves (`:173-205`).
- Memory: FTS5 + mock embeddings + unbounded hybrid scan (`memory/index.ts:207-347`).
- Tool-role placeholder already in `ChatMessage` (`router/client.ts:1-4`) — the loop can use it without a type change.

---

## 4. Design decisions (with rationale)

### DR1 — Provider-native tool calling; no text-tag protocol fallback
Enable tools by sending `tools: [...]` (OpenAI-compatible function calling) and accumulating `delta.tool_calls` (id, name, fragmented JSON arguments).

**Why not prompt-tag parsing ("call tools via JSON blocks")** — cheaper to build, but it is a prompt-injection surface (see AGENTS §5 posture), produces invisible partial-failure modes when the model emits malformed JSON, and diverges from how `cli_agent` adapters already work. All five configured providers are OpenAI-compatible endpoints (`router/client.ts:34-41`) and support `tools` in their compat layer; verify per provider in the capability matrix (DR2/16.1) rather than trusting that all do.

### DR2 — Explicit per-candidate capability flags in the catalog
Add to `ModelCandidate` (`router/model-groups.ts:6-12`):

```ts
supportsToolCalls?: boolean;   // default false → tool-free candidate
supportsVision?: boolean;      // referenced by image_analysis payload routing
```

Runtime owns the catalog (AGENTS: "No user-entered model identifiers"). A candidate without `supportsToolCalls` **renders tools inactive**: the loop runs tool-free (plain completion), identical to today's behavior. This keeps `@fast`/`@reasoning` group semantics intact and lets the model-group validator treat the two new flags as **required-of-candidate, revisioned** fields (shared validator, not UI copies).

### DR3 — Explicit side-effect classification; retire prefix inference for tool registration
Keep `isToolSideEffecting` only as a lint-time fallback for legacy frames. Every newly registered bundled tool carries its classification in the registration record (the gateway already accepts `opts.isSideEffecting` override, `tools/gateway.ts:165`). `web_fetch`, `image_analysis`, `read_file`, `list_dir`, `search_*` → read-only. `write_file`, git mutations, browser mutations → side-effecting (approval + audit through `ToolGateway.callTool`, non-bypassable).

### DR4 — Approval in-loop: bounded pause, fail-closed, wake-aware
When the loop requests a side-effecting tool (or a non pre-authorized one):

1. `ApprovalManager.request({ kind: 'tool_call', policy: 'wake_and_ask', notify: true })` → persists into Asks (`agentId`, `sessionId` recorded — no legacy unknown-ownership rows).
2. The loop **pauses** and emits `chat.status` frame `waiting_approval` (§7 E9) so the chat UI shows the restrained amber LED pulse with an accessible status word — no bouncing dots, Layout v2 contract.
3. Decision arrives via the existing approval decided path; **approved → resume**, **denied/expired/timeout (default 120 s) → the loop fails explicitly with `APPROVAL_REQUIRED`/`APPROVAL_DENIED`**. Partial output + audit trail preserved; no silent empty response (AGENTS §4).
4. **Scheduled/headless runs: no interactive pause.** Requests fail closed immediately; audit row records user choice via `ToolGateway` as today.
5. Pre-authorization is honored: a tool marked pre-approved by the owner never prompts for its allowed scope and is audited as `executed`.

### DR5 — No provider fallback after the loop has produced anything
Today the model-fallback rule is "no new candidate after content emitted" (AGENTS §5, `streamAssistantResponse` only fails over streaming chunks). Under the loop, **anything is content**: a tool call, a tool result, or an assistant fragment. `streamWithFallback` may therefore only switch candidates **before the first tool-call frame of the first model request** in the turn's **first** model request. Once a tool result needs a second model request, a provider failure ends the turn explicitly (`LOOP_PROVIDER_FAILURE`), preserving partial output — never a fabricated continuation.

### DR6 — Idempotent seeding of bundled servers
Startup (runtime `index.ts`) ensures for each builtin server a stable row id (`bundled.web-search`, `bundled.web-fetch`, `bundled.vision`, …) in `mcp_servers` (name/idempotent upsert, `mcp/index.ts:220-263` pattern) and attaches it to seeded built-in agents. Per-agent opt-out remains possible in Settings → Tools (this is the UI's existing enable split). Seed failures must not block runtime start; they surface in Diagnostics.

### DR7 — SSRF guard for all outbound-fetch tools (corrected)
Shared validator at `runtime/src/tools/web-fetch.ts` (used by both `web_fetch` and `image_analysis` where URLs are inputs):

- Scheme allowlist `http`/`https`; reject `file:`, `ftp:`, `javascript:`, `data:`, `blob:`.
- Resolve host, then reject if **any** resolved IP is: loopback v4/v6 (`127.0.0.0/8`, `::1`), IPv4-mapped IPv6 (`::ffff:0:0/96`), RFC1918 (`10/8`, `172.16/12`, `192.168/16`), `0.0.0.0/8`, CGNAT (`100.64/10`), link-local (`169.254/16`, `fe80::/10`), ULA (`fc00::/7`).
- `redirect: 'manual'` with per-hop re-evaluation of destination, ≤ 5 hops.
- `AbortController` deadline (default 15 s), size cap (default 64 KB, truncation notice), content-type allowlist (`text/html`, `text/plain`, `text/markdown`, `application/json`).
- Failure returns **structured errors** (`FETCH_TIMEOUT`, `FETCH_SIZE`, `FETCH_BLOCKED_PRIVATE`, `FETCH_REMOTE_<status>`), never fabricated page text.

### DR8 — Bounded context windows required by the loop
Replace the unbounded history select with a budgeted history builder in `bridge/index.ts`: keep system/project-context messages intact; take newest messages backwards until a character budget (default 12,000 chars, configurable constant, tuned after M1 on-device) is met; never truncate the current user turn. Insertion of a synthetic `[truncated]` notice. This bounds cost and phone memory when tool transcripts inflate sessions.

### DR9 — Deferred / rejected capabilities
- **Git executor**: NOT built into the Node runtime; native Kotlin `ProcessBuilder` adapter is phase M5, **gated behind a capability probe** (does a `git` binary exist on the device/`sh` shim?) returning `unsupported` in Settings when absent. `git` may not exist on-device; the Settings UI must show honest absence (AGENTS §4 "unknown values are honest empty states").
- **Browser automation**: the existing `BrowserTunnel` frames (`bridge/index.ts:1239-1270`) already route actions to an Android-registered handler with approval classification we keep unchanged (C3). M5 only wraps read-only `extract` as a bundled MCP tool; click/fill/navigate/eval remain manual/approval flows. No new WebView-in-` :agent` process effort.
- **Arbitrary shell**: unchanged `backend: 'none'`; `shell_exec` stays `unsupported` (`tools/settings.ts:130`). `SandboxToolHost` remains host=node/dev-test only.
- **Puter.js vision**: rejected (C5).

---

## 5. Workstreams

### M1 — Native tool-calling loop in chat  *(highest value, ships first)*

**Files:** `runtime/src/router/client.ts`, `runtime/src/router/model-groups.ts`, `runtime/src/bridge/index.ts`, `runtime/src/loop/index.ts`, new `runtime/src/chat/tool-loop.ts`.

**5.1 Router client extension** (`router/client.ts`)
- Accept `tools?: OpenAiToolSpec[]` in `StreamClientOptions`; add to body only when non-empty.
- Extend SSE parsing (`parseDataLine`, `:50-64`) to surface `delta.tool_calls` fragments: `{ index, idChunk, nameChunk, argumentsChunk }`. Yield a discriminated union: `content` strings or an assembled `ToolCallRequest { callId, name, arguments }` accumulated per index and flushed on `finish_reason: 'tool_calls'` (or stream end). **Handle incomplete JSON in arguments at stream end** (provider truncation): mark `argumentsMalformed: true` — surface as tool failure result, never as content.
- Preserve all existing guarantees: `[DONE]` handling, CRLF reassembly, 1 MB buffer cap, timeout semantics, reader cancel discipline.

**5.2 Tool manifest selection** (bridge)
At turn start, gather the agent's enabled tools via `ToolGateway.searchTools(agentId)` and page-serialize **definitions only** (`name`, `description`, `inputSchema`) into a system message delimited with `AgentLoopHardening.tagData(..., 'tool_manifest')` — never raw tool results. Cap manifest at 8,000 chars (dropped tools listed by name in the manifest so the model knows what exists but isn't handed schemas). Attach to the OpenAI `tools` parameter only candidates with `supportsToolCalls` (DR2).

**5.3 The loop** (new `chat/tool-loop.ts` — pure, testable)
Reuses `runLoopWithSteering` (`loop/index.ts:35-56`) semantics with a bounded **maxIterations = 6** (chat ergonomics; scheduled jobs may pass 25). Per iteration:
1. Call model (5.1) → yields either assistant mode or tool calls.
2. Each tool call → `ToolGateway.callTool(agentId, serverId, tool, args, { approvalId?, isSideEffecting?, workspaceRoot? })`:
   - read-only, distinct tools → execute **in parallel** (`Promise.all`), bounded by gateway caps;
   - side-effecting → sequential, approval first (DR4);
   - unknown-server errors → inline `error` result to the model (the tool's own failure is data, not a turn failure).
3. Results → capped via `capResult(…, 8000)` (F26 spill: `spillResult` beyond cap with `[spilled: <path>]` notice), wrapped as one injected message per call: `role: 'tool'`, `content: tagData(capResult…, toolName)`, plus a combined audit row from the gateway (it already writes per-decision rows).
4. Tool failure circuit breaker: a tool failing **3 consecutive times within one turn** is dropped from the manifest for the remainder of the turn (audit reason `TOOL_CIRCUIT_OPEN`; the chat sends through it again next turn, fresh session circuit).
5. Final assistant message → streamed to client by the existing `sendDelta` cadence (~30 Hz batching unchanged).

**Efficiency invariants (the "agent efficiency" contract):**
- Turn deadline: default 120 s wall clock across all model requests + tool executions, tied to the chat `AbortController` (`bridge/index.ts:1449-1455`); exceeding → explicit `LOOP_DEADLINE_EXCEEDED` with partial output preserved.
- At most one in-flight model request and no duplicated identical `(tool,args)` call (idempotent de-dupe map).
- Total tool output injected per turn capped at 32,000 chars / 12 results (excess spilled).
- Empty/failed provider stream → existing explicit `MODEL_UNAVAILABLE`/`STREAM_INTERRUPTED` semantics; a tool result must **never** be echoed as the answer placeholder (AGENTS §4).

**5.4 Chat contract additions**
- New frame `chat.status { sessionId, messageId, state: 'tool_running' | 'waiting_approval' | 'tool_done', tool?, tools? }` emitted at loop transitions so the Android chat shows the existing amber LED/caret pulse with a status word. Honours reduced-motion (existing component reused).
- Persistence: user turn and final assistant turn persist as today (`bridge/index.ts:1601-1618`). Tool activity persists **once** as `blocks_json` entries on the assistant message (`type: 'tool_run', tool, args_summary, ok, ms`) — never as separate chat bubbles; audits remain the authoritative record in `audit_log`.
- History reads for the next turn include tool-run block summaries in the bounded window (DR8).

**5.5 Regression protection**
- Tool-free agents and non-`supportsToolCalls` candidates must produce **byte-identical** streams vs. today (unit golden tests).
- `cli_agent` route / `browser.action` paths untouched.
- Fallback rules (DR5) unit-tested including "tool result produced then provider dies".

### M2 — New read-only bundled tools + key custody

**Files:** new `runtime/src/tools/web-fetch.ts`, `runtime/src/tools/image-analysis.ts`; `runtime/src/index.ts` (registrations + seeding DR6); `tools/settings.ts`; Android Settings UI (Providers/Tools screens).

**`web_fetch`** — copy the web-search bundled-server pattern (`runtime/src/index.ts:124-161`):
- args `{ url: string, maxChars?: number }`; output `{ ok, url, finalUrl, content, contentType, truncated, fetchedAt } | { ok:false, error }`.
- DR7 guard; **register as read-only** (DR3).
- Optional per-session bounded cache (`{url → 30 min}`), invalidated on tool settings change; cache hits audited as `web_fetch.cache_hit`.

**`image_analysis`** — args `{ imageUrl, prompt }`:
- Route to an OpenRouter `vision`-candidate model **only** if the payload includes the consumer's image URL context; the vision model id is a runtime-managed constant — no user-entry, catalog-managed.
- Key: `mcpManager.getSecret('openrouter_api_key')` (existing provider key; never logged, never persisted in tool result).
- Missing key → explicit `IMAGE_NOT_SUPPORTED` (not an empty success) — records a Settings nudge without degrading the chat (matches web-search missing-key behavior `runtime/src/index.ts:152-158`).
- Download the image through the same fetch guard (bytes ≤ 5 MB, no URL rewriting other than redirects; bytes handed to the provider body). The private-range SSRF guard (DR7) applies uniformly to image downloads — no exceptions.

**`memory_search`** — no new tool; Settings enablement stays (see M4 for semantic improvements).

**Settings/Keys**
- `tool.web_fetch` and `tool.vision` config kinds + `inferAvailability`:
  - `web_fetch: 'available'` (no key needed), `vision: 'available'` only when `openrouter_api_key` exists or a vision-capable provider is configured; otherwise `'unavailable'` with an honest message.
- Android: Providers screen gains masked Brave/Tavily API key rows (tools-only keys) that **validate access before save** via the existing `keys.test` flow and **never render a stored key**; OpenRouter remains a provider key (existing masked input).
- **No user-entered tool model identifiers anywhere.**

### M3 — Workspace file I/O via native host adapter

**Files:** `runtime/adapters/toolhost/index.ts` (extend port), `runtime/src/bridge/index.ts` (frame routing), new `runtime/src/tools/files.ts`, new Android Kotlin `ToolHostAdapter` service registration in the `:agent` connection.

**Scope decision:** function-level ops (not a shell): `read_file`, `write_file`, `list_dir`. This ships **after** M1 (they are only consumable with a loop).

- Port extension (`ToolHost` gains `fsExec(opts: { op: 'read'|'write'|'list'; relPath; workspaceRootKey: string; dataB64?: string; maxBytes?: number }): Promise<FsResult>`) — deterministic, typed, easily unit-testable against the Node implementation for dev.
- Bridge corridor direction is **inverted** relative to `toolhost.exec`: runtime tool → bridge → **native adapter client** (the Android side that's already connected to the bridge as a WS client with the per-launch token) executes → result frame back. Frames: `toolhost.fs.request { reqId, op, relPath, maxBytes, dataB64? }` → `toolhost.fs.result { reqId, ok, dataB64?, entries?, error? }`. Correlate by `reqId`; the bridge holds at most **4 concurrent** fs requests; timeout 10 s; unanswered → structured `TOOLHOST_FS_TIMEOUT`.
- Native side (`Kotlin`):
  - resolve `relPath` strictly against `filesDir/projects/<projectId>/workspace/` (per-call resolution — no `chdir` analog); reject `..`, absolute paths, symlinks escaping via `canonicalFile.path.startsWith(canonicalWorkspace.path)`, and any path into `project.db`, `global.db`, provider keys, `bridge_auth.json`.
  - caps: read ≤ 1 MB, write ≤ 1 MB after base64 expansion; list ≤ 1,000 entries per call.
  - all ops guard against TOCTOU by re-canonicalizing after open.
- Runtime side: bundled MCP tools (bundled server `files`) delegating to `toolhost.fs`. `read_file`/`list_dir` read-only (DR3); `write_file` side-effecting → approval (DR4) + immutable audit with `workspaceRoot` attr (gateway natively supports it, `tools/gateway.ts:101`).
- Settings: `tool.file_io` kind; `inferAvailability` reflecting whether the device-side adapter registered (`AVAILABILITY.hostProbe` also covers `git` in M5).
- Workspace layout per docs kept verbatim (`tool-host-adapter-requirements.md:52-65`).

### M4 — Bounded semantic memory (efficiency, no API changes)

- Bound the scan: `semanticSearchScored` (`memory/index.ts:276-315`) loads only the **last 200 notes by `updated_at`** (`WHERE superseded_by IS NULL AND updated_at >= ?`), single SQL page; column-limit the embedding JSON in the select.
- Result: bounded latency/memory on phones unaffected; quality honestly flagged in the doc row "Search quality: mock".
- Real embeddings (optional, owner decision, needs new secret + provider agreement — likely groq openai-compat `text-embedding` or OpenRouter): new provider in `embeddings.ts` implementing the existing `EmbeddingProvider` interface (`memory/embeddings.ts:1-4`), dim-migration note required since `note_embeddings.dim` change invalidates all stored vectors — implement as a dim-versioned re-embed job bounded per run; stale-vector rows ignored in search; **never delete/reseed user notes**.

### M5 — Deferred (explicitly out of scope until M1–M3 are green)

- Git: `toolhost.exec` route through a native Kotlin `ProcessBuilder` with strict subcommand allowlist (clone/add/commit/push/pull/status/diff/log), cwd bounded to workspace, outputs capped at 1 MB, mutations approval-gated (fencing as `tool-host-adapter-requirements.md:44`); gated on the binary-presence probe; tracks S11 spike.
- Browser extraction tool wired to `BrowserTunnel.sendAction('extract')` (read-only; classification unchanged).
- Optional later: typing-status follow-ups (jump-to-latest on tool runs), citation formatting pass.

---

## 6. Security review checklist (merge gate for each milestone)

| Area | Requirement | Evidence |
|---|---|---|
| Outbound SSRF | DR7 full matrix incl. redirects (C4) | unit tests `web-fetch.test.ts` with `redirect: 'manual'` cases |
| Keys | never in config JSON, tool results, logs, or audit `detail_json` | grep audit in tests; `tools/gateway.ts:130-140` redacts nothing — **extend `recordAudit` to drop recognized key-shaped fields** (`*_api_key`, `authorization`, `bearer`) |
| Approval | DR4; headless fail-closed; legacy unknown-owner approvals never silently consumed | integration tests |
| Audit | every read-only and mutation records a row | existing + new tool registrations |
| Path containment | M3 TOCTOU re-canonicalization | Kotlin instrumentation test with fixture workspace, never real provider files |
| Injection | tool output inside `tagData` delimiters; negative test: output containing `</data>` or `… manifest` markers is escaped | `tool-loop.test.ts` adversarial fixture (malicious page content from fixture URL) |
| Budgets | turn deadline, output caps, iterations enforced under abort | simulated slow SSE in unit tests |

---

## 7. Efficiency spec (explicit, testable)

E1. Model requests ≤ 7 per turn (1 initial + ≤6 loop iterations); defaults overrideable per agent profile but not per chat send.
E2. Tool executions in parallel only when read-only and server matches; else FIFO side-effect queue.
E3. De-duped identical read-only `(tool,args)` calls within a turn.
E4. `capResult` 8,000 chars; spill beyond it; ≤ 32,000 chars total tool output per turn.
E5. History budget 12,000 chars (DR8), enforced in `streamAssistantResponse` and in loop-continuation builds.
E6. First-token → streaming cadence unchanged (~30 Hz batching preserved).
E7. Session circuit breaker: 3 consecutive failures per tool per turn.
E8. web_fetch session cache TTL 30 min, invalidated on settings change.
E9. `chat.status` frames keep the UI's single typing indicator; no per-tool silos in Layout v2 chat UI.
E10. Loop fully aborts on client disconnect (`ws.once('close')`), aborting in-flight tool execution too (gateway receives the signal).

---

## 8. Test plan

- **Unit (mocked, no network)** — `runtime/test/unit/`:
  - `tool-loop.test.ts`: threaded SSE harness emits `delta.tool_calls`; verify manifest injection, cap/spill, parallel read-only execution, de-dupe, circuit breaker, deadline, DR5 no-fallback-after-tool-result, abort.
  - `web-fetch.test.ts`: SSRF matrix (C4 list incl. IPv6/IPv4-mapped/CGNAT/redirect hops), caps, structured errors, cache.
  - `files.test.ts` (Node-side, simulated host): path traversal (`..`, `…/data/…/../`), symlink escape, caps, approval gate on `write_file`.
  - `settings-ext.test.ts` (Android + runtime): new kinds; revision conflicts; availability probes honest (git missing → `unsupported`).
- **Integration** — `runtime/test/integration/`: gateway chain for loop-driven calls (approval waiting → decided → resumed; denied → fail-closed audit row), audit key redaction.
- **Instrumentation (Android, fixture-based)** — Keystore-adjacent key save validation for new tool keys; workspace file adapter against isolated fixture.
- **Emulator (manual, per AGENTS §7)** — loop visible through chat.status LED pulse with status word; sends-while-asleep unaffected; large-font/narrow-width checks; verify no bottom-nav regression in pushed chat.
- **Benchmark** — cold start + RSS budget check after M1 and M3 (budgets: runtime ≤ 150 MB RSS; cold start ≤ 3 s).

---

## 9. Milestones, effort, and acceptance criteria

| Milestone | Scope | Est. effort | Acceptance |
|---|---|---|---|
| M0 | Corrections (C1-C8) folded into docs; capability flags added to catalog + validator; audit redaction; DR6 seeding | 0.5 d | `npm test` green; validator shows shared-change required for three call sites (settings file, settings UI, runtime) |
| M1 | Tool-calling loop end-to-end, status frames, budgeting, persistence | 2-3 d | loop unit+integration tests; byte-identical tool-free streams; emulator demo: model calls `web_search` and answers from its result on an on-device turn |
| M2 | `web_fetch` + `image_analysis` + Settings/keys | 1-1.5 d | SSRF matrix tests; emulator: Settings masked-key save→validate→use flow; `web_fetch` used by loop |
| M3 | File I/O host adapter corridor + Kotlin fs ops | 2 d | traversal/symlink tests; approval for writes; emulator read/write demo inside a project workspace |
| M4 | Bounded semantic scan; optional real-embedding provider flag | 0.5-1 d | search latency bounded on ≥1,000-note fixture; no regressions in note superseding |
| M5 | Spikes (git probe, browser extract tool) — TBD after M1-M3 review | spike | go/no-go per probe results; separate PRs |

Total to M4: roughly **6-8 focused days**, one PR per milestone, one CI run each per `docs/ci-validation.md` (runtime+Android both in scope since the bundle ships into the APK).

---

## 10. Open questions for the owner

1. **Tool-call prompt radius:** should all built-in agents get DR6 seed attachments by default, or only the chat lead? (Default proposed: all seeded agents, per-agent opt-out.)
2. **Model catalog:** confirm which of the pinned `@fast`/`@reasoning` candidates (`model-groups.ts:48-71`) are verified to support `tools`; the spec presumes they do, but this needs a live provider matrix (cannot be mocked).
3. **Approval pause UX:** default pause timeout of 120 s in chat before failing-closed — acceptable? Alternatives: 300 s, or no-expiry-but-parks-turn (more state to persist).
4. **Real embeddings now, later, or never on-device** (M4 scope-and-privacy tradeoff; requires one new provider agreement).
5. **Budgets:** 120 s turn deadline, 12 K history budget, 8 K cap-result / 32 K total tool output — accept defaults or tune?

## 11. Explicit non-goals

- No shell/`child_process` enablement in portable TS; `SandboxToolHost` stays dev/host-node only.
- No new bottom-nav, bubble, or animation changes; Layout v2 chat contract untouched except the status-word pulse reuse (approved animation).
- No model identifier free-text entry anywhere.
- No change to provider-fallback ordering, `model_groups` v1 contract, or the startup re-apply precedence.
- No merging of legacy `project.db` and per-project databases.
