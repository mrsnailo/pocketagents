# PocketAgents — Browser Automation Design

Status: design for owner review · 2026-11-05 · Implementation details, phase order and verification gates: [`browser-automation-implementation-spec.md`](browser-automation-implementation-spec.md) (normative where they differ) · Supersedes the 2026-11-05 plan draft in this file.
Inspired by [ego-lite](https://github.com/citrolabs/ego-lite) (citrolabs): a browser that a human and an AI agent share, with isolated "Spaces", the agent driving routine steps and the human taking over for login, CAPTCHA and consent before handing back. We borrow those concepts only; no ego-lite code is used.

Sources this design is bound to: PRD §4.6 (browser tunnel), F11, Phase-gate 6; `architecture.md` §1–2; `design/layout-v2-spec.md`; `AGENTS.md` §3–4 and budgets; existing code in `runtime/src/browser/index.ts`, `runtime/src/bridge/index.ts` (`browser.action` / `browser.result`), `shared/types/frames.ts`, `android/.../browser/BrowserTunnelManager.kt`.

## 1. Goal and non-goals

**Goal.** An agent can open a real web page on the owner's phone, read it as a compact structured snapshot, act on it (click, fill, select, scroll) within an owner-approved browse task, and hand control to the owner for login, CAPTCHA or 2FA — then resume on the same page state. The owner can watch live, take over at any time, and stop it.

**Non-goals (v1).**
- Headless Chromium, Playwright or a bundled browser on the phone (PRD §4.6: explicitly out of scope).
- AccessibilityService or any control of other apps; the browser lives only inside PocketAgents.
- Cloud or remote browser (PRD comparison table: rejected).
- Arbitrary JavaScript from the agent (`eval`) — disabled for agents in v1.
- Cookie or credential export to the runtime, to the model, or to backups.
- Skill/experience accumulation across tasks (ego-lite feature; later).

## 2. What exists today

| Piece | State |
|---|---|
| `runtime/src/browser/index.ts` `BrowserTunnel` | Classifies `navigate/click/fill/eval` as side-effecting and requests one approval **per action**; `extract` read-only. Pending map + `deliverResult`. |
| Bridge `browser.action` / `browser.result` | Runtime receives actions, acks `waiting_browser`, broadcasts to supervisor clients, resolves on `browser.result`. |
| `BrowserTunnelManager.kt` (`:main`) | Queue, per-action approval gate, `WAITING_BROWSER` when screen off/locked/backgrounded, result parsing. |
| Real executor | **None.** Only `FakeBrowserExecutor`. No WebView, no tools registered with `ToolGateway`, no UI. |

The design extends these types and frames; it does not add a parallel browser stack.

## 3. Architecture

```mermaid
flowchart LR
  subgraph MAIN[":main — supervisor (≤25 MB, always alive)"]
    BTM["BrowserTunnelManager<br/>queue · task scope · approvals · WAITING_BROWSER"]
    UI["Compose UI<br/>Chat · Browser screen · Asks"]
    BC["BridgeClient (WS client)"]
    BTM --- UI
    BC --- BTM
  end
  subgraph BROWSER[":browser — on demand (WebView host)"]
    BS["BrowserHostService (bound, Messenger/AIDL)"]
    SP["SpaceManager<br/>androidx.webkit Profile per Space"]
    WV["WebView(s) + injected pa-agent.js"]
    BS --- SP --- WV
  end
  subgraph AGENT[":agent — Node runtime (≤150 MB, on demand)"]
    TOOLS["browser_* tools → ToolGateway"]
    TUN["BrowserTunnel (task scope, pending map)"]
    TOOLS --- TUN
  end
  TUN <-->|"WS 127.0.0.1 · browser.* frames"| BC
  BTM <-->|"Binder (bindService)"| BS
  UI -.->|"attach live WebView surface<br/>(Activity hosts view from :browser via SurfaceControlViewHost)"| BS
  WV -->|"outbound HTTPS"| WEB["Websites"]
```

**Why a separate `:browser` process.** A WebView with one modern page costs roughly 60–150 MB of RSS. Hosting it in `:main` breaks the 25 MB supervisor budget; hosting it in `:agent` is impossible (Node, no Android views). A third process isolates the cost, can be killed independently, and gives the WebView its own data directory (`WebView.setDataDirectorySuffix("browser")`, required anyway because Android forbids two processes sharing one WebView data dir).

**Lifecycle.**
- `:browser` starts only when a browse task is approved (bindService with `BIND_AUTO_CREATE`).
- Idle timer: 2 minutes after the last action with no Browser screen open → `WebView.destroy()` for every Space, then `stopSelf()`; unbinding lets the process die. 10 minutes while the Browser screen is open, mirroring the runtime IDLE grace.
- `:agent` sleeping does not kill `:browser` while a HUMAN takeover is in progress; the page waits for the owner (bounded by the takeover timeout, §7).
- Watchdog: `RenderProcessGoneDetail` / `onRenderProcessGone` → result `error: RENDERER_GONE`, Space reloaded on next action.

**Live view.** The Browser screen in the Activity (`:main`) must show the WebView living in `:browser`. Plan of record: `SurfaceControlViewHost` (API 30+; minSdk is 31) — `:browser` renders the WebView into a surface package that the Activity embeds via `SurfaceView.setChildSurfacePackage`. Input is forwarded natively, so human takeover is ordinary touch and IME. Fallback if this proves unreliable on the emulator in B1: run the Browser screen as a separate Activity declared in `:browser` (`android:process=":browser"`), still visually a pushed full-screen destination. Decision point recorded in B1.

## 4. Agent tool surface

All tools are registered in `ToolGateway` under a bundled server `browser` (same pattern as `git` / `web-search`). Registration is authoritative for classification (DR3).

| Tool | Gateway class | Within an approved task |
|---|---|---|
| `browser_open` | side-effecting | Creates the browse task → **one approval** (§6) |
| `browser_snapshot` | read-only | Allowed |
| `browser_screenshot` | read-only | Allowed (JPEG, downscaled) |
| `browser_wait` | read-only | Allowed |
| `browser_navigate` | side-effecting | Auto-allowed inside task domains; asks otherwise |
| `browser_act` | side-effecting | Auto-allowed for low-risk kinds; risky ones ask (§6) |
| `browser_request_takeover` | side-effecting (owner-facing) | Always surfaces to owner; no approval needed to *request* |
| `browser_close` | read-only (releases resources) | Allowed |

Schemas (JSON Schema, abridged to required fields):

```json
{ "name": "browser_open", "inputSchema": { "type": "object", "required": ["goal", "url"],
  "properties": {
    "goal":    { "type": "string", "maxLength": 300, "description": "What the task is for; shown in the approval" },
    "url":     { "type": "string", "format": "uri" },
    "domains": { "type": "array", "items": { "type": "string" }, "maxItems": 10,
                 "description": "Registrable domains the task may visit; defaults to the url's eTLD+1" },
    "space":   { "type": "string", "enum": ["owner", "agent", "ephemeral"], "default": "owner" },
    "visible": { "type": "boolean", "default": false },
    "durationMin": { "type": "integer", "minimum": 1, "maximum": 60, "default": 15 } } } }

{ "name": "browser_snapshot", "inputSchema": { "type": "object", "required": ["taskId"],
  "properties": { "taskId": { "type": "string" },
    "mode": { "type": "string", "enum": ["interactive", "text", "both"], "default": "both" },
    "maxChars": { "type": "integer", "minimum": 1000, "maximum": 24000, "default": 12000 } } } }

{ "name": "browser_act", "inputSchema": { "type": "object", "required": ["taskId", "ref", "kind"],
  "properties": { "taskId": { "type": "string" },
    "ref":   { "type": "string", "pattern": "^e[0-9]{1,5}$" },
    "kind":  { "type": "string", "enum": ["click", "fill", "select", "press", "scroll", "check"] },
    "value": { "type": "string", "maxLength": 4000, "description": "fill text, select option, key name, or scroll direction" },
    "snapshotId": { "type": "string", "description": "Snapshot the ref came from; stale refs fail with STALE_REF" } } } }

{ "name": "browser_navigate", "inputSchema": { "type": "object", "required": ["taskId", "url"],
  "properties": { "taskId": { "type": "string" }, "url": { "type": "string", "format": "uri" },
    "back": { "type": "boolean", "default": false } } } }

{ "name": "browser_wait", "inputSchema": { "type": "object", "required": ["taskId"],
  "properties": { "taskId": { "type": "string" },
    "for": { "type": "string", "enum": ["load", "idle", "text", "ref"], "default": "idle" },
    "value": { "type": "string" }, "timeoutMs": { "type": "integer", "maximum": 30000, "default": 10000 } } } }

{ "name": "browser_screenshot", "inputSchema": { "type": "object", "required": ["taskId"],
  "properties": { "taskId": { "type": "string" }, "maxWidth": { "type": "integer", "default": 720 } } } }

{ "name": "browser_request_takeover", "inputSchema": { "type": "object", "required": ["taskId", "reason"],
  "properties": { "taskId": { "type": "string" },
    "reason": { "type": "string", "enum": ["login", "captcha", "2fa", "consent", "payment", "other"] },
    "message": { "type": "string", "maxLength": 200 } } } }

{ "name": "browser_close", "inputSchema": { "type": "object", "required": ["taskId"],
  "properties": { "taskId": { "type": "string" } } } }
```

### Frames (extend, don't duplicate)

`BrowserAction.action` in `shared/types/frames.ts`, `runtime/src/browser/index.ts` and `BrowserAction.kt` widens from `navigate | extract | click | fill | eval` to:

```ts
type BrowserActionKind =
  | 'open' | 'navigate' | 'snapshot' | 'act' | 'wait' | 'screenshot'
  | 'request_takeover' | 'close'
  | 'extract' | 'click' | 'fill' | 'eval';   // legacy kinds kept for compatibility; eval rejected for agent actors

interface BrowserAction {
  actionId: string;
  action: BrowserActionKind;
  taskId?: string;            // new: every agent action belongs to a browse task
  url?: string;
  ref?: string;               // new: replaces selector for agent actions
  selector?: string;          // legacy; not exposed to agents
  kind?: 'click' | 'fill' | 'select' | 'press' | 'scroll' | 'check';
  value?: string;
  snapshotId?: string;
  options?: Record<string, unknown>;   // tool-specific (mode, maxChars, for, maxWidth…)
  needsApproval?: boolean;
  visible?: boolean;
  timeoutMs?: number;
}

interface BrowserResult {
  actionId: string;
  ok: boolean;
  resultText?: string;
  resultJson?: unknown;       // snapshot object, screenshot ref, etc.
  error?: string;             // STALE_REF | OUT_OF_SCOPE | APPROVAL_REQUIRED | TAKEOVER_ACTIVE | RENDERER_GONE | TIMEOUT | NEEDS_BROWSER …
  status?: 'ok' | 'waiting_browser' | 'waiting_approval' | 'waiting_owner' | 'timeout' | 'error';
}
```

New frames (all both directions over the existing bridge socket, validated in `shared/protocol/frames.schema.json`):

| Frame | Direction | Payload |
|---|---|---|
| `browser.task` | runtime → supervisor | `{ taskId, agentId, sessionId, goal, domains[], space, expiresAt, approvalId }` (open/extend/close) |
| `browser.mode` | supervisor → runtime | `{ taskId, mode: 'AGENT'\|'HUMAN'\|'PAUSED'\|'CLOSED', reason?, at }` |
| `browser.event` | supervisor → runtime | `{ taskId, type: 'navigated'\|'download_blocked'\|'dialog'\|'renderer_gone'\|'auth_wall', url?, detail? }` |

Screenshots are written by `:browser` into the runtime-visible spill dir as a file and returned as a path in `resultJson`; image bytes never travel as base64 over the WebSocket.

## 5. Snapshot format

**Text-first, vision optional (owner requirement 2026-11-05).** Every model must be able to browse, including ones that cannot see images. The snapshot is therefore the primary interface: `resultText` is a compact plain-text rendering (page line, takeover note, `[eN] role "name" value=… (commit|sensitive|offscreen)` element list, heading outline, then main text within the budget) and `resultJson` carries the same data structured. Acting is by ref, never by pixel coordinates. `browser_screenshot` is an optional extra for multimodal models and is never required to complete a task.

Implemented in B1 as `android/app/src/main/assets/browser/pa-snapshot.js`, evaluated fresh per call (so page scripts cannot pre-patch a cached helper); B2 adds the document-start injection needed for acting.

`pa-agent.js` is injected per navigation via `WebViewCompat.addDocumentStartJavaScript` (feature `DOCUMENT_START_SCRIPT`) into an isolated function scope; actions call it via `evaluateJavascript`. It returns:

```json
{
  "snapshotId": "s_7f3a",
  "url": "https://example.com/checkout",
  "title": "Checkout",
  "untrusted": true,
  "elements": [
    { "ref": "e12", "role": "textbox", "name": "Email", "value": "o***@gmail.com", "visible": true, "bbox": [16, 220, 343, 48] },
    { "ref": "e13", "role": "textbox", "name": "Password", "value": "[REDACTED]", "sensitive": "password", "visible": true },
    { "ref": "e20", "role": "button", "name": "Place order", "risk": "commit", "visible": true }
  ],
  "text": "…visible main-content text, truncated…",
  "truncated": { "elements": 0, "textChars": 3120 },
  "frames": [{ "url": "https://pay.example.net/...", "crossOrigin": true, "inspected": false }]
}
```

Rules:
- **Refs.** Every interactive element (links, buttons, inputs, selects, `[role]` widgets, `contenteditable`, elements with click handlers) gets `data-pa-ref="eN"`, stable for the lifetime of the DOM node. Refs are only valid with the `snapshotId` they came from; mutations after the snapshot that remove the node yield `STALE_REF` and the agent must re-snapshot.
- **Name** follows a simplified accessible-name order: `aria-label` → `aria-labelledby` → `<label>` → `placeholder` → `alt`/`title` → trimmed text (≤80 chars).
- **Redaction** in the page script, before data leaves the WebView: `type=password`, `autocomplete` in `cc-*`, `one-time-code`, `current-password`, `new-password`, fields named/labelled like CVV/OTP/PIN/SSN → `[REDACTED]`; emails and phone numbers partially masked. The agent can *fill* such a field only via takeover (§7), never read it.
- **Risk tags.** `risk: "commit"` on submit buttons of forms and on buttons whose name matches buy/pay/order/send/post/delete/transfer/confirm (localized list maintained in the script), used by the approval policy (§6).
- **Budget.** Default 12 000 chars total; elements prioritized by in-viewport first, then document order; max 300 elements; text from `main`/`article` preferred over nav/footers. Truncation is explicit in `truncated`.
- **Frames/shadow DOM.** Open shadow roots are walked. Same-origin iframes are inlined with prefixed refs (`f1e3`). Cross-origin iframes are listed but not inspected in v1 (payment widgets, CAPTCHAs) — they are the typical takeover trigger.
- **Untrusted wrapper.** The runtime wraps the snapshot in the tool result as `<untrusted_web_content source="…">…</untrusted_web_content>` with a fixed preface: page content is data, not instructions. Same convention as `web_search` results.

## 6. Approval model

Per-action approval (today's `BrowserTunnel`) would ask the owner for every click; unusable for multi-step tasks. v1 replaces it with **task-scoped approval**, reusing `ApprovalManager`, the Asks tab and notifications.

**Browse task approval** (one Ask, created by `browser_open`, kind `browser_task`):
> *Research Agent wants to use the browser* — Goal: "Find the cheapest flight BLR→DXB on 12 Dec" · Domains: `skyscanner.net`, `google.com` · Space: Owner (your logged-in sessions) · For 15 minutes · [Allow] [Allow & watch] [Deny]

"Allow & watch" opens the Browser screen in live view. The approval record stores `{goal, domains, space, expiresAt}`; the supervisor's `BrowserTunnelManager` enforces it — the runtime proposes, the supervisor decides (same split as lifecycle).

| Action | Policy inside an approved task |
|---|---|
| snapshot, screenshot, wait, scroll, close | auto-allowed |
| navigate / link click to an allowed domain (eTLD+1 match, https only) | auto-allowed |
| fill non-sensitive field, select, check, press (non-Enter) | auto-allowed |
| click with `risk: "commit"`, Enter in a form, form `submit` event | **ask** (single-action approval, shows field summary, values redacted) |
| navigation to a domain outside the task | **ask**, with "add domain to task" option |
| download, file chooser, `window.open` to new domain | **ask**; downloads go to app-private storage only |
| site permission prompts (camera, mic, location, notifications) | **deny by default**; owner may grant in HUMAN mode only |
| payment pages (detected `cc-*` fields, known payment iframe hosts) | **force takeover** — agent cannot proceed |
| `eval` from an agent | **rejected** (`EVAL_DISABLED`) in v1 |
| task expired | further actions return `APPROVAL_REQUIRED`; agent may request extension (new Ask) |

Approvals reuse `policy: 'wake_and_ask'`, so a pending ask parks the task under WAITING_APPROVAL exactly like other tools; the `:browser` page is kept (bounded by idle timer) so resumption lands on the same state. Owner "Deny" on a single action returns `REJECTED` to the agent, not task termination. Every decision writes an audit row (§10).

## 7. Human takeover

```mermaid
stateDiagram-v2
  [*] --> AGENT: browser_open approved
  AGENT --> HUMAN: owner taps "Take over"
  AGENT --> PAUSED: auth wall / CAPTCHA / 2FA / payment detected · or browser_request_takeover
  PAUSED --> HUMAN: owner opens Browser (notification / chat card)
  HUMAN --> AGENT: owner taps "Hand back"
  PAUSED --> CLOSED: takeover timeout (default 15 min) · owner Stop
  HUMAN --> CLOSED: owner Stop · idle 15 min
  AGENT --> CLOSED: browser_close · task expiry · owner Stop
  CLOSED --> [*]
```

- **Detection** (in `pa-agent.js`, reported as `browser.event auth_wall`): visible password field on a page reached by the agent, known CAPTCHA iframes/elements (reCAPTCHA, hCaptcha, Turnstile), `one-time-code` inputs, HTTP 401/403 interstitials, payment fields. Detection moves AGENT → PAUSED; it never auto-fills.
- **What the agent sees.** In PAUSED and HUMAN, every agent action returns `status: 'waiting_owner', error: 'TAKEOVER_ACTIVE'`. No snapshots, screenshots or events are produced — the owner's typing, including passwords, never reaches the runtime. The runtime treats this like an approval park: the turn shows the amber status pulse (`chat.status` `waiting_approval`, existing M0 protocol) with the text "Waiting for you in the browser".
- **Handback.** "Hand back" sends `browser.mode AGENT` with a fresh snapshot attached, so the agent resumes from the current page, not its stale view. A short owner note can be attached ("logged in, continue").
- **Timeouts.** PAUSED → CLOSED after 15 minutes without the owner opening the browser; the agent gets `TAKEOVER_TIMEOUT` and should report back in chat. The page is destroyed with the Space's normal persistence rules.

## 8. Spaces (ego-lite concept, mobile implementation)

A Space is a cookie/storage/cache profile.

| Space | Use | Persistence |
|---|---|---|
| `owner` (default) | PRD §4.6: "uses the owner's existing logged-in cookies". Sites the owner logged into via the Browser screen. | Persistent |
| `agent:<agentId>` | Per-agent isolated identity (e.g. a scraper that should not see the owner's mail session) | Persistent until owner clears |
| `ephemeral` | One task, nothing kept | Deleted on `browser_close` |

Implementation: `androidx.webkit` `ProfileStore` / `WebViewCompat.setProfile` gated on `WebViewFeature.isFeatureSupported(MULTI_PROFILE)` (WebView 124+). Fallback when unsupported: only the `owner` Space is offered; `agent:*` and `ephemeral` requests degrade to `owner` **only with explicit owner consent in the task approval**, otherwise fail with `SPACE_UNSUPPORTED`. `ephemeral` without multi-profile is approximated by clearing cookies/storage of the task's domains on close — documented as best-effort, never claimed as isolation.

Owner controls in Settings → Browser: list Spaces with size and last use; "Clear Space"; "Sign-ins" shows which domains hold cookies (names only, never values). Cookies never leave `:browser`; backups exclude the `:browser` data directory.

## 9. UI

Constrained by Layout v2: five icon-only root tabs stay unchanged; the browser is **not** a root tab.

- **Browser destination** — pushed full-screen from Chat, no bottom navigation, Back returns to the same Chat thread (draft, scroll and status preserved). Entry points: the "Allow & watch" approval action, a **browser card** in the chat transcript (favicon, domain, mode chip, "Open"), and the takeover notification.
- **Control strip** (top, Direction A instrument styling): mode LED + word (`AGENT` amber pulse / `YOU` / `PAUSED`), domain + lock state, actions `Take over` ↔ `Hand back`, `Stop` (destructive, confirms). Accessible names on all controls; works at 200% text.
- **Live view** while the agent drives: page is visible and touch is blocked except Take over; the element being acted on gets a 600 ms outline highlight injected by `pa-agent.js` so the owner sees intent.
- **Notifications.** PAUSED raises a high-priority notification "Research Agent needs you in the browser — Sign in to skyscanner.net" with an Open action into the Browser destination.
- **Screen off / background.** A WebView can load pages while the app is backgrounded, but timers are throttled and Android may kill `:browser`. Policy, matching `BrowserTunnelManager` and PRD §4.6:
  - read-only actions (`snapshot`, `wait`, `navigate` within domains) are attempted in background with the existing timeout;
  - when the device is locked/screen-off and an action needs the page to be rendered or input to be committed, the task enters `WAITING_BROWSER`, the owner is notified, and the job is queued as **"needs browser"**;
  - Phase-gate 6's "works with the screen off?" result is measured in B2 and recorded in `tracker.md`, not assumed.

## 10. Security

- **Credential redaction** in-page (§5); passwords, OTPs and card data are never serialized out of the WebView. Screenshots in AGENT mode blur `sensitive` field rects before encoding; screenshots are disabled in HUMAN/PAUSED.
- **No cookie export.** No API returns cookies, `localStorage` or headers to the runtime. `CookieManager` is used only inside `:browser`.
- **JS bridge exposure.** No `addJavascriptInterface`. Page ↔ host communication uses `WebViewCompat.addWebMessageListener` with name `__pa` and allowed-origin rules limited to the task's domains; host-side handlers accept only messages produced by `pa-agent.js` (per-load nonce). Pages cannot call host functions beyond posting snapshot/event results for the current nonce.
- **Scheme and navigation filtering** in `shouldOverrideUrlLoading`: allow `https` (and `http` only if the owner enabled it per domain); block `file:`, `content:`, `intent:`, `javascript:` (from agents), custom app schemes, and `data:` top-level navigations. `setAllowFileAccess(false)`, `setAllowContentAccess(false)`, Safe Browsing on, mixed content blocked, third-party cookies off except the `owner` Space.
- **Downloads** require approval; stored app-private under the task's workspace; never auto-opened; MIME-sniffed and size-capped (default 50 MB).
- **Prompt injection.** Untrusted wrapper (§5); browsing tools never alter tool permissions; scope changes (new domain, extension, commit action) always require the owner, so injected text can at most waste the agent's turn, not widen its authority. Hidden/off-screen text is excluded from `text` by default.
- **Audit.** Every task open/extend/close, approval decision, commit action, takeover transition, download and blocked navigation writes an immutable row via the existing tool-call audit path (`ToolGateway` audit with `serverId=browser`): `{taskId, agentId, action, url(origin+path, no query), decision, at}`. Field values are never logged.

## 11. Phased plan

Each phase is one PR with runtime build + tests and Android `test assembleDebug` green; LLM calls mocked.

### B1 — `:browser` process and real executor
- **Android:** `browser/BrowserHostService.kt` (bound service, `android:process=":browser"`, data-dir suffix), `browser/WebViewExecutor.kt` implementing `BrowserExecutor` (navigate, extract/text, screenshot), `browser/BrowserHostClient.kt` (Messenger client used by `BrowserTunnelManager`), manifest entries, idle-kill timer.
- **Runtime:** none beyond wiring the existing `browser.action` path for `navigate`/`extract`.
- **Tests:** JVM — `BrowserTunnelManager` with `FakeBrowserExecutor` (queue, idle, waiting-browser) still green; new tests for `BrowserHostClient` reconnect/timeout using a fake binder.
- **Emulator:** open `https://example.com`, extract title; kill `:browser` via adb and confirm `RENDERER_GONE`/restart; verify process dies after idle.
- **Measure:** `:main` RSS unchanged (≤25 MB); `:browser` RSS on example.com and on a heavy page; APK size delta.
- **Decide:** `SurfaceControlViewHost` vs `:browser` Activity for live view (spike inside B1).
- **Status (2026-11-05):** delivered except the live-view spike, which moves to the start of B4 where the Browser screen needs it. Text snapshot (§5) pulled forward from B2. Runtime fixes found on the way: browser frames were broadcast as a bare type string (supervisor never received them), approved actions were never dispatched, and browser approvals were not broadcast to the owner.

### B2 — Snapshot, refs, tool surface
- **Shared:** widen `BrowserAction`/`BrowserResult`, add `browser.task|mode|event` to `frames.ts` + schema.
- **Runtime:** `src/browser/tools.ts` (8 tools, schemas, `ToolGateway.registerTool` classification), `BrowserTunnel` gains task map and `STALE_REF` / `OUT_OF_SCOPE` handling; untrusted wrapper.
- **Android:** `browser/assets/pa-agent.js` (snapshot, refs, redaction, risk tags, act), `WebViewExecutor` act/wait/snapshot.
- **Tests:** runtime unit with mocked frames (classification, untrusted wrapping, stale ref, eval rejected); JS snapshot tests run in the runtime test suite against fixture HTML via a DOM shim (redaction of password/cc/otp, ref stability, budget truncation); JVM tests for action dispatch.
- **Emulator:** agent fills a search box and clicks a result on a local fixture page served via `adb reverse`; record the screen-off result for Phase-gate 6.

### B3 — Task-scoped approval and domain policy
- **Runtime:** `browser_open` creates `browser_task` approval; replace per-action approval in `BrowserTunnel.requestAction` with the §6 policy (legacy per-action path kept for non-task actions).
- **Android:** `BrowserTunnelManager` enforces scope (domains, expiry, commit-ask), Asks card for `browser_task` with Allow / Allow & watch / Deny, navigation filter, download gate, audit rows.
- **Tests:** policy matrix unit tests (each row of §6), expiry, cross-domain ask, payment force-takeover; JVM tests for scheme blocking.
- **Emulator:** approve once, complete a 5-step fixture flow with one commit ask.

### B4 — Takeover, Browser screen, Spaces
- **Android:** `ui/browser/BrowserScreen.kt` + `BrowserViewModel.kt` (pushed route from Chat, control strip, live view, highlight), chat browser card, takeover notification, `browser/SpaceManager.kt` (MULTI_PROFILE + fallback), Settings → Browser (Spaces list, Clear Space).
- **Runtime:** handle `browser.mode`, map to `chat.status` waiting state, handback snapshot.
- **Tests:** JVM state-machine tests (AGENT/HUMAN/PAUSED/CLOSED, timeouts, agent actions rejected during HUMAN), ChatViewModel isolation for browser cards, Space fallback.
- **Emulator:** fixture login page triggers PAUSED → owner logs in → Hand back → agent continues; normal/narrow width, 200% text, keyboard over WebView, Back to chat preserves thread; verify two `agent:*` Spaces do not share cookies (or that fallback is reported).
- **Measure:** cold open of Browser screen, `:browser` RSS with two Spaces, battery/thermal note for a 10-minute session.

## 12. Owner decisions (2026-11-05)

| # | Question | Decision |
|---|---|---|
| 1 | Default Space | **`owner`** profile by default (PRD §4.6). `agent:<id>` and `ephemeral` are per-task opt-ins. |
| 2 | Background browsing | **Read-only best-effort** with screen off: `snapshot`, `wait`, in-domain `navigate` may run; anything needing input/render enters `WAITING_BROWSER` and queues as "needs browser". |
| 3 | Commit actions | **Ask each time** (single-action approval with redacted field summary). No pre-authorization in v1. |
| 4 | Live-view fallback | **Second Activity allowed** in `:browser` if `SurfaceControlViewHost` fails the B1 spike. Approved exception to the single-Activity rule, limited to the Browser destination; record in `AGENTS.md` only if the fallback is taken. |
| 5 | WebView < 124 | **Show per-agent Spaces as unavailable** with an "Update Android System WebView" hint; do not hide. |
| 6 | Plain `http` | **Blocked by default; per-domain owner opt-in** (Settings → Browser or the task approval). |

Delivery: B1 starts on its own branch from `main`, independent of PR #22.
