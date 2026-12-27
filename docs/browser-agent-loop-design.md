# Browser agent loop — design (B7)

Status: owner direction 2026-11-09 ("agent only stops when goal is met"; no fixed step caps —
coding and browsing tasks may need far more than 6 tool calls). Retires the M1 per-turn budget
(≤4 model requests / ≤6 executions) for all agents in favour of progress/resource guards (§3.4).

## 1. Goal

From one chat message, an agent with the Browser capability completes a real multi-step browsing
goal: one owner approval for the task, live tool activity in the thread, a browser card the owner
can open, and a final answer rendered as rich Markdown. The turn ends only when the agent reports
the goal met, reports it is blocked, the owner stops it, or a hard safety bound is hit — and in
every case the owner gets a written answer, never a silent stop.

Also: each agent can run on a model group (Fast / Pro) **or a specific provider model**.

Non-goals: live WebView mirroring inside chat; background browsing with the screen off; new
provider integrations.

## 2. Current problems (v0.5.1, verified on emulator)

| Area | Problem |
|---|---|
| Access | No UI attaches the browser to an agent; write tools need an explicit grant nobody can give. |
| Approval | Chat loop raises a generic `tool_call` ask for every `browser_act`/`browser_navigate`, ignoring the approved `browser_task` (contradicts owner decision M47: per-task approval). |
| Identity | Browser handlers receive only `args`; tasks/asks have no `agentId`/`sessionId` → "From unknown agent", no inline ask in the thread. |
| Open | `browser_open` returns `waiting_approval` immediately; the model has no way to wait and burns steps polling. |
| Budget | 4 model requests / 6 executions cannot finish a browsing goal (open + snapshot + 3–10 acts). |
| Stop | Loop ends whenever a round has no tool calls — including "Let me now open…" style non-answers. On exhaustion the owner gets an error, not an answer. |
| UI | Tool rows show raw tool names; no browser card; no "working" line; `chatStatus` is unused. |

## 3. Runtime design

### 3.1 Tool call context
`ToolCallContext = { agentId?: string; sessionId?: string; signal?: AbortSignal }` flows
`ToolGateway.callTool(agentId, serverId, tool, args, opts{sessionId,…})` →
`McpManager.callTool(serverId, tool, args, { signal, agentId, sessionId })` →
bundled handler `(tool, args, ctx)`. Remote MCP clients ignore it. Browser handlers become
`(args, ctx)`; `browser_open` stamps `task.agentId/sessionId` and passes them to `requestApproval`
so the ask is attributed and shows inline in the thread.

### 3.2 Task-scoped approval (owner decision M47)
`ToolGateway.registerApprovalScope(serverId, resolver)`; resolver
`(tool, args, ctx) => approvalId | null`. The chat loop calls `toolGateway.scopedApprovalFor(...)`
**before** the generic side-effect ask; a hit skips the ask and passes that `approvalId`.
Browser resolver: tool ∈ {`browser_navigate`, `browser_act`, `browser_request_takeover`}, task
exists, `status === 'active'`, not expired, `task.agentId === ctx.agentId` → `task.approvalId`.
Commits (`browser_commit`), new domains (`browser_scope`) and downloads still ask (owner decision 3).

### 3.3 Blocking approvals inside a turn
`createBrowserTools` gains an optional `awaitDecision(approvalId, signal) => 'approved'|'rejected'|'expired'|'aborted'`.
When present (chat path):
- `browser_open` waits for the owner, then waits for the first page load (`wait load`, 15 s) and
  returns `Approved · <domains>` plus the first snapshot. Declined → `ok:false, error:REJECTED`.
- `browser_act` commit and `browser_navigate` scope asks wait for the decision and then execute
  (commit) or allow the domain (scope), instead of returning `waiting_approval`.
While waiting, the loop emits `chat.status waiting_approval` (UI: "Waiting for your approval").
Waiting time is not counted against the step budget but is bounded by the approval expiry and the
turn's abort signal.

### 3.4 Loop termination — no step caps (applies to every agent)
Survey of production loops (Claude Agent SDK, Codex CLI, OpenHands, Cline/Roo, browser-use):
none uses a small per-turn tool budget. The loop runs until the model **ends its turn** (a response
with no tool calls). Runaway protection comes from *progress* and *resource* guards, not step counts.
The M1 rule (≤4 model requests / ≤6 executions) is retired for all agents.

The loop stops only for these reasons, and each one produces a visible outcome:

| Stop reason | Trigger | Outcome |
|---|---|---|
| `completed` | Model response with no tool calls | Final answer (normal end) |
| `stuck` | Stuck detector (§3.5) | Turn **pauses**, owner sees why, can Continue |
| `failing` | 3 consecutive tool errors (Cline/Roo, browser-use default 3) | Pauses, asks owner |
| `budget` | Turn token budget reached (default 1.5 M tokens incl. prompt; owner-configurable per agent; cost budget when provider is paid) | Pauses with a progress summary |
| `ceiling` | Runaway backstop: 200 model requests per turn (OpenHands 500, browser-use 100) — not a working limit | Pauses with a progress summary |
| `stopped` | Owner taps Stop (abort signal) | Partial answer kept |
| `error` | Provider failure after fallback | Error with partial output |

**Pause, not fail.** For `stuck|failing|budget|ceiling` the runtime runs one extra request
**without tools** ("Summarise what you did, what you found and what remains") and ends the turn
with `chat.done {status:'paused', stopReason, …}`. The owner's **Continue** (a normal `chat.send`
with `continue:true`) resumes in the same session with full history; counters reset.

Owner waiting time (approvals, takeover) never counts toward any guard.

### 3.5 Stuck detector, context management and completion
1. **Stuck detector** (after OpenHands): over a sliding window of the turn's tool calls, flag
   - the same tool + identical args + identical result 4 times in a row;
   - the same tool + identical args returning an error 3 times;
   - 3 consecutive model responses with text but no tool calls *and* no progress (monologue) — only
     counted after a `continue`;
   - A→B→A→B alternation of identical call/result pairs for 6 steps.
   Polling tools (`browser_wait`) are exempt from the repeat rule (OpenHands issue #762).
2. **Context management** (long runs): keep the system prompt, the user goal and the last 3 tool
   results verbatim. Older browser snapshots are replaced by a one-line stub
   (`[snapshot s12 of news.ycombinator.com elided — 34 elements]`). When estimated prompt tokens pass
   80 % of the model's window (Codex default), compact: summarise older turns into one assistant
   note, keep the last 6 messages.
3. **Operating contract** (system message when tools are offered): work until the goal is fully met;
   act by calling tools, never by announcing; the turn ends when you reply without a tool call, so
   only do that with the final answer — Markdown, findings first, then a short "Steps" list; if you
   cannot proceed, say exactly what blocks you and what the owner can do; close browser tasks when
   finished. No runtime regex "nudges" — termination follows the model's end of turn, as in
   Claude/Codex.
4. **Cleanup**: when the turn ends (any reason except `paused` while a takeover is active), browser
   tasks opened in this turn and still active are closed so the 2-task limit never leaks.
5. **Steering**: the existing `chat.steer` frame stays the way to redirect a running turn.

### 3.6 Model-facing results
Snapshot text is sent once (device already renders the element list; runtime stops appending a
second copy). Long results are capped by the existing `toolResultContent` cap.

### 3.7 Frames (additive, backwards compatible)
- Tool delta payload adds `serverName` and, for browser tools, `browser: { taskId, domain, url?, title? }`.
- New `chat.delta` `blockType: 'browser'`, `delta` JSON `{ taskId, domain, url, title, status: 'waiting'|'active'|'closed', mode }`,
  emitted on approval, after each navigation and on close; persisted as a message block so
  history restores the card.

### 3.8 Per-agent model
Agent `config_json.model = { provider, model } | null` beside `modelGroup`. `chatModelGroup`
resolves: explicit route → agent model (single pinned candidate, then the agent's group as fallback)
→ agent group → `@fast`. Bridge `models.list { provider? }` returns
`{ providers: [{ id, name, keyless, hasKey, models: [{ id, name, free }] , error? }] }` from
provider `/models` endpoints (keyless: opencode, kilo; keyed providers only when a key exists),
cached 10 min. `agents.update` accepts `model`.

## 4. Android design

### 4.1 Agent settings › Capabilities › Built-in tools
New sub-screen (pattern of Skills): rows with switch — Web search, **Browser** ("Reads and acts on
pages; asks before each task"), Git. Switch → `mcp.attach` (all tools of that server) / `mcp.detach`.
State from `mcp.listForAgent`. Global server disabled → switch disabled, label `OFF IN SETTINGS`.
The Capabilities row subtitle shows e.g. "Browser, Web search".

### 4.2 Agent settings › Models
Segmented: Fast · Pro · **Model**. Model opens a bottom sheet listing providers (keyless first,
then providers with a key) and their models with a search field; selection shows as
"kilo · nemotron-3-nano…". Saved through `agents.update`.

### 4.3 Chat
- **Activity rows** (prototype `act`: icon + plain sentence + result) via one mapper:
  `browser_open` "Opened <domain>", `browser_snapshot` "Read <title|domain>", `browser_act` "Clicked “<name>”" /
  "Typed into “<name>”", `browser_navigate` "Went to <path>", `browser_wait` "Waited for the page",
  `browser_close` "Closed the browser", web search "Searched the web", default "Used <tool>".
- **Browsing group**: consecutive browser rows in one agent message collapse into one row
  "Browsed <domain>" · "N steps" with icon `language`; expanding lists the steps.
- **Browser card**: `Block.Browser(taskId, domain, title, status, mode)` with an Open button →
  `NavDestination.Browser(taskId)`.
- **Working line**: while a turn runs, "<Agent> is working · <current step sentence>" with
  `progress_activity` and a step counter ("12 steps"); a **Stop** action aborts the turn. When
  `waiting_approval`, "Waiting for your approval" and the inline ask card.
- **Paused turn**: `chat.done {status:'paused', stopReason}` renders a footer under the summary:
  "Paused — <reason copy>" with **Continue** (sends `chat.send {continue:true}`) and **Stop here**.
  Reason copy: stuck "It was repeating the same step", failing "Several steps failed in a row",
  budget "It reached this turn's token budget", ceiling "It ran for a very long time".
- Final answer: existing `MarkdownContent` (headings, lists, links, code, tables).

## 5. Acceptance

- Unit/integration: ctx threading; scoped approval skip + commit still asks; blocking open;
  50+ tool-call turn completes without any cap; each stop reason (stuck patterns, 3 failures,
  token budget, ceiling) pauses with a tool-less summary and `continue` resumes; snapshot elision
  and compaction; auto-close; per-agent model resolution.
- Emulator, real model (Kilo keyless), Research Scout with Browser on, chat message:
  "Go to Hacker News, find the top 3 stories right now with their points and comment counts, then
  open the comments of the #1 story and summarize the top comment." Pass = one browser approval,
  no per-click asks, live activity rows + browser card, final Markdown answer with the 3 stories and
  the comment summary, task closed afterwards, no crash.

## 6. B8 — Live view, takeover and chat polish (owner request 2026-11-09)

Verified on the emulator after B7: the owner cannot see or touch the agent's page. The task WebView
in `:browser` is never attached to a window (`WebViewExecutor` only measures/lays it out), "Take
over" only flips `task.mode`, `:browser` ignores `task_mode`, and the agent gets `waiting_owner`
with nothing that wakes it on hand-back. Chat polish issues from the same run are listed in §6.4.

### 6.1 Live view = the real page (approved B4 fallback)
- `BrowserActivity` declared with `android:process=":browser"`, launched full screen for a
  `taskId` (from the chat card, the takeover notification, or `pocketagents://browser/<taskId>`).
- The task's existing WebView is **re-parented** into the Activity (no reload, same session and
  cookies). WebViews are created with a `MutableContextWrapper(appContext)`; on attach the base
  context is switched to the Activity (IME, dialogs, autofill work) and back on detach. On
  `onDestroy` the WebView is detached and handed back to `WebViewExecutor` alive.
- Native control strip on top: mode LED + word (`AGENT` amber pulse · `YOU` · `PAUSED`), lock +
  domain, page title, and buttons: **Take over** / **Hand back** (optional note ≤200 chars, bottom
  sheet) and **Stop** (confirm). A one-line "Last step: Clicked “new”" ticker under the strip.
- AGENT mode: a transparent touch-blocking overlay ("Agent is browsing · Take over to use the page");
  the acted element is outlined for 600 ms (existing `pa-act` ref). YOU mode: overlay removed,
  full touch + keyboard. PAUSED (agent asked for help): banner "Research Scout needs you: Log in on
  example.com" + primary **Take over**.
- `:browser` handles `task_mode` (enables/disables input, overlay) and reports `browser.event
  {type:'page', url, title}` on every navigation so the strip, chat card and runtime stay in sync.

### 6.2 Takeover protocol (runtime)
- `browser.mode` from the UI goes through the mode state machine (no raw overwrite).
- `browser_request_takeover {taskId, reason, message}` **blocks** in the turn (owner time, not
  counted by guards; bounded by 15 min + abort) and emits `chat.status waiting_owner`, a
  `browser` card update `status:'needs_you'`, and a notification with the task deep link:
  "<Agent> needs you in the browser — <reason> on <domain>".
- Hand back (`mode:'AGENT', note`) → runtime takes a fresh snapshot and resolves the blocked call
  with `Owner handed back.` + `Owner note: <note>` + the snapshot, so the agent continues in the same
  turn without polling. Owner Stop during takeover → call resolves `REJECTED`, turn continues to a
  final answer.
- Any other browser call while not in AGENT mode keeps returning `waiting_owner` (unchanged).
- The agent can also be taken over without asking (owner taps Take over mid-run): the in-flight
  action finishes, later calls block the same way until hand-back.

### 6.3 Chat during takeover
- Card states: `waiting` (approval) · `active` "Agent is browsing" + **Watch** · `needs_you`
  "Needs you: login" + **Take over** (primary, ask colour) · `owner` "You're in control" + **Open** ·
  `closed` "Visited <domain> · N pages".
- Working line: "Waiting for you in the browser" while `waiting_owner`.

### 6.4 Chat polish from the live run
1. Remove the amber streaming cursor block (`▋`) shown before any text: show nothing while tool
   activity is visible; show the three-dot typing indicator only when the message has neither text
   nor activity yet.
2. The final agent message must keep its activity group and browser card after the turn ends and
   after reload (today they disappear when the answer arrives).
3. Ask cards: human copy — "Research Scout wants to browse news.ycombinator.com" + goal line +
   "15 min" chip; hide raw kind labels (`browser_task`, `browser_navigate`); same in Asks tab and
   notification ("Approve browser_task?" → "Let Research Scout browse news.ycombinator.com?").
4. Card title shows the live page title + path, not only the domain.

### 6.5 Acceptance (emulator, real model)
Local fixture `login.html` served to the emulator (http host allowlisted) or
https://the-internet.herokuapp.com/login: task "Log in and tell me the secure area message" →
agent opens page → detects login (auth wall) → `browser_request_takeover(login)` → notification +
chat card "Needs you: login" → owner taps Take over → real page in BrowserActivity → types
credentials → Hand back with note → agent resumes in the same turn, reads the secure area, final
answer, task closed. Also: Watch shows the live page during an AGENT run; Stop from the strip ends
the task.
