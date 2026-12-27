# Changelog

All notable changes to PocketAgents are documented in this file.

## [v0.11.0] - 2026-11-13

### Highlights
- **Agents run on a schedule.** Give an agent a prompt and a time; it runs in the background with the app closed, survives a reboot and notifies you when it replies. Changes that need your approval arrive as a notification with Approve and Reject, and are refused if nobody answers. Settings › Schedules has run history, Run now and a daily-briefing template; a home-screen widget starts a new task (#106, #108, #109, #110).
- **Connections.** Settings › Connections lists apps to connect (Notion, Linear, Sentry, Stripe, Asana, GitHub or any MCP address) and signs in through the browser. The phone's own calendar and mail by app password (Gmail preset) are built in; adding events and sending mail always ask first. When a task needs a connection the agent lacks, it says where to add it. All keys and passwords now live in one store locked by the phone's Keystore (#92, #95, #96, #98).
- **Files on the phone.** Browse a project's files, import from phone storage, export a project as a zip, attach files and photos to a message, and share links or files into a chat from other apps. Chats can be renamed, archived and deleted, and are named from their first exchange (#87, #88, #89, #93).
- **See and keep a chat's changes.** "This chat's changes" shows what an agent edited, with Keep, Save to GitHub and Discard; a Worktrees screen lists every chat's workspace (#90, #105).
- **A simpler app.** Home is an inbox of results, things to start and work in progress. One status (Ready, Working, Paused) replaces Node and runtime controls. Settings has three pages: Models, Connections & abilities, Advanced. The composer can pick a model or a skill for one message, take dictation, and answers have Copy and Retry. First run asks one question and answers with a free model (#107, #111, #112, #113, #114).
- **Turns survive.** A turn keeps running if the app's connection drops, and a turn cut off by the app being killed resumes when it comes back (#102).

### Improved
- The browser tools search a page, read one part of it and report only what an action changed, so pages cost far fewer tokens (#94).
- Agents recover from malformed, cut-off and repeated tool calls instead of stalling; empty answers are retried and providers' retry-after is honoured (#91).
- Prompts stay byte-stable between turns so providers can cache them; long chats are compacted with a structured summary that later compactions update (#97).
- Large tool results are cut with a note on how to read the rest; web, browser and MCP output is labelled as untrusted; MCP tools are found on demand instead of all being loaded (#99).
- `pa session trace` shows each model and tool call with token and cache counts (#100).
- One icon set across the app, with a label on every button for screen readers; text sizes follow one type scale (#101, #104).

### Fixed
- Settings › Skills stayed on "Loading skills…" (#111).
- Removed screens and placeholders that led nowhere, and unused runtime modules (#101, #103).

## [v0.10.0] - 2026-11-13

### Highlights
- **Back up and restore your workspace.** Settings › Backup & restore saves projects, chats, memory, agents and settings to one file, and brings them back on this phone or another. Provider keys travel only if you choose, locked with a passphrase. Restore can add to what is on the phone or replace it, and Replace can be undone. From a computer: `pa workspace export`, `import`, `undo` and `status` (#65).
- **Long answers finish.** An answer is no longer cut off after a fixed time; the app waits as long as the model keeps writing (#84).
- **Big-context models use their room.** Each turn is planned with the context size of the model that serves it, so large models are not summarized as if they were small (#84).
- **Agents work with more of a repository.** Git tools can open a branch that exists only on GitHub, fetch a single branch and list a project's files (#84).

### Fixed
- One rate limit or timeout paused a provider for minutes; it now takes repeated failures. A rejected key or a missing model still pauses it at once (#84).
- A failed turn said only that no model was available; it now shows each provider's own reason, and the message uses the full width of the chat (#84).
- Sending a second message while the agent was working could start a second turn in the same chat (#84).
- After a declined approval, or a tool that is switched off or not allowed for the agent, the agent repeated the call; it is now told what the refusal means (#84).
- Scrolling did nothing on pages that use smooth scrolling (#84).
- Tools from different connections looked alike to the agent; each now names its connection (#84).

## [v0.9.2] - 2026-11-11

### Highlights
- **Chats keep their memory.** A conversation stays in the project it belongs to, so the agent always sees its earlier messages. Long chats are summarized once and the summary is kept, so the model remembers early facts; "Compact chat" in the chat menu (or `pa chat --compact`) does it on demand (#81).
- **Agents can remember things.** New Memory tools save and search notes in the chat's own project; they show in the Memory tab. Switch Memory on per agent under Built-in tools (#81).
- **Agents work with your GitHub repos.** Git tools can list and set a project's remote (setting it asks first) and list the repositories the PocketAgents GitHub app can use. `pa project import` keeps the folder's `origin`. Settings › Accounts › Choose repositories opens GitHub to give the app more repositories (#81).

### Fixed
- Opening a chat after switching project made an empty copy of it in the other project, so the agent lost its history and saved files in the wrong project (#81).
- A message could be sent twice after a reconnect, and the agent answered twice (#81).
- Browser steps could hang for 30 seconds on a locked phone or a page that stopped answering; every step now answers in time and says whether it may have run. After a form is submitted the agent is told not to submit again (#81).
- The commit approval showed an empty file list (#81).
- A GitHub repository the app was not given access to failed with a misleading "cannot write" error; it now says how to give the app access (#81).

## [v0.9.1] - 2026-11-11

### Highlights
- **Watch the agent work.** While you have the live view open, an agent cursor glides to each element with a short label ("Click “Meghna River”", "Scroll down"), taps with a ripple and glows fields it types into. Agents browsing unwatched skip it (#78).
- **Browsing that holds up on real sites.** Clicks wait for the page they cause, including in-page navigation on sites like Reddit; elements the page re-draws are found again by name; scrolling works on the page and reports where it stopped (#77).

### Fixed
- After an in-page navigation the agent saw the old page, and every next click failed with "ref not found" (#77).
- A click that could not land said only "not interactable"; it now says why: disabled, hidden, or covered by a named element such as a cookie banner (#77).
- Scrolling without an element was rejected, and pixel amounts did not scroll (#77).
- A link click could hang for 30 seconds while the new page replaced the old one (#78).
- Links that wrap onto two lines were tapped between the lines (#78).
- An agent reopening a site you had just allowed asked again; the same site is now allowed for 30 minutes in the same chat (#79).

## [v0.9.0] - 2026-11-11

### Highlights
- **Agents browse like a person.** Tabs (`browser_tab`: open, switch, list, close), clicking any element by its visible text when there is no ref, and explicit sessions: your signed-in profile, a separate agent profile, or an incognito one that forgets everything (#72).
- **A live view that looks like a browser.** Address bar, load progress and a plain-language line explaining what the agent is doing or waiting for (#70).
- **Faster, steadier browsing on Xiaomi and other OEM phones.** Agent pages keep full renderer priority, so reading heavy sites like Reddit no longer times out (#71).
- **Home works like a messaging app.** Newest conversation first, and long-press an agent row for quick actions (#68).

### Fixed
- A link click reported the old page, so the agent's next click failed with "ref not found"; the click now waits for the new page (#72).
- Ordinary buttons (menus, tabs, accordions) asked for approval as if they submitted a form; only real form submits ask now (#72).
- Agents with Browser on did not get the new tab tool (#72).
- A click that leaves the approved sites now says so and points to `browser_navigate` (#72).
- Browsing could stall on a stale "locked" state (#69).
- Web search provider choice needed Save twice and could revert; it now saves once and sticks (#73).
- Working Gemini keys failed the key check; failures now read as a sentence ("Could not reach the provider from the phone…") under the button, and the provider page links to where you get a key (#74, #75).
- Saving agent settings shows a "Saved" confirmation (#71).

### Added
- Settings › Diagnostics › Inspect agent pages: lets `chrome://inspect` see agent pages (#71).
- Free providers show in Providers as "Free · works without a key" (#74).

## [v0.8.2] - 2026-11-11

### Highlights
- **Calmer chat while agents work.** A turn's tool steps fold into one row above the answer ("Read 2 files · 2 steps ›"); tap for each step and its input and output. The row shows the current step while working, and failures stand out (#66).
- **Sign in to sites yourself.** Settings › Browser › Open browser: browse on your own (https only) in the profile agents use, so signing in to LinkedIn, Reddit or Fiverr there signs browsing agents in too. They get the session, never your password (#66).
- **Clearer Projects.** Active project first; compact cards with one status line; Pull/Push only when there is a remote; Changes and Delete local copy in a menu (#66).

### Fixed
- Agent settings opened the previously viewed agent instead of the one you tapped (#66).
- Agent skills showed raw ids; they now show names with on/off switches. Description is editable in the app and with `pa agent edit --description` (#66).
- The model picker listed paid Kilo and OpenCode models that fail without a key; without a key only free ones show (#66).
- A long agent turn could hide the answer below the screen when a chat opened (#66).
- The pin icon showed "123" (#66).

## [v0.8.1] - 2026-11-11

### Fixed
- Web search with DuckDuckGo gives agents the real page URL instead of a DuckDuckGo redirect link (#63).
- Plain URLs in agent replies are tappable links (#63).

### Changed
- Tool-call input and output blocks in chat use a light translucent blue instead of a near-black panel (#63).

## [v0.8.0] - 2026-11-11

### Highlights
- **Writing assist in any app.** Select text › PocketAgents, or turn on the floating pen that appears above the text field you are typing in (opt-in, uses Android Accessibility). Fix spelling, Improve, Rephrase, Shorter or change the tone; the result streams in a sheet over the app, Replace writes it into the field with Undo. Settings › Writing assist: pick and test the model first (a group or one model), hide the button per app; never on password, PIN, card or code fields (#61).
- **Web search keys.** Add a Brave or Tavily key in Settings › Built-in tools › Web search; it is checked with a real search and saved only if that works, then every agent with Web search uses it (#61).
- **Manage the phone from a computer with `pa`.** USB (C1) and the same Wi-Fi network (C2): TLS 1.3 pinned to the phone's certificate, SPAKE2 pairing (the code never crosses the network), mDNS discovery, Settings › Remote access with a Wi-Fi switch. Configure the whole workspace from the CLI: projects, agents, models, tools, skills, MCP, keys, budgets, schedules, memory, chat (#56, #58, #59).
- **Bring your own files.** `pa project import <folder>` makes a project from a folder (one local git commit, agents read it with their git tools), `pa project import <file>` makes a document project whose text is in every prompt, `pa project export` copies a project back (#60).
- **Usage dashboard** (tokens, cost, budgets, activity) and **character avatars** for agents (#54, #55).

### Fixed
- Settings shows the real app version (#57).
- Single-document projects now actually give the agent their document; a computer could no longer point a new project at an arbitrary folder in the app's storage (#60).
- The CLI rejects any phone certificate other than the pinned one before sending its token (#59).

## [v0.7.0] - 2026-11-09

### Highlights
- **Git for agents (G0–G4).** Real git 2.56 bundled for Android and run only through a hardened runner (allowlisted subcommands, no hooks, HTTPS only, credentials scrubbed). Sign in to GitHub (device flow via a GitHub App, or a token) and other HTTPS hosts; tokens live only in the Keystore and reach git through an in-memory, host-bound helper. Clone projects from GitHub or a URL (partial clone, progress, size guard). Each editing chat gets its own worktree and branch; finish with merge, push or PR. Agents get diff/branch/checkout/fetch/pull/push and GitHub PR tools; every push, merge and PR asks you with the commit list; agents can't touch `.git`. Changes view and project Pull/Push (#50, #51).
- **Create and delete agents** from the app (#49).
- **Skills and MCP management.** Add skills from GitHub, skills.sh, ClawHub or pasted SKILL.md; add remote MCP servers with a connection test; manage versions, tools and agents (#51).

### Fixed
- App-wide connection banner replaces raw "disconnected" text; the runtime is restarted automatically if Android kills it (#49).
- Settings → Browser: multi-profile check finishes and shows the WebView version; Clear space / Clear all / allowed http sites work; old one-off tasks no longer listed as spaces (#49).
- Removed provider keys no longer come back after a restart; multi-line skill descriptions parse correctly; MCP servers needing a token no longer show as timeouts (#51).
- Home previews never show raw JSON; Memory note rows keep the time visible; Git tool icon no longer reads as × (#49, #50).

## [v0.6.0] - 2026-11-09

### Highlights
- **Browser agent loop that runs until the goal is met (B7).** No fixed step caps: the turn ends when the model stops calling tools; guards pause stuck, failing or runaway loops with a summary and a Continue option. One approval covers a whole browsing task; commits, new domains and downloads still ask. Per-agent model pinning alongside Fast/Pro groups (#48).
- **Live view and owner takeover (B8).** Watch the agent's real page, take over with one tap (e.g. to log in), and hand back with an optional note; the agent resumes in the same turn. Stop, 15-minute takeover timeout, "needs you" notification that opens the live page, bottom control bar with a coloured page edge per state (#48).

### Fixed
- `:browser` no longer exits after 120 s idle while a task is open (lost the page during takeover); stale tasks are closed after a restart; page notices (login errors, flash banners) reach the agent; approval notifications clear when decided in chat (#48).
- Chat: composer layout loop, pin icon instead of "· Pinned", stale "runtime connection failed" after reconnect, history keeps one message per turn with activity before the answer, home preview skips empty sessions, redesigned save bar and composer (#48).

## [v0.5.1] - 2026-11-09

### Fixed
- **Browser automation now works end to end.** All browser tools are registered and routable (previously only `browser_close`), approving a browser task activates it, tool actions reach the `:browser` process, device snapshots are parsed correctly, WebView profiles are created on the UI thread (fixes a `:browser` crash on every open), clicks no longer fail in `pa-act.js`, and page settle detection no longer waits the full timeout on every action (#46).

## [v0.5.0] - 2026-11-09

### Highlights
- **Native UI Renovation (R0–R9)**: Full redesign in Material 3 Expressive, Space Grotesk prose, JetBrains Mono labels, 5-destination icon navigation, unified Settings, Asks approval cards with undo, and audit log.
- **On-Device Browser Automation (B1.1–B6)**: Isolated `:browser` process, text-first snapshot trees, multi-profile Spaces with cookie partitioning, interactive human takeover state machine, site memory, and browser settings under Capabilities.
- **Autonomous Tool Loop & Rich Chip Formatting (M1)**: Multi-turn tool execution loop in runtime (`tool-loop.ts`), continuation candidate pinning, per-turn tool budget safeguards, and native Jetpack Compose collapsible status chips for search, browser, git, and MCP calls.
- **Model Group & Fallback Hardening**: Added OpenCode `deepseek-v4.1-flash-free` and Kilo `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free` with empty system message sanitization to prevent HTTP 400 errors.

## [v0.4.0] - 2026-11-08

### Highlights
- Embedded Node 24 runtime in `:agent` process.
- Multi-project workspace isolation and local SQLite stores.
- Loopback authenticated WebSocket bridge.
- Keystore-backed provider credential storage.
