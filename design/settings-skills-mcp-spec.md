# Settings v2: Skills, MCP and per-agent capabilities

**Status**: Proposed. The prototype is updated, but native Android and the runtime are not built yet.
**Date**: 2026-11-05
**Prototype**: `design/PocketAgents — Mobile UI Prototype.html` (build 0.17, Material 3 Expressive). Open the Settings tab, or tap the agent name in a chat.
**Visual system**: `design/design-system-m3.md`. It replaces the instrument-panel look; labels in this spec are now sentence case in the UI.
**Companion docs**:
- `design-system.md` for tokens, type, colour and the a11y floor. All of it still applies.
- `layout-v2-spec.md` for navigation.
**Audit evidence**: `docs/ux_audit/settings-v2/`. Screenshots come from the `main` build at `b3afb70`, running on the `test_arm64` emulator.

---

## 0. Problem

I audited the current `main` build on the emulator (`01_current_settings.jpg`, `02_current_agent_profile.jpg`):

| # | Finding | Where | Severity |
|---|---|---|---|
| A1 | Settings root is four 58–70 dp rows with large gaps. Half the screen holds four items, with no grouping and no hierarchy. | Settings root | Medium |
| A2 | Settings has no place for **skills** (SKILL.md packs) or **MCP servers**. The runtime has `skills.*` and `mcp.*` RPCs, but no UI calls them. | Settings | High |
| A3 | Agent "Modular skills" toggles are really **built-in tools** (web.search, shell.exec, device.health, memory.search, cli.agent). The real skills (`lead-gen`, `system-auditor`, `web-extractor`) never appear. This mixes up three concepts: tools, skills and MCP. | Agent profile | High |
| A4 | The agent can toggle `SHELL.EXEC` / `CLI.AGENT` on even though Settings › Tools shows them as `UNSUPPORTED`, so the two screens disagree. | Agent profile vs Tools | Medium |
| A5 | Agent config is only reachable through Chat › ··· › Agent profile, three taps deep and hard to find. Inside it, an "Active agent" switcher and a "Keys" panel repeat what Settings already has. | Agent profile | Medium |
| A6 | The agent profile is one scroll about three screens long: name, model, avatar picker, prompt, presets, toggles, approval. **Save** sits at the very bottom, and nothing shows when changes are unsaved. | Agent profile | High |
| A7 | The model-group editor uses a full-width UP/DOWN pair for every provider, so 6 providers take about 2.5 screens. It also doesn't show which providers have no key and will be skipped. | Model groups › Fast | Medium |
| A8 | Providers with no keys show a lone "Add provider" button. You can't see which providers exist or their state until you open the dropdown. | Providers | Low |
| A9 | The bottom nav shows icons only, and NODE and MEMORY use similar chip glyphs. | Nav | Low (not in scope; noted) |
| A10 | Chat header shows `● WORKING` while idle. | Chat | Low (not in scope; noted) |

## 1. Model: three kinds of capability

The UI names three separate things. An agent attaches each one separately.

| Kind | What it is | Global home | Runtime |
|---|---|---|---|
| **Built-in tool** | Code that ships in the app: web search, browser, memory search, device health, shell/CLI through the paired server | Settings › General › Built-in tools | `tools.settings.*` |
| **Skill** | A `SKILL.md` instruction pack: frontmatter (`name`, `description`, `version`, optional `requiredTools`) plus a markdown body. Skills never run code on the phone, and a `scripts/` folder is ignored. | Settings › **Skills** tab | `skills.*` (`SkillManager`) |
| **MCP server** | A tool server. It can be bundled (in-app), remote over HTTPS (Streamable HTTP or SSE), or stdio (runs on the paired server, per the PRoot/server tier decision). | Settings › **MCP** tab | `mcp.*` (`McpManager`) |

Rules:
- **Two switches gate a capability.** It must be globally enabled (Settings) *and* attached to the agent (Agent config). If it is off globally, the agent's switch is shown but disabled and labelled `OFF IN SETTINGS`.
- **Skill dependencies are visible.** A skill's `requiredTools` show in the preview, on the detail page and in Agent config. If an attached skill needs a tool the agent lacks, Agent config shows an amber line with an `ATTACH` fix. If the tool can't run on this node, the line reads `NOT ON THIS NODE` instead.
- **MCP tools are allowed at two levels.** The server page lists the tools allowed for everyone. The agent page chooses which of those this agent may call.
  - Attaching a server grants its **read** tools only. **Write** tools are opt-in per agent.
  - MCP write tools always go through the approval flow, whatever the agent's approval mode, because they act outside the phone.

## 2. Information architecture

```
SETTINGS                                   ● CONNECTED
[ GENERAL | SKILLS | MCP● | AGENTS ]       ← section tabs (● = needs you, orange)
GENERAL
  MODELS        Providers › (6 rows w/ key LED) › key editor
                Model groups › (Fast/Pro, chain shown inline) › compact ↑↓ editor, NO KEY tag
  CAPABILITIES  Built-in tools › rows with switch; unsupported = disabled + reason
                Skills → jumps to SKILLS tab   · MCP servers → jumps to MCP tab
  SYSTEM        Diagnostics › · Version
SKILLS          search · + ADD · filter chips ALL/ON/OFF/UPDATES · rows with switch
                › detail: enabled · used by (agent chips) · needs · source/pin · update · SKILL.md · versions/rollback · remove
                + ADD: link → FIND → preview (multi-skill pick, checks) → attach agents → INSTALL
                       browse: SKILLS.SH · ANTHROPIC SKILLS · CLAWHUB  · paste SKILL.md
MCP             count · + ADD · rows (LED status, transport, tools, agents) with switch
                › detail: status/SIGN IN · enabled · endpoint/transport/auth · tools (READ/WRITE, switch) · used by · test · remove
                + ADD: link → FIND → name/transport/auth(token|oauth) → TEST → found tools → attach agents → SAVE
                       browse: MCP REGISTRY · SMITHERY
AGENTS          rows: avatar · name · group · approval mode · counts › Agent config
```

**Agent config** is one editor with two entry points: Settings › Agents and Chat › ··· › Agent profile. Back returns to wherever it was opened from.

```
‹ BACK  AGENT · CONFIG                      ● STATE
[avatar] Name / role                         [EDIT] → Identity (name, avatar style, re-roll)
BEHAVIOUR     Persona › (prompt + presets)
              MODEL     [FAST|PRO]   + one-line note
              APPROVAL  [PLAN|ACCEPT|ASK] + one-line note
CAPABILITIES  Skills › "2 OF 5 AVAILABLE"      → per-agent skill switches, + LINK installs+attaches
              MCP servers › "1 SERVER · 2 TOOLS" → server switch + per-tool chips (W = write)
              Built-in tools › "3 OF 4"          → switches; unsupported disabled with reason
              ⚠ dependency lines with ATTACH fix
RECENT RUNS
───────────── sticky when dirty: ● UNSAVED CHANGES  [DISCARD] [SAVE]
```

Removed from Agent config:
- The "Active agent" switcher. Switching agents now happens from Home or Settings › Agents.
- The "Keys" panel. Keys live in Settings › Providers only.

## 3. Interaction rules

1. **Rows.** Rows are at least 56 dp tall and hold a title, a one-line summary and an optional mono meta line. The trailing control is either a chevron (pushes a page) or a 48 dp switch (acts in place), never both. A row shows an LED only when it has a status.
2. **Pushed pages.** Long editors (persona, identity, per-agent capability lists, skill/MCP detail and add flows) open as pushed pages with `‹ BACK` and a title. Settings section tabs show only at the root of Settings.
3. **When changes save.**
   - Settings changes apply immediately, with a toast: global switches, tool allowlists and "used by" chips.
   - Agent config uses a draft. Edits collect, and a sticky save bar appears on the first change. `SAVE` sends one `agents.update` (plus attach/detach diffs). `DISCARD` restores the snapshot.
   - Back is blocked while the draft is dirty, with the toast `UNSAVED · SAVE OR DISCARD FIRST`.
   - Changes made in Settings while a draft is open (for example, installing a skill from the agent's `+ LINK`) are written into the snapshot, so they don't count as unsaved.
4. **Destructive actions** use the existing two-step arm pattern: `REMOVE SKILL` → `CONFIRM · REMOVE FROM N AGENTS`. Removing an MCP server also deletes its stored secret.
5. **Orange is only for "needs you"** (an MCP server that needs sign-in). Amber marks updates, warnings and unsaved state. Green means OK or connected.
6. **Credentials:**
   - Token fields are `type=password` and never echoed back.
   - Tokens are stored as `${SECRET:<server>_token}` through `secrets.set` / McpManager's encrypted store.
   - The UI shows only `TOKEN · STORED ENCRYPTED` and a `REPLACE TOKEN` action.
   - The prototype keeps only "a token was typed" in its state, never the text.
7. **A11y floor** (`design-system.md`):
   - type of 12 px or larger;
   - 48 dp targets (switches, ↑↓, checkboxes);
   - switches use `role=switch` with `aria-checked`;
   - chips use `aria-pressed`;
   - checkboxes use `role=checkbox`;
   - errors use `role=alert`;
   - every LED is paired with a word.

## 4. Add-from-link flows

### 4.1 Skills

Accepted inputs. Each needs its own adapter in the runtime, and each adapter must be verified against the live site before it ships.

| Input | Example | Resolves to |
|---|---|---|
| GitHub repo | `github.com/anthropics/skills` | every `**/SKILL.md` in the default branch, so the user picks from several |
| GitHub folder / file | `github.com/o/r/tree/main/skills/pdf`, `.../blob/main/skills/pdf/SKILL.md` | one skill |
| Raw file | `raw.githubusercontent.com/o/r/<ref>/<path>/SKILL.md` | one skill |
| skills.sh | `skills.sh/<owner>/<repo>[/<skill>]` | the backing GitHub repo/path (skills.sh is an index over GitHub) |
| ClawHub | `clawhub.ai/<owner>/<skill>` | the hub's download/manifest endpoint (adapter TBD; verify the URL shape) |
| Pasted text | SKILL.md content | one skill (`source = paste`) |

States:
- `idle`
- `resolving` (FIND disabled, `FINDING…`)
- `error`, with `role=alert` and the message `NOT A SKILL LINK · …` or a network/HTTP error
- `preview`

Preview shows:
- the source tag, the `owner/repo` and the pinned commit SHA;
- per skill: name, description, `SKILL.MD VALID` or the parse error, each `requiredTools` entry with its availability, `SCRIPTS FOLDER IGNORED · NOT RUN` when present, and an `INSTALLED` tag for duplicates (not selectable);
- agent chips, preselected when opened from Agent config;
- the trust note (amber): *"Skill text becomes part of the agent's instructions. Install only from sources you trust."*

`INSTALL n`:
- imports each skill pinned to the resolved SHA;
- **enables** it, which changes `importSkill` (see §6);
- attaches it to the chosen agents;
- returns to the caller (the Skills tab, or Agent config › Skills);
- shows the toast `INSTALLED · n SKILLS · m AGENTS`.

Update: `CHECK FOR UPDATE` compares the pinned SHA or version with the source. `UPDATE TO x` imports a new version, and the previous version remains for `ROLL BACK` (the `skills.rollback` RPC already exists).

### 4.2 MCP servers

| Input | Result |
|---|---|
| `https://…` | Remote server. Transport `AUTO` tries Streamable HTTP first, then falls back to SSE; paths ending in `/sse` are treated as SSE. |
| `http://…` | Rejected: `HTTPS ONLY · PLAIN HTTP IS BLOCKED`. Loopback may be allowed later for the paired server only. |
| MCP Registry entry | The server's `remotes[]` gives an HTTPS endpoint. If there is none, it becomes a stdio package that runs on the paired server. |
| Smithery page `smithery.ai/server/<id>` | The hosted endpoint, with token auth. |
| GitHub repo | Stdio server that **runs on the paired server**. The phone shows `RUNS ON PAIRED SERVER` and saves it as `WAITING FOR PAIRED SERVER` until a server is paired. |

Steps:
1. Paste a link and press `FIND`. Name, transport and auth are filled in automatically.
2. Auth is `NONE`, `TOKEN` (password field plus the secret-name note) or `OAUTH` (TEST opens the sign-in page in the system browser through Custom Tabs, then returns).
3. `TEST CONNECTION` runs `initialize` and `tools/list`.
   - If it fails, show the HTTP or protocol error. A 401 with no token shows `TOKEN REQUIRED · SERVER ANSWERED 401`.
   - If it succeeds, list the tools with a risk tag and a switch. Risk comes from MCP tool annotations: `readOnlyHint` makes a tool READ, anything else is WRITE. The default is WRITE, because it fails closed.
4. Pick the agents to attach. They get the read tools.
5. `SAVE SERVER`. A duplicate name is refused with `NAME IN USE`.

## 5. States to cover in native

| Screen | Empty | Loading | Error | Other |
|---|---|---|---|---|
| Skills tab | "No skills yet" + ADD | skeleton rows on first `skills.list` | bridge disconnected banner (reuse the Settings connection light) | search no-match: `NO SKILLS MATCH` |
| Skill add | — | `FINDING…` | link/HTTP/parse errors | repo with 0 SKILL.md: `NO SKILLS FOUND IN REPO` |
| MCP tab | bundled servers are always present | — | per-row red LED + `CONNECTION FAILED` | needs sign-in (orange, also the tab dot) |
| MCP add | — | `CONNECTING…` | 401 / TLS / timeout / protocol | stdio: waiting for the paired server |
| Agent config | "None attached" summaries | — | save failure keeps the draft and shows an error in the save bar | dirty, back blocked |

## 6. Backend changes required (not in this PR)

The runtime has most of the primitives. Gaps, in rough order:

1. **Skills**
   - `skills.resolve {url}` → `{source, ref, sha, items:[{name, description, requiredTools, hasScripts, valid, error?, installed}]}`. Fetches over HTTPS only. Size caps: 256 KB per SKILL.md and 50 skills per repo. GitHub uses the tree API at a pinned SHA. There is one adapter per directory.
   - `skills.install {source, ref, sha, names[], agentIds[]}` is atomic: import, enable and attach. Today `importSkill` creates skills **disabled** and needs a separate enable step, but no `skills.enable` RPC exists.
   - Add `skills.setEnabled {skillId, enabled}`, `skills.checkUpdate {skillId}` and `skills.delete {skillId}` (detaches everywhere).
   - Store `requiredTools` from the frontmatter, and the pinned SHA in `skill_versions`.
2. **MCP**
   - A real remote client: Streamable HTTP plus SSE, `initialize` and `tools/list` / `tools/call`. Today `registerClient` takes injected functions, and remote calls fail with `MCP_REMOTE_NOT_CONNECTED`.
   - `mcp.test {draft}` returns discovered tools with annotations.
   - Per-tool allowlist on the server config.
   - Per-agent bridge RPCs `mcp.attach` / `mcp.detach` / `mcp.listForAgent` with a tool subset. `agent_mcp` exists in `McpManager` but isn't exposed, and it needs a `tools_json` column.
   - OAuth: authorization code with PKCE through the system browser, and the token stored as a secret.
   - Stdio servers are relayed through the paired server (toolhost tier).
3. **Gateway.** MCP write tools are classified as `external`, so they always ask. Registration from annotations must fail closed.
4. **Agents.** `agents.update` stays the save path. Attachment diffs use the RPCs above, in one batch after the config save, with a rollback message on partial failure.
5. **Tools.** Agent "skills" toggles in the native app today map to built-in tools. Rename the persisted field (for example `config.tools[]`) and migrate the existing toggles. Only true `SKILL.md` entries go through `skills.attach`.

## 7. Native Android mapping

| Prototype | Compose |
|---|---|
| Section tabs | `SettingsTabs` (4 segments) at the Settings root only; `SettingsDestination.section` gains `skills`, `skill`, `skill-add`, `mcp`, `mcp-server`, `mcp-add`, `agents` |
| `srow` | one `SettingsRow(title, summary, meta, led, trailing = Chevron \| Switch)` replacing today's tall row |
| Agent config | `AgentConfigScreen`, with the hub plus sub-destinations. It replaces `AgentProfileScreen`'s single scroll, reuses `AgentConfigPanel` parts, removes the switcher and Keys panel, and adds `AgentDraft` + a save bar |
| Group editor | candidate row with `IconButton` ↑/↓ (48 dp) and a `NO KEY` tag |
| ViewModels | `SkillsViewModel` (list/resolve/install/detail), `McpViewModel` (list/test/save/detail), with `AgentViewModel` gaining draft/snapshot semantics |

## 8. Verification gates (for the implementing PR)

1. **Unit (JVM).**
   - URL parsers for every input row in §4.
   - Skill frontmatter parsing, including the size cap.
   - The draft/snapshot dirty logic, including the Settings-commit snapshot patch.
   - Disabled-state rules (global off → agent switch disabled).
   - Annotation → risk mapping, failing closed.
2. **Runtime.**
   - `skills.resolve` / `skills.install` and the MCP client against local fixture servers: a fake GitHub tree API, a Streamable HTTP MCP fixture, and an SSE fixture.
   - The no-network test suite stays offline.
   - LLM calls stay mocked.
3. **Emulator** (`test_arm64`, normal and narrow width, 200% font, keyboard open). Screenshot each:
   - Settings root of each tab;
   - skill add, both idle and preview;
   - MCP add, both tested and 401;
   - Agent config main while dirty;
   - Agent config Skills and MCP pages.
4. **Behaviour.**
   - Install from a fixture repo and attach to two agents; both list the skill.
   - Disable it globally; both agents' switches become disabled.
   - Remove it; it is detached everywhere.
   - An MCP write tool call raises an approval in `ACCEPT` mode.
5. **Security.**
   - Tokens never appear in logs, `mcp.list` payloads or UI after save.
   - Skill fetch rejects non-HTTPS and oversize content.
   - A skill's `scripts/` is never executed.
