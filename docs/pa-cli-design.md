# `pa` CLI and remote administration — design (C1–C3)

Status: approved by owner 2026-11-09 (including the §9 listener amendment). Owner request 2026-11-09 — finalize the `pa` CLI, configure the whole app from a computer over
the network, in the most user-friendly way. Implements PRD §17 (F20 P0, F21 P1, F22 P2) and resolves
PRD open question Q7.

Owner decisions 2026-11-10: transports are **USB and same network (Wi-Fi) only**. No Tailscale, relay,
tunnel or other third-party service to maintain (former C4/C5 dropped, see §8). The CLI must configure
the **whole workspace** (§4.5), and every command works the same over USB and Wi-Fi.

## 1. Where we are (verified in code)

| Area | Reality |
|---|---|
| Binary | No `pa` binary. Only `tsx src/index.ts config model-groups show|catalog|import|export|order` against a **local** `--data-dir` SQLite. `validate` is documented but missing. `SkillExporter` has no command. |
| Reaching the phone | Only via adb + debug-only `EXTRA_BRIDGE_TOKEN` or `run-as … bridge_auth.json`. No production path. |
| Listener | Runtime bridge is loopback-only (enforced, AGENTS.md:84). No admin listener, no `/api/v1`, no discovery. `PairingManager`/`AdminTokenStore`/`TailscaleManager` exist but are not wired. |
| Auth | Bridge token = full access to every frame; PRD scopes (`read`, `chat`, `admin:config`) not enforced. |
| Sleep | Supervisor cache for reads while the runtime sleeps is not implemented. |
| Tracker | T1.14 / T2.9 marked done — incorrect; to be reopened. |

## 2. Goals and principles

1. **Everything in Settings is scriptable**, and nothing the app forbids becomes possible from the CLI
   (same validators, same approval rules, same audit log).
2. **Zero-config pairing**: one command, one code on the phone screen. No IPs, no tokens to copy.
3. **Closed by default**: the phone never listens on the network unless the owner turns on Remote
   access; it turns itself off after the session TTL.
4. **Secrets are write-only end to end** (PRD:376): the CLI can set keys, never read them back; keys land
   in the Android Keystore, never in runtime storage, logs or the audit log.
5. **Scripting-grade**: every command has `--json`, stable exit codes, idempotent `apply`.
6. **Works with the runtime asleep**: reads come from the supervisor cache; writes wake it.

## 3. Architecture

```
 computer                               phone
 ┌──────────┐  TLS 1.3 (pinned) /       ┌──────────────── :main (supervisor) ───────────────┐
 │  pa CLI  │──USB adb fwd | Wi-Fi ─────▶│ Admin Gateway  (only network listener, opt-in)    │
 │ (Node 24)│  (same network)           │  • pairing (PAKE), device tokens, scopes, TTL      │
 └──────────┘                           │  • WSS /api/v1 (bridge frames, scope-filtered)     │
                                         │  • read cache while runtime asleep, wake on write  │
                                         │  • audit + rate limit                              │
                                         └──────────────┬───────────────────────────────────┘
                                                        │ loopback WS bridge (unchanged, token)
                                         ┌──────────────▼──────────── :agent (runtime) ──────┐
                                         │ Bridge frames: config.*, agents.*, mcp.*, skills.*,│
                                         │ models.list, usage.*, chat.*, approvals…           │
                                         └────────────────────────────────────────────────────┘
```

- The **runtime bridge stays loopback-only**; no runtime change to the networking rule.
- The **Admin Gateway** lives in the supervisor (the PRD's "only listener"), so it survives runtime
  sleep, owns the Keystore for secrets, and enforces scopes before anything reaches the runtime.
- One API for both transports. USB and Wi-Fi differ only in how the socket is reached.

### 3.1 API
- One WebSocket, `wss://<phone>:8790/api/v1`, `Authorization: Bearer <device token>`. It carries the
  **same frames as the runtime bridge** (`shared/protocol/frames.schema.json`), so the CLI, the app and
  the runtime share one contract and a new Settings feature needs no second REST mapping.
- The gateway checks every inbound frame type against a **scope allowlist** (§3.4, §6) before
  forwarding it to the loopback bridge; unknown or out-of-scope frames are rejected with
  `error.forbidden` and never reach the runtime. Outbound events are filtered the same way (a `read`
  device never receives chat deltas it could not have requested).
- Gateway-only frames (`gateway.status`, `gateway.devices`, `secrets.set` via Keystore) are handled
  in the supervisor and never forwarded.
- Every write carries `expectedRevision` where the store is revisioned (config, model groups, agents);
  conflict → HTTP 409 with the current revision (AGENTS.md:69–70 revision-safe saves).

### 3.2 Transports (most to least friendly for a normal owner)
| Mode | How it connects | When |
|---|---|---|
| **Wi-Fi (default)** | Phone advertises `_pocketagents._tcp` via mDNS (NSD) while Remote access is on; `pa pair` discovers it | Same network, no cable |
| **USB** | `pa` runs `adb forward tcp:<p> tcp:<gateway>` automatically; same pairing | No shared Wi-Fi, or locked-down LAN |

Gateway binds to the chosen interface only (never `0.0.0.0`), port 8790 by default: USB mode binds
`127.0.0.1` (reached through `adb forward`), Wi-Fi mode binds the phone's current Wi-Fi address and
stops if the phone leaves that network. Reaching the phone from another network is out of scope (§8).

### 3.3 Pairing and trust
1. Owner: **Settings › Remote access › Pair a computer**. Phone starts the gateway (TTL default 1 h),
   shows a **6-digit code + QR** and the name it advertises ("Pixel 9 · PocketAgents").
2. Computer: `pa pair` → lists discovered phones → enter the code (or scan with `pa pair --qr` image /
   paste the `pa://pair?...` link).
3. **PAKE (SPAKE2)** over the code establishes a shared key without exposing the code to a passive
   observer; it authenticates the gateway's self-signed certificate fingerprint (no CA, no TOFU risk).
4. Phone asks the owner to confirm: "Allow *MacBook-Hasan* to manage PocketAgents? Scopes: read, chat,
   config." → a **device token** (random 256-bit, stored hashed on the phone; on the computer in the OS
   keychain via `keytar`, fallback `~/.config/pocketagents/` 0600) plus the pinned cert fingerprint.
5. Rate limit: 5 wrong codes → pairing locked for 5 min; code single-use, expires in 2 min.
6. Over USB the same SPAKE2 flow runs (one code path); a computer paired over USB can later use
   Wi-Fi with the same token and pinned fingerprint without pairing again (§11).

### 3.4 Scopes and session rules
| Scope | Allows |
|---|---|
| `read` | status, config/agents/skills/mcp/usage/logs reads, approvals list |
| `chat` | send/steer/cancel chat, decide approvals (still per approval, never pre-authorized) |
| `admin:config` | all writes except secrets |
| `admin:secrets` | `secret set` / `provider key set` (write-only) — requires on-phone confirmation each time |

- Paired devices are listed in **Settings › Remote access** with last seen, scopes, Revoke.
- The gateway stops after TTL or when the screen locks for > N minutes (owner setting); a persistent
  notification "Remote access on · MacBook-Hasan connected" is shown while it runs (privacy indicator).
- Every admin write → audit log (`actor: device:<name>`), same as in-app edits.

## 4. User experience

### 4.1 First run
```
$ npm i -g @pocketagents/cli
$ pa
  No phone paired yet.
  On your phone: Settings › Remote access › Pair a computer
  Searching the network…  ✓ Found "Pixel 9 · PocketAgents" (192.168.1.23)
  Enter the 6-digit code shown on the phone: 482 913
  Waiting for you to confirm on the phone… ✓ Paired. Scopes: read, chat, config
  Node: awake · 3 agents · $0.00 today · 1 ask waiting  →  pa asks
```
`pa` with no args = status dashboard (node state, agents, asks, usage today) + next-step hints.

### 4.2 Everyday commands (noun → verb, mirrors the app)
```
pa status                         # node, runtime, battery, versions, remote session TTL
pa doctor [--fix]                 # computer toolchain + phone checks (gateway, runtime, keys, WebView, budgets)
pa chat research "Top 3 HN stories" [--continue] [--stop]
                                  # streams answer; tool activity lines; inline y/n for approvals
pa asks [approve|decline <id>]
pa agent list | show <id> | create | edit <id> [--model kilo/nemotron… | --group fast|pro]
pa agent tools <id> --enable browser,web_search --disable git
pa model list [--provider kilo]   # same data as the model picker
pa provider list | key set <provider> [--from-env VAR] | test <provider>
pa skill list|add <url>|attach <skill> <agent>|update|rm
pa mcp list|add <url>|attach <server> <agent> [--tools …]|test|rm
pa memory search "<q>" | add | rm
pa usage [--range 7d] [--by agent|model|provider] [--agent id] [--csv]
pa logs [-f] [--agent id] [--level warn]
pa browser tasks | close <id> | http allow <host> | clear-data
pa schedule list | add | pause <id>
pa wake | sleep | pause-all
pa backup [file] | restore <file>
pa devices | unpair <name>        # manage paired computers (from the computer side)
```
Global flags: `--json`, `--phone <name>` (multiple paired phones), `--yes`, `--quiet`, `--no-color`.
Shell completion (`pa completion zsh|bash|fish`); typo suggestions; every error has a fix hint
("Phone not reachable — is Remote access on? Settings › Remote access, or use `pa connect --usb`").

### 4.3 Declarative config
`pa export > pocketagents.yaml` · `pa diff -f pocketagents.yaml` · `pa apply -f pocketagents.yaml`

```yaml
version: 1
agents:
  research:
    name: Research Scout
    model: { provider: kilo, model: nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free }
    fallbackGroup: pro
    asking: plan
    tools: [browser, web_search, memory_search]
    loop: { tokenBudget: 1500000 }
modelGroups: { fast: [kilo, opencode, gemini], pro: [kilo, gemini] }
providers:
  gemini: { key: ${env:GEMINI_API_KEY} }     # resolved on the computer, sent write-only
browser: { httpHosts: [], siteMemory: true }
budgets: [{ scope: agent, id: research, kind: cost_day, limit: 0.50 }]
schedules: [...]
```
- `diff` prints a plan (+ add, ~ change, − remove); `apply` is transactional per section, uses
  `expectedRevision`, runs the **same validators** as Settings, and is idempotent.
- Secrets never appear in `export` (written as `${set}` placeholders).

### 4.4 Exit codes
`0` ok · `1` usage error · `2` validation failed · `3` not paired / auth · `4` phone unreachable ·
`5` conflict (revision) · `6` denied by owner (approval/confirmation) · `7` runtime error · `8` partial (paused turn).

### 4.5 Whole-workspace coverage (C1 acceptance)
Everything the owner can set up in the app can be set up from `pa`, over USB and over Wi-Fi:

| Area | Commands | Bridge frames | Gap to close in C1 |
|---|---|---|---|
| Projects | `pa project list\|create\|switch\|import\|export` | `projects.*`, `projects.files.list\|get\|put`, `projects.import.finish` | — |
| Agents | `pa agent list\|show\|create\|edit\|rm` (name, persona, avatar, asking mode, loop budget) | `agents.*` | — |
| Agent model | `pa agent edit <id> --model <provider/model>\|--group fast\|pro` | `agents.update`, `models.list` | — |
| Agent tools, skills, MCP | `pa agent tools`, `pa skill attach`, `pa mcp attach` | `mcp.attach/detach`, `skills.attach/detach` | — |
| Providers | `pa provider list\|key set\|test\|rm` | `keys.status`, `keys.test`; gateway `secrets.set`, `providers.remove` (Keystore) | C1: none in the runtime — test = existing `keys.test`; set/remove are gateway frames |
| Model groups | `pa model groups show\|order\|reset` | `config.get/set` `model_groups` (revisioned) | C1: validator moved to `shared/validation/model-groups.ts`, bundled by `pa`; no new frame |
| Skills, MCP servers | `pa skill …`, `pa mcp …` | `skills.*`, `mcp.*` | — |
| Budgets | `pa budget list\|set\|rm` | `budgets.*` | — |
| Schedules | `pa schedule list\|add\|pause` | `schedule.sync`, `schedule.update` (`action` pause/resume/delete/run_now) | C1: already existed |
| Browser | `pa browser …` | `browser.settings.*` | — |
| Memory | `pa memory search\|add\|rm` | `notes.search/upsert/delete` (the Memory tab's frames) | C1: already existed; no duplicate `memory.*` API |
| Chat, asks, usage, sessions | `pa chat`, `pa asks`, `pa usage`, `pa session` | `chat.*`, `approval.*`, `usage.*`, `sessions.*` | — |

Acceptance: an end-to-end script on the emulator creates a project, an agent, sets its model and
group, attaches a tool and a skill, sets a provider key and a budget, and runs one chat turn, first
over USB and then over Wi-Fi, and the app shows the same result as if it had been set in Settings.

### 4.6 Distribution
- **npm**: `@pocketagents/cli` (`bin: pa`), published by the existing Release workflow on each `vX.Y.Z`
  tag, same version as the APK. Needs the owner to create the `pocketagents` npm org once and add an
  `NPM_TOKEN` repo secret; publish uses npm provenance from GitHub Actions.
- **GitHub Releases**: single-file binaries (Node SEA) for macOS arm64/x64, Linux x64/arm64 and
  Windows x64 attached next to the APK, for owners without Node.
- **Version check**: `pa` reads the phone's app version on connect and warns when the CLI's
  major.minor differs, with the exact update command.
- No Homebrew tap or other channel to maintain until there is demand.

## 5. Requirements

**Phone (Android)**
- Supervisor: gateway server (Ktor/Netty or OkHttp MockWebServer-grade embedded server; TLS via
  BouncyCastle self-signed key in Keystore), NSD advertisement, PAKE (SPAKE2 implementation reviewed),
  foreground-service type `connectedDevice` while active, persistent notification.
- Permissions: `INTERNET` (have), `ACCESS_NETWORK_STATE`, `POST_NOTIFICATIONS`. As built (§11), mDNS
  advertising goes through the system NSD service, so `CHANGE_WIFI_MULTICAST_STATE` is not needed;
  Android 16 local-network protection does not apply at targetSdk 35 (revisit when targetSdk moves).
- Doze: gateway holds no wakelock; requests wake the runtime through the existing wake path.
- Settings › **Remote access** screen: on/off, mode (Wi-Fi / USB), TTL, pair, paired
  devices (scopes, last seen, revoke), audit link.

**Computer**
- Node 24+ (`npm i -g @pocketagents/cli`) or the single-file binary (§4.6). adb only for USB mode.
- Shares `shared/` types and validators with the runtime (one source of truth).

**Security**
- No listener unless enabled; interface-bound; TLS 1.3 with pinned self-signed cert; PAKE pairing;
  hashed device tokens; scopes; TTL; rate limits; audit; secrets write-only via Keystore; no secret in
  logs/exports/errors; threat-model review before C2 ships (`/cso`).

## 6. API ↔ bridge mapping (excerpt)
| CLI | REST | Bridge frame | Scope |
|---|---|---|---|
| `pa status` | `GET /status` | `health.query` (+ cache) | read |
| `pa agent edit` | `PATCH /agents/:id` | `agents.update` | admin:config |
| `pa agent tools` | `PUT /agents/:id/tools` | `mcp.attach/detach` | admin:config |
| `pa model list` | `GET /models` | `models.list` | read |
| `pa provider key set` | `PUT /providers/:id/key` | supervisor Keystore + `secrets.set` hand-off | admin:secrets |
| `pa chat` | `WS /stream` | `chat.send/steer/cancel`, deltas | chat |
| `pa asks approve` | `POST /approvals/:id` | `approval.decide` | chat |
| `pa usage` | `GET /usage` | `usage.query` v2 | read |
| `pa config apply` | `POST /config/apply` | `config.set` (revisioned) per section | admin:config |
| `pa logs -f` | `WS /stream?topic=logs` | supervisor log ring | read |

## 7. Phases and acceptance

| Phase | Scope | Acceptance |
|---|---|---|
| **C1** CLI foundation (P0) | `@pocketagents/cli` package with `bin: pa`; command framework, `--json`, exit codes, completion; USB mode via adb forward + gateway pairing; status, doctor, agent, model, provider, asks, chat, usage, logs | Unit tests per command (mocked gateway); emulator: pair over USB, `pa chat research …` streams a browser task with one approval answered from the CLI |
| **C2** Wi-Fi gateway (P1) | Supervisor gateway, TLS, mDNS, PAKE, scopes, TTL, Remote access screen, read cache | Pair from a laptop on the same Wi-Fi without IPs; revoke works instantly; runtime asleep → `pa status` answers from cache; security review done |
| **C3** Declarative (P1) | export/diff/apply YAML, env-resolved secrets, revision conflicts | Round-trip export→apply is a no-op; conflicting in-app edit → exit 5 |

Docs: replace PRD §17 command table with §4.2, fix `docs/model-group-configuration.md` (`validate`),
reopen T1.14/T2.9 in `tracker.md`, record the owner decision (§9) in `memory.md`.

## 8. Non-goals
Reaching the phone from another network: no Tailscale integration, relay, reverse proxy, tunnel or
hosted rendezvous service (owner decision 2026-11-10: no extra service to maintain). `TailscaleManager`
is removed in C2. Exposing the runtime bridge itself; multi-user accounts; web admin UI (the CLI and the phone are the
two surfaces); reading secrets back.

## 9. Owner decision (resolved 2026-11-09)
AGENTS.md:84 says "No public inbound listener". This design adds **one opt-in, interface-bound,
TLS + PAKE-authenticated, time-limited listener in the supervisor** (off by default; runtime stays
loopback). Approved and recorded in AGENTS.md §5 as an amendment to the networking rule (proposed text: "The only network
listener is the supervisor Admin Gateway: off by default, owner-enabled per session, bound to one
interface, TLS with pinned certificate, paired devices only, scoped and time-limited tokens.").

## 10. C1 as built (2026-11-10, `feat/pa-cli-c1`)

- **Gateway**: `bridge/AdminGatewayServer` (Java-WebSocket 1.6.0) binds `127.0.0.1:8790` only, path
  `/api/v1`, refuses any `Origin` header (browser pages) and at most 4 sessions. Policy is in
  `admin/AdminGateway` (transport-agnostic, one executor thread). C2 adds TLS/PAKE/mDNS/Wi-Fi binding
  in the transport only. Settings › Remote access: on/off, TTL 15 min / 1 h / 4 h, Pair a computer,
  paired computers with Revoke, ongoing notification with Turn off. Off after every supervisor restart.
- **Upstream**: one loopback bridge connection per computer (`bridge/GatewayUpstream`), because the
  runtime answers most requests only on the requesting socket and does not echo request ids. The CLI
  correlates by response type; gateway-only replies carry `payload.replyTo`.
- **Scopes**: `shared/protocol/gateway-scopes.json` is the single allowlist (inbound, outbound,
  gateway-only, forbidden payload fields), bundled into the APK and read by the CLI tests and the runtime
  contract test. Outbound frames not listed (browser task/action/event frames, git.credentials.*, toolhost.*,
  secrets) are never delivered; `browser.settings.*` replies are. `keys.test` may not carry `apiKey`/`save`;
  `mcp.upsert` may not carry `command`/`args`/`envJson`; `schedule.update` may not carry `preauthJson`;
  `config.set` is limited to `model_groups`, `browser.http_hosts`, `tool.*.enabled` and the gateway stamps
  `changed_by: device:<name>`; `config.rollback` is not forwarded.
- **Pairing**: 6-digit code, 2 min, single use, 5 wrong codes lock pairing for 5 min (global counter);
  owner confirms the computer name and scopes on the phone (dialog on any screen + notification whose
  Allow needs an unlocked phone). Device token: 256-bit, 30-day expiry, stored as SHA-256 only in
  `files/admin-devices.json`; revocation and expiry apply on the next frame.
- **Secrets**: `secrets.set {provider, value}` → owner confirmation → runtime `keys.test save=true` (real
  provider validation) on a dedicated loopback connection → `AndroidProviderCredentialStore.save`. Same
  path as Settings › Providers. Schedules from a computer are limited to `wake_and_ask`/`auto_reject`.
- **Sleeping runtime**: a forwarded frame wakes it (same transitions as an owner wake; a paused node stays
  paused) and the gateway waits up to 45 s. The supervisor read cache is still C2.
- **Gap frames**: none were missing in the runtime (see the §4.5 table); a runtime contract test proves
  every forwarded type has a handler and round-trips the §4.5 rows.
- **Not in C1**: TLS/PAKE/mDNS/Wi-Fi (C2), read cache while asleep (C2), `pa logs`, `pa wake|sleep`,
  `pa backup`, MCP servers that need a token, scoped pre-authorised schedules, YAML apply (C3), keychain
  storage on the computer, npm publishing.

## 11. C2 as built (2026-11-10, `feat/pa-cli-c2`)

- **TLS everywhere**: both listeners are TLS 1.3 only (`SSLParametersWebSocketServerFactory`; TLS 1.2 and
  plaintext are refused). The identity is an EC P-256 key generated in the Android Keystore
  (`admin/GatewayTls`), self-signed by the Keystore itself; TLS uses it through a single-key
  `X509ExtendedKeyManager`, so no exportable copy exists. The fingerprint (SHA-256 of the DER
  certificate) changes only if the app's data is cleared, and then every computer must pair again.
- **Listeners**: USB `127.0.0.1:8790` (loopback peers only) always runs while Remote access is on. With
  **Also over Wi-Fi** on, a second listener binds the phone's current Wi-Fi IPv4 address (from
  `ConnectivityManager` for `TRANSPORT_WIFI` + `NOT_VPN`), port 8790, and accepts only peers inside that
  Wi-Fi subnet. It is advertised as `_pocketagents._tcp` through `NsdManager` (TXT `v=1`, `fp=<first 16
  hex of the fingerprint>`; no secrets). If that network is lost or its address changes, the Wi-Fi
  listener and advertisement stop and stay stopped until the owner turns Wi-Fi off and on (the screen
  says why); USB keeps working. No wakelock, no multicast lock, no new foreground-service type (the
  supervisor's existing `specialUse` service hosts it).
- **Pairing = SPAKE2 (RFC 9382, P256-SHA256-HKDF-HMAC)** on both transports, `pa` = party A (M), phone =
  party B (N), identities `pa-cli` / `pocketagents-gateway`, w = SHA-256("PocketAgents pairing v1" ‖ 0x00
  ‖ code) mod n, AAD = `PocketAgents pairing v1 cert-sha256:<fingerprint>`. Frames:
  `gateway.pake.start {pA}` → `{pB}`; `gateway.pake.confirm {cA}` → `{cB}` only if cA was right;
  then `gateway.pair {name, scopes}` → owner confirmation → token. The code never crosses the socket;
  the computer proves the code first, so nothing the phone sends can be tested offline. Every exchange
  is one attempt against the 5-attempt lockout, counted when it starts; a K that would be the identity
  is replaced by random bytes, so a guessed-code pA gets no distinguishable answer. A relay presenting
  its own certificate fails confirmation
  even with the right code (the AAD differs). C1's plaintext `gateway.pair {code}` is refused
  (`PAKE_REQUIRED`) on every transport. Curve math: BouncyCastle `bcprov-jdk18on` 1.78.1 (phone) and
  `@noble/curves` 1.9 (CLI); both pass the four RFC 9382 Appendix B vectors and a shared pairing-profile
  fixture (`shared/protocol/fixtures/spake2-p256.json`).
- **CLI**: the TLS connection is opened and its certificate checked before the WebSocket upgrade is
  written, so a bearer token is never sent to an unpinned certificate (except loopback over USB). A
  mismatch exits 3 with a re-pair / possible-interception hint. `pa connect --usb | --wifi | --host <ip>`;
  `pa pair` uses the saved phone, else USB if a phone is plugged in, else mDNS (`--usb/--wifi/--host`
  force one). Paired commands try the saved address, then mDNS by certificate prefix (Wi-Fi address
  changed), then USB if exactly one phone is plugged in, and save what worked. `pa status` shows the
  transport. C1 configs (`ws://`, no pin) upgrade to `wss://` and pin on the first USB connect; a Wi-Fi
  entry without a pin never gets the token.
- **Not in C2 (still open)**: the supervisor read cache while the runtime sleeps (§7 C2 row), a QR code /
  `pa://pair` link, per-device transport in `pa devices`, SSID on the Remote access screen (needs
  location permission), OS keychain storage on the computer, npm publishing.

## 12. Project import / export (2026-11-10, `feat/project-import-export`)

- `pa project import <folder>` creates a `git_repo` project, uploads every file (512 KiB chunks,
  `projects.files.put`, offset-checked) and `projects.import.finish` commits them on the default branch
  (`git add --all` + commit; local only). Agents read them through the existing git tools.
- `pa project import <file>` creates a `single_file` project and binds the file as its context document;
  the bridge puts it (≤ 60 000 chars, XML-escaped) inside `<project_context>` of every prompt. Before this,
  `context_path` was stored but never read (and `getProject` did not select it).
- `pa project export <project> [dir]` lists (`projects.files.list`) and downloads (`projects.files.get`)
  every regular file.
- Safety (runtime/src/projects/files.ts): relative POSIX paths only; no `..`, empty or `.git` segments;
  no symlink anywhere on the path; writes only for git_repo/single_file; 50 MB per file. The CLI skips
  `.git`, `node_modules`, env files and other junk by default, and refuses unsafe paths from the phone on
  export. Scopes: all four frames need `admin:config` (file contents are not "read"-scope data). Lists are paged (500 entries); puts keep 256 MB free on the device; opens use O_NOFOLLOW and refuse hard links; only projects whose folder is under the projects area are served.
- Also fixed: a computer could pass `workspaceDir` / `contextPath` in `projects.create` and point a project at
  any path in the app's storage; both fields are now forbidden through the gateway.
- Not yet: importing from phone storage or exporting from the app UI (Android folder picker / share sheet),
  re-importing into an existing project, `.gitignore` parsing.
