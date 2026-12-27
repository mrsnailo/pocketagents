# Roadmap — November 2026 (proposed)

Status: proposed 2026-11-12, after an audit of v0.9.2 (`origin/main` 1ad76b5). Nothing here is built yet.
Each release below is one or more PRs with separate commits; UI changes go into
`design/PocketAgents — Mobile UI Prototype.html` first.

## 1. How this was produced

- Three real phone sessions from 2026-11-12 were read (Full-Stack Dev in flavorindex-v2, two
  Freelance & Brand chats in agentic-job-search).
- Three read-only code audits of v0.9.2: agent harness, architecture, UI/UX.
- Two web research passes: connectors and product presentation; agent harness best practice.

Findings marked **[V]** were verified by reading code. **[I]** is inferred. Web research claims that
could not be checked against a primary source are marked **[unverified]**.

## 2. Verdicts

### 2.1 Runtime switch: no

None of the top problems are caused by Node. The runtime runs Node 24.20.0 (digidem/nodejs-mobile,
`scripts/fetch-node-runtime.sh:20-22`), ships as one esbuild bundle and has one npm dependency (`ws`).
Its Node surface is small: `node:sqlite`, `fs`, `crypto`, `http`/`net`, `fetch`, `ws`, one `spawn` for git.

| Option | Assessment |
|---|---|
| Stay on nodejs-mobile | Recommended. Risks: single-maintainer fork; Play's 16 KB page-size requirement applies to `libnode.so` and `libgit.so`; APK is about 67 MB against the 80 MB cap. |
| Bun / Deno | No supported Android embedding library. |
| QuickJS / Hermes | Loses `node:sqlite`, the `ws` server, streaming `fetch`, crypto and `child_process`; the platform layer would be rewritten in Kotlin anyway. |
| Kotlin or Rust rewrite | 40k+ lines of TypeScript and 884 tests to redo, with no user-visible gain. |
| Server runtime | Breaks local-first, the WebView cookie tunnel and Keystore custody. |

Partial hardening instead: extract the turn engine from the socket class (R2), move secret custody to
the Android Keystore (R3), start Node in-process over JNI or make `:agent` a foreground service (R4).
These also make a later runtime swap cheaper.

### 2.2 What is broken today

| # | Finding | Evidence |
|---|---|---|
| 1 | Skills never reach the model. `getProgressiveSkills` and `resolveSkillForChat` have no callers, so even `/skill <name>` does nothing. | `runtime/src/skills/index.ts:246,259` [V] |
| 2 | Scheduled jobs never run an agent. The alarm advances `next_run`, then Android posts "Background run finished". The `schedules` table has no prompt column. | `runtime/src/bridge/index.ts:2588-2594`, `scheduler/index.ts:320-343`, `SupervisorService.kt:707,996` [V] |
| 3 | Every model request has a 30 s hard deadline that also covers stream reads. Long answers are cut off. | `runtime/src/router/client.ts:221`, `bridge/index.ts:3212-3225` [V] |
| 4 | One failure of any kind, including 4xx, opens the circuit for that model. No same-candidate retry, backoff or `Retry-After`. | `runtime/src/router/model-groups.ts:226` [V] |
| 5 | Provider error bodies are replaced with `*`; the owner only sees `MODEL_UNAVAILABLE`. | `client.ts:253`, `bridge/index.ts:3335` [V] |
| 6 | A turn is cancelled when its WebSocket closes, so backgrounding the app kills the turn. | `bridge/index.ts:2775` [V] |
| 7 | MCP OAuth code (PKCE, code exchange) has no callers. The UI says browser sign-in is not available. | `runtime/src/mcp/oauth.ts`, `McpScreens.kt:281` [V] |
| 8 | MCP tokens are encrypted with `sha256(RUNTIME_KEY ?? BRIDGE_TOKEN)`. `RUNTIME_KEY` is never set and the bridge token is stored in plaintext beside the DB and regenerated per supervisor process, so tokens are both weakly protected and lost on restart. | `runtime/src/mcp/index.ts:9-12,271` [V code, I effect] |
| 9 | Context window defaults to 32k for every model; estimates are chars/4 and ignore tool schemas. | `runtime/src/chat/tool-loop.ts:40,291` [V] |
| 10 | Token usage is mostly estimated: the stream stops at `finish_reason`, before the usage chunk. `chat.done` reports `costUsd: 0`. | `client.ts:304`, `bridge/index.ts:3666` [V, provider-dependent] |
| 11 | A second send in the same chat starts a concurrent turn and orphans the first cancel handle. | `bridge/index.ts:2777` [V] |
| 12 | Only browser output is wrapped as untrusted content. MCP and web-search results reach the model unwrapped. | `runtime/src/browser/tools.ts` (`wrapUntrusted`), `policy/index.ts` [V] |
| 13 | Truncated tool results end in `…[truncated N chars]` with no way to read the rest. | `tool-loop.ts:47,203` [V] |
| 14 | All granted tools are sent on every request; there is no tool search for the model. | `bridge/index.ts:3681`, `mcp/index.ts:688` [V] |
| 15 | Thin system prompt: no date, timezone, device, model identity, tool guidance or memory recall. | `bridge/index.ts:2982-2989,3188-3193` [V] |
| 16 | No prompt caching, and the prefix is unstable (compaction note and snapshot elision rewrite history). | [V] |
| 17 | `Bridge` is one class of about 4,500 lines; `handleMessage` is a ~1,600-line if/else over 99 frame types, and the turn takes a `ws` parameter. | `bridge/index.ts:148-4627,2925` [V] |
| 18 | Protocol has no single source of truth: `frames.schema.json` is referenced only from docs; Kotlin hand-parses with 857 `opt*` calls. | [V] |
| 19 | About 15 ViewModels each open their own `BridgeClient`. | `ui/BridgeSupport.kt:26`, `ChatViewModel.kt:193` [V] |
| 20 | Background survival is fragile: no wake lock, no boot receiver, Node is a child of a non-foreground service. | `AndroidManifest.xml:98-118`, `AgentService.kt:108` [V facts, I risk] |

Dead or half-wired modules: steering (`task.steer` always returns `RUN_NOT_ACTIVE`), `loop/index.ts`,
`harness/index.ts`, `handoff/index.ts`, delegation (rows inserted, never executed), embeddings (mock
provider only), `backup/index.ts` (no bridge frame or UI; superseded by the workspace backup in PR #65).

### 2.3 Gaps seen in the 2026-11-12 phone sessions

| Gap | Cause |
|---|---|
| Git agent could not switch to `develop` or `main`, or pull them. | `git_checkout` accepts only local branches (`tools/git/index.ts:280`); a branch held by another chat's worktree fails with `BRANCH_IN_USE` (`:285`, `agent-tools.ts:631`); local `main`/`develop` were never synced with the remote; no tool lists or releases worktrees. |
| Agent said the workspace was empty. | There is no tool to list files; it inferred emptiness from a clean `git_status`. |
| Scrolling and clicking failed on GitHub ("did not move", "could not be scrolled into view"). | GitHub sets `html{scroll-behavior:smooth}`. `scrollBy`/`scrollIntoView` in `pa-act.js` use `behavior:'auto'`, which follows the page CSS, and the script reads the position before the animation moves. |
| "Use freehire mcp" made the agent search the repo for a folder. | MCP tools reach the model under bare names with no server name in the name or description. |
| One browser action hit a locked screen (`NEEDS_BROWSER`). | The phone dimmed mid-task. |

### 2.4 UX findings

- No onboarding. A new user lands on three seeded agents and a "Node" card.
- Composer is text-only: no attachments, voice, slash commands, or model/skill picker (`ui/ChatScreen.kt:633`).
- No message actions (copy, retry, edit, share).
- No connections directory; MCP is URL plus bearer token.
- Runtime jargon in banners: "Can't reach the agent runtime", "Wake the node", "Loopback on this phone".
- No notification when a chat finishes in the background; notification taps do not deep-link.
- Starter chips are hardcoded and shown for every agent, mid-conversation included (`ChatScreen.kt:186,591`).
- Placeholder UI: "Device health" has an empty handler (`NodeScreen.kt:273`); "Run history unavailable".
- Project switching is a small grey line (`HomeScreen.kt:162`); Jobs is reachable only via Home › Node.
- Model setup spans three concepts on two pages (Providers, Model groups, per-agent model).
- Orphaned screens: `ui/HealthScreen.kt`, `ui/UsageScreen.kt`, `SessionSwitcherSheet.kt`.
- 172 hardcoded `fontSize` values; only Usage adapts to tablet width.

Keep as they are: one-sentence activity rows (`ToolActivity.kt`, `GitSentences.kt`), approval copy and
placement, the browser live view (Watch / Take over / Hand back), paused-turn cards with Continue / Stop,
and the trust-building setup copy ("Check and save", "Changes things · always asks").

### 2.5 Connectors research

Every consumer assistant (Grok, ChatGPT, Claude, Gemini, Perplexity, Manus, Genspark) offers a one-tap
directory plus a custom MCP URL, and all run connectors in the vendor's cloud. Grok added Connectors
in May 2026 and scheduled Automations in July 2026.

Paths for an on-device app:

| Path | Notes |
|---|---|
| Official remote MCP with OAuth | Best fit. Notion (`https://mcp.notion.com/mcp`) and Linear (`https://mcp.linear.app/mcp`) accept arbitrary clients. Sentry, Stripe, Asana, Canva, Vercel and others are listed as OAuth with dynamic client registration. Slack accepts only Marketplace or internal apps. The 2026-07-28 MCP spec prefers Client ID Metadata Documents over dynamic registration; support both. |
| Google Workspace | Hosted MCP endpoints are in Developer Preview and need our own Google Cloud OAuth client; Gmail offers drafts but no send. Restricted Gmail scopes need Google verification (cost reports range from $550 to $15k, none official). Unverified apps are capped at 100 users. |
| Aggregators (Zapier, Composio) | Work as a pasted MCP URL or key. User data and tokens pass through a third party, so they need a privacy label. |
| Local Android | Calendar and Contacts content providers work with runtime permissions. Play's Accessibility policy prohibits autonomous action, so that route is out. |

## 3. Plan

### R1 · v0.9.3 — Reliability

Small fixes with large effect. One PR, separate commits.

- Browser: instant scrolling in `scroll()` and `blockReason()` (`pa-act.js`).
- Git: `git_checkout` accepts `origin/X` and creates a tracking branch for the chat (the
  chat's own `pa/...` branch when the name is already in use, so no branch has to be released or
  fast-forwarded behind another chat's back); `git_fetch {branch}` fetches a branch a single-branch
  clone does not have; new `git_list_files {path, depth, glob}`.
- MCP: server name at the start of each tool description.
- Model requests: separate connect and idle timeouts; trip the circuit only on repeated 429/5xx; keep a
  scrubbed provider error code and message; read the stream to `[DONE]` for real usage.
- Per-model context window catalogue.
- One turn per chat at a time.
- Actionable text for `APPROVAL_DENIED`, `AGENT_TOOL_NOT_GRANTED` and `TOOL_DISABLED`.

### R1b · v0.9.4 — Files and workspace on the phone

Requested by the owner on 2026-11-12: browse files and folders, import a folder from phone storage,
delete chat worktrees and sessions. Written from the end user's side: what a person holding only the
phone needs before agent work is useful.

What exists today: the runtime already serves `projects.files.list/get/put` and
`projects.import.finish`, but only the desktop CLI calls them (`pa project import`). The Projects
screen can clone, delete a local project, and merge or discard a chat's branch. There is no file
browser, no Android file or folder picker, no way to delete or rename a chat, and no attachment in
the composer.

Must have:

- **Project file browser.** Projects → project → Files: folders first, size and modified time, search
  by name. Open a file read-only with syntax colouring; Markdown and images rendered. Per file: share,
  save to phone storage, delete. Reuses `projects.files.list/get`.
- **Import from phone storage.** "Add project → From a folder" with the system folder picker
  (`OpenDocumentTree`), and "Add files" inside a project (`OpenMultipleDocuments`). Files are copied
  into the app's project folder: the Node runtime and git cannot work on a storage-picker URI. Same
  exclusions and limits as the CLI import (`.git`, `node_modules`, `.env*`; 50 MB per file). Progress
  and cancel.
- **Export.** Save one file, or the whole project as a zip, to phone storage or the share sheet, so
  work made on the phone can leave it without a git remote.
- **Chats: delete, rename, archive.** Long-press a chat. Delete removes the transcript, its worktree
  and its `pa/...` branch, and names what is lost first ("2 commits not merged"). Bulk "delete chats
  older than…".
- **Worktrees: see and remove.** Per project: each chat's branch, changed-file count, last activity,
  disk size; actions merge, discard, open chat. One button to clear finished and idle ones. The limit
  of five live worktrees is shown instead of surfacing as a tool error.
- **See what a chat changed.** "Changes" on the chat: files changed with a diff per file, then
  keep (merge), discard, or push and open a pull request. This is the review step before trusting
  agent work, and today it needs a desktop.
- **Attach to a message.** Photo, screenshot, file, or a project file by `@name` in the composer.
  Share-sheet target: share text, a link or a file from another app into a chat.

Should have:

- Files the agent produced appear as chips in the answer (open, share, save) instead of a path in
  prose.
- Storage screen: size per project, per worktree, caches and browser data, with clear actions.
- Notification when a long turn finishes or needs an approval, with approve and deny on the
  notification.
- Edit a file in place for small fixes, with the change committed on the chat's branch.
- Undo for delete: chats and discarded branches kept recoverable for 7 days.

Order: file browser and chat delete first (runtime mostly there), then import and export, then the
changes view, then attachments. The design goes into the UI prototype before any Compose work.

### R2 · v0.10 — Harness

Revised 2026-11-13 after reading twelve harnesses and the published guidance; evidence and sources are
in `harness-research-2026-11.md`.

Loop:

- Tool-call errors go back to the model as results that name the fault, echo what was received and
  list the available tools when the name is unknown.
- A response cut off at the output limit does not run its tool calls. Three malformed calls or three
  cut-off responses in a row end the turn.
- A step budget per turn with a warning near the end and a forced final answer at the limit; a nudge
  after three identical calls; empty-response retries; retry delays that honour `retry-after`.
- Synthetic results for tool calls left open by a cancel.

Prompt and context:

- Skills: a `<skills>` listing (name and description, about 100 tokens each, capped at 2% of the
  window) plus a `skill_read` tool; built-in, versioned skills (`browser-operator`, `git-workflow`)
  attached automatically to agents that hold the matching tools, switchable per agent, and a way for
  the user to force one.
- Byte-stable, append-only prefix, proven by a test that request N is a prefix of request N+1. Tools
  sorted and serialised deterministically. Cache breakpoints on the two Anthropic routes only;
  `cached_tokens` logged per call.
- Environment block (date, timezone, device, model) appended as a message once and again only when a
  value changes.
- Memory: one small frozen block of note titles per session; the search tool does the rest.
- Tool results capped when produced, head or tail by tool, with a notice that gives the totals and
  the `read_result` call that continues. No clearing of old results outside compaction.
- Compaction: trigger at window minus max(15%, 16k) from provider-reported usage; prune old tool
  results, keep a recent tail, write a structured summary that later compactions update; re-inject
  the todo list; repair orphaned tool pairs; compact once and retry on a provider overflow error.

Tools:

- Profiles of about 8 always-loaded built-ins. `tool_search` for MCP tools only; matches appear on
  the next call and stay loaded. Caps on MCP description length and on tokens per server.
- Browser: `browser_find {query}` (matches with context lines and refs), scoped snapshots (`from`,
  `around`, `depth`), action results as a one-line verdict with tab, dialog and scroll state, a mark
  on new elements, a bounded delta with full-snapshot fallback, refs only for elements that can be
  hit, and an `href` hint when a link cannot be tapped.
- Browser, web and MCP output labelled as untrusted with a nonce at the tool gateway; one risk source.

Engine and tests:

- Extract a `TurnEngine` out of `Bridge`. Events are written to SQLite first; sockets replay by
  sequence number; orphaned turns resume at start-up.
- Trace table for model and tool I/O. A scripted fake provider for loop tests in CI. A replay suite
  of about 25 tasks built from real failures, three to five trials each, on a strong, a cheap and a
  free model.
- Remove or wire the dead modules listed in §2.2.

### R3 · v0.11 — Connections

- One Keystore-backed secret store for provider, git, MCP and OAuth secrets.
- MCP OAuth end to end: metadata discovery on 401, client registration (CIMD and DCR), refresh with
  expiry, Custom Tabs, the existing `pocketagents://mcp/oauth/callback` deep link.
- Connections page with a directory: Notion and Linear first, then Sentry, Stripe and Asana; GitHub
  (existing); custom MCP URL; Zapier or Composio URL with a privacy label.
- Google: the phone's calendar provider first; Gmail by IMAP with an app password; our own Google
  sign-in only if demand justifies verification.
- The agent suggests a connection when a task needs one.
- Slack last (needs a Marketplace listing).

### R4 · v0.12 — Background agents

- Real scheduled runs: prompt on the schedule, headless turn, result notification, run history, "Run now".
- Boot receiver, partial wake lock while working, Node in-process or `:agent` as a foreground service,
  battery-optimisation prompt.
- "Agent replied" notifications with deep links to the chat or ask.
- Daily-briefing template, share-sheet target, quick-task widget.

Limits that remain: Doze throttles exact alarms to roughly one per 9 minutes per app, OEM task killers
vary, and there is no server-triggered wake without FCM.

### R5 · v0.13 — UX and presentation

- First run: starter agent, a free model or a key, first answer in about a minute. No connect-everything wall.
- Home as an inbox: results, pending approvals, recent chats, templates.
- Composer "+" (file, photo, model, skills), mic, long-press copy and retry.
- Hide "Node" and "runtime": auto-wake and one status (Ready / Working / Paused).
- Merge Providers and Model groups into "Models"; Skills, MCP, built-in tools and Accounts into
  "Connections & abilities".
- Plain words for git: "This chat's changes" (Review · Save to GitHub · Discard).
- Remove orphaned screens and placeholders; type tokens instead of hardcoded sizes.
- Icons across the whole app: one set (Material Symbols Rounded), one weight and optical size per
  context, consistent sizes and touch targets, and a content description on every meaningful icon
  (124 are missing today).
- Settings reviewed page by page and row by row: grouping, order, labels, defaults, empty and error
  states, and which rows can be removed or moved behind "Advanced".

### R6 · Self-setup

Agents propose changes to their own setup; the owner approves every change. Added 2026-11-13.

- **One built-in group, "Self-setup"**, switched per agent in Built-in tools like Memory or Git. Each
  tool asks the owner every time; there is no "always allow". Scheduled and other unattended runs do
  not get these tools.
- `skill_create` / `skill_update`: the agent writes a skill in the Agent Skills format (name up to 64
  characters, description up to 1024, body up to 500 lines) and attaches it to itself. The ask shows
  the full text; an update shows the diff. The skill is text only: nothing in it runs. Settings ›
  Skills marks it "Made by <agent>".
- `mcp_add {name, url, why}`: the agent proposes an MCP server. The ask shows the host prominently and
  warns that it is third-party code. HTTPS only (plain HTTP to the phone itself only in debug builds).
  A server that needs sign-in uses the R3 browser sign-in; its tokens go to the Keystore store. The
  server is attached to that agent and its tools are found with `tool_search`.
- `agent_request_tools {tools, why}`: the agent asks for built-in tools or connections it lacks; the
  owner ticks which to grant and approves in one tap. The R3 connection hint tells the agent it may
  ask for them.
- Jobs: `job_create`, `job_list` (read only) and `job_stop` (the agent's own jobs). A job is work the
  agent does by itself in three modes: **at a time** (once), **recurring** (fixed times or a cron
  interval) and **continuous** (run, wait a delay after the run ends, run again; never overlapping;
  at least 5 minutes). Each job has its task, agent, project, a notify policy (always / when something
  changed or needs the owner / never; failures always notify) and stop conditions (a number of runs,
  an end date, or the agent ending it with `JOB_DONE` when the goal is reached). Each run is an R4
  headless turn with R4's unattended rules and sees a short summary of the previous run. The R4
  scheduler is extended rather than duplicated; Settings › Schedules becomes Jobs.
- Settings › "Changes made by agents": who changed what and when, with Undo for each change.
- Once web, browser, MCP or mail output is in the chat, every self-setup ask warns that the request
  may come from that content.
- Optional, off by default, only if time permits: "Suggest skills after long chats" (proposes, never
  saves).

### Also queued

- Workspace backup, export and import (PR #65).
- Protocol types generated for Kotlin and TypeScript from one schema.
- Correct the architecture docs (random port, Room, WorkManager, boot restart are not in the code).
- 16 KB page-size builds of the native libraries before Play requires them.

## 4. Positioning

"An agent that lives on your phone: your keys, your data, no server." Competing personal-agent apps
either run in the vendor's cloud or act as a remote for a self-hosted gateway that must be paired.
PocketAgents needs neither, keeps tokens on the device and asks before every write.

## 5. Decisions

Decided 2026-11-12: Gmail by app password first; Google sign-in verification only if demand justifies it.

Open:

1. Whether R2's `TurnEngine` extraction should land before the smaller R2 items, since R4 depends on it.
2. Whether an opt-in "escalate to a stronger model after repeated tool-validation failures" setting
   fits the no-workarounds rule.
3. Whether lossless repair of tool-call arguments before validation fits the no-workarounds rule.
4. Whether actions that can leak data need approval once untrusted content is in context.
5. Whether to parse tool calls from text for models without native tool calling (default: no).

## 6. Research caveats

- Competitor mobile details, aggregator pricing and several harness benchmark figures are **[unverified]**.
- APK size and cold-start time were taken from docs, not measured.
- No usage or sentiment data backs the ranking of efficiency features; it is a judgement from how
  prominently vendors and reviewers cover each feature.
