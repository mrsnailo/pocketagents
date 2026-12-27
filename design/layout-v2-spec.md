# Layout v2 — Messaging Adaptation Spec

**Status**: Approved direction · supersedes the Chat/Home layout in `design-system.md` §5 (visual language unchanged)
**Date**: 2026-11-04
**References**: User-provided messaging-app screenshots (full-screen chat; agent-inbox home)
**Companion**: `design-system.md` (all tokens, type, colour rules, components remain in force)

---

## 0. What this is

A **layout-only** adaptation. We adopt the navigation pattern of a modern messaging app — chat as a full-screen pushed destination with a back affordance, and Home as a conversation list — while every material, colour, glyph, and rule continues to come from Direction A (instrument panel).

Nothing about the theme changes: dark `--screen` console, JetBrains Mono labels, LED dots, one orange meaning (*needs you*), paper keys, hairlines, 3–6 px radii. No bubbles with tails, no pill shapes, no blob mascots, no emoji.

## 1. Unchanged (non-goals)

- Colour tokens, type families/scale, spacing grid, radii, motion rules (design-system §3).
- Message block catalogue: tool chips, code blocks, approval cards, audit records (§4.10).
- Approval flow, risk tiers, two-step destructive, expiry format (§4.9).
- Send-while-asleep behaviour: queue → wake → `WOKEN BY YOUR MESSAGE` slip (§4.11, PRD §6).
- Auto-resume last session per project/agent (ChatPrefs) and the `sessions.*` frame set.
- A11y floor: 12 px type minimum, 48 dp key targets, contrast pairs, LED + word pairing.

## 2. Navigation model

Tabs shrink to five cells; **CHAT leaves the tab bar** and becomes a pushed screen.

| Tab | Screen | Owns |
| --- | --- | --- |
| `HOME` | **Agents** (new inbox) | conversations, machine strip, ask bar |
| `NODE` | **Node** (former Home lifecycle body) | readout, wake plan, steps, system rows, lifecycle keys |
| `ASKS` | Approvals | gates, decisions, policy |
| `MEMORY` | Memory | search, namespaces, pin, index |
| `SETTINGS` | Settings | provider keys, tools, connections, limits |

**Chat** is opened from an agent row (Home) or an `OPEN CHAT` key (Node). It renders full-screen with **no tab bar**; `‹ BACK` pops to Home. Deep links from ASKS gates keep working (open the thread that raised the ask).

## 3. Screen — HOME · Agents

```
┌──────────────────────────────────────┐
│ SUPERVISOR · AGENTS        ● ASLEEP  │  ← screen header (§4.2, unchanged)
│ ┌──────────────────────────────────┐ │
│ │ 7:11:47      NEXT WAKE 08:00     │ │  ← machine strip
│ │ (Doto 22)    SPEND $0.41 · 3 AGENTS │
│ └──────────────────────────────────┘ │
│ ███ 3 APPROVALS WAITING — OPEN ███   │  ← ask bar / ALL CLEAR line (unchanged)
│ WAKE PLAN-style label: CONVERSATIONS │
│ ┌────┐  ┌────┐  ┌────┐               │
│ │ av │  │ av │  │ av │               │  ← pinned row (max 4, starred agents)
│ └────┘  └────┘  └────┘               │
│ LEAD GEN              00:26     ●    │  ← conversation rows
│ Drafted one email for all 24. …      │
│ RESEARCH SCOUT        00:33     ○    │
│ Memo drafted: 6 competitors…         │
│ CODE REVIEWER         YDAY      ○    │
│ 2 race conditions found in sync.ts.  │
│              … tabs …                │
└──────────────────────────────────────┘
```

### 3.1 Machine strip
- One inset card (`--inset`, 1 px `--line2`, radius 4) directly under the header.
- Left: Doto countdown, **22 px** — same Doto discipline (countdown only, tabular).
- Right: two mono 12 px lines, right-aligned: `NEXT WAKE 08:00 · TRIAGE`, `SPEND $0.41 · N AGENTS`.
- This is the *compressed* instrument. The full instrument lives on NODE.

### 3.2 Ask bar / clear line
Unchanged (§4.8). Sits directly under the strip. Still the only orange element on Home.

### 3.3 Pinned row
- Grid of up to 4 starred agents; avatar 40 px radius 5, name in mono 11 px below.
- Orange LED beside the name only when that agent has a pending ask.
- Source of truth: agent "starred" flag persisted in ChatPrefs (v1 default: first three agents).

### 3.4 Conversation rows
- Row: avatar 30 px (DiceBear, radius 4) · name (Grotesk 14/500) over preview (mono 12 `--dim`, single line, ellipsis) · time (mono 12 `--faint`) · LED.
- LED: orange when the agent has a pending ask, otherwise off. No green decoration.
- Time format: `TODAY HH:MM` → `HH:MM`; yesterday → `YDAY`; older → `MON` weekday. 24 h clock always.
- Tap row → set active agent → push Chat (auto-resume last session for that agent).
- **Search**: omitted at ≤ 6 agents (restraint); a mono search field appears above the list when > 6. Client-side filter only.

## 4. Screen — NODE

Former Home lifecycle body, verbatim (readout/KPI/wake plan/keys per state, steps ledger, SYSTEM rows). Changes only:
- Header label `NODE · LIFECYCLE` (state LED right, unchanged).
- CHANNELS block is removed (superseded by Home conversation rows).
- Keys keep their verbs: `WAKE NOW`, `OPEN CHAT` (opens active agent's thread), `STOP`, `SLEEP NOW`, `AGENT`.
- Ask bar / clear line stays at the bottom above tabs.

## 5. Screen — CHAT v2 (full-screen)

```
┌──────────────────────────────────────┐
│ ‹ BACK   (av) LEAD GEN        ···    │  ← chat header
│              ● NEEDS YOU             │
│ ─────── TODAY · 00:24 ─────────────  │  ← date divider w/ hairlines
│                     ┌──────────────┐ │
│                     │ YOU · 00:24  │ │  ← user block, right-aligned
│                     │ Find 24 st…  │ │
│                     └──────────────┘ │
│ ● LEAD GEN · 00:26                   │  ← agent turn, no background
│ Found 18 of 24. …                    │
│ [WEB.SEARCH 2.4s · 18 RESULTS]       │  ← tool chip (unchanged)
│ ┌ APPROVAL REQUIRED ─ EXPIRES 00:56┐ │  ← approval card (unchanged)
│ …starter chips…                      │
│ [+] [ ASK LEAD GEN            ][SEND]│  ← composer v2
└──────────────────────────────────────┘
```

### 5.1 Chat header
- `‹ BACK` — `key ghost`, mono 12, 48 dp hit target. Returns to Home.
- Identity (middle, tappable → Agent profile): avatar 28 px radius 4, name Grotesk 15/500, below it mono 11 state: LED + `NEEDS YOU` / `WORKING` / lifecycle word (§4.2 map).
- `···` key (right) — opens the **overflow sheet**. Documented exception to "no icon-only controls": universal affordance, `aria-label="Conversation menu"`, paired with the sheet title naming the agent.

### 5.2 Thread
- **User turns right-aligned**: same materials as today (`#1D221C` fill, `#333A30` border, radius 5), `align-self: end`, max-width 82 %, 64 px left inset. `YOU · HH:MM` tag inside, right-aligned. No tail, no bubble arrow.
- **Agent turns left**: unchanged — no background, mono `NAME · HH:MM` tag with LED, prose below.
- **Date divider**: `TODAY · 00:24` centred mono 12 with 1 px hairline rules both sides. Inserted on day change.
- Tool chips, code blocks, approval cards, audit records: unchanged, inline.

### 5.3 Composer v2
- `[+]` attach key — `key` variant, 41 px square. v1: taps raise `ATTACHMENTS · SPEC T2.14` slip (placeholder for FileChip work).
- Input: inset, radius 3, mono 12. Placeholder is **`ASK {AGENT NAME}`** (e.g. `ASK LEAD GEN`).
- `SEND` paper key, unchanged. Enter sends.

### 5.4 Overflow sheet (`···`)
Bottom sheet (`--screen-2`, radius 6, 80 % scrim — §4.12 mechanics):
1. Header: `{AGENT} · MENU` + `CLOSE`.
2. `AGENT PROFILE` row → Agent tab (shows model in the row's right slot).
3. `SESSIONS` group: active session row (green LED, `ACTIVE`), up to 3 previous sessions with `SWITCH`, then `+ NEW SESSION`.
4. Session switch/new reuse the existing `sessions.switch` / `sessions.create` frames; on switch, the thread re-syncs (existing `chat.resync` path).

Removed from Chat: hamburger drawer, session pill in the header, gear icon, in-chat bottom nav divider. All their duties move to the header identity tap, the overflow sheet, and Home.

## 6. Data requirements (runtime)

| Need | Source | Change |
| --- | --- | --- |
| Preview text per agent | latest session's last message | extend `sessions.list` payload: `lastMessage` (string, capped 120 chars, plain text) |
| Row timestamp | `lastMessageAt` | already exists; Android formats per §3.4 |
| Pinned agents | Android-local | ChatPrefs `starredAgents` (default: first three) |
| Sessions list in overflow | `sessions.list` filtered by agent | no runtime change |
| Per-agent thread isolation | `chat.resync` on switch | no runtime change |

No new frames. No schema migration (preview is derived at query time).

## 7. Compose mapping

| Prototype | Compose |
| --- | --- |
| Machine strip | `Surface(inset, 4.dp)` + `Text` Doto 22.sp (tabular) + mono column |
| Pinned cell | `Surface` + `ProceduralAvatar(40.dp)` + mono label |
| Conversation row | `Row` + avatar + two-line column + `Led` — replaces drawer as chat entry |
| Chat header | `Row`: back `key` (ghost), identity `Column`, `···` key |
| User bubble | existing `UserMessage` block + `alignEnd()` + 64.dp inset |
| Date divider | existing `DateDivider` + flanking `HorizontalDivider` hairlines |
| Composer v2 | `Composer` + leading 41.dp `+` key + dynamic placeholder |
| Overflow sheet | `ModalBottomSheet` reusing SessionSwitcherSheet rows + profile row |
| Navigation | Chat pushed full-screen (no `NavigationBar`); back pops to Home |

## 8. Orange budget (per viewport, unchanged rule)

- Home: ask bar only (row LEDs are orange only when that agent holds the ask).
- Chat: approval card only (header state stays amber).
- Asks: external risk row + expiry.
If two compete on one screen, the lower-priority one drops to amber or paper.

## 9. A11y

- `‹ BACK` announces "Back, button". `···` announces "Conversation menu".
- Machine strip announces "Next wake in 7 hours 11 minutes" as one node (matches §7 readout rule).
- Conversation rows announce: `{name}, last message {preview}, {time}` + "needs you" when LED is orange.
- State is never colour-only: every LED keeps its word.

## 10. Prototype changelog (this pass)

- `screenHome` → Agents inbox (strip, ask bar, pinned, conversation rows).
- New `screenNode` = former lifecycle Home (header renamed, channels removed).
- `screenChat` → full-screen v2: back/identity/overflow header, right-aligned user turns, hairline date divider, `+` composer, dynamic placeholder; tabs removed.
- Overflow sheet (profile + sessions) added to the modal system (`store.sheet`).
- Tabs: `HOME NODE ASKS MEMORY SETTINGS`. Threads made per-agent (`store.threads`).
- Rail TRY list + spec line updated.

## 11. Open questions

1. Search field on Home — ship the > 6 agents rule as specced, or defer entirely?
2. Pinned agents — user-starred only, or auto-pin "agents with pending asks"? (Default: starred, orange LED covers urgency.)
3. `+` attach: hide entirely in v1 build instead of stub slip?


## 12. Implementation decisions · 2026-11-04

- Owner override: retain the previous **icon-only navigation** with inset active cell, signal colour and underline. Five destinations remain HOME / NODE / ASKS / MEMORY / SETTINGS; accessible names remain available to TalkBack. This supersedes the visual tab treatment in §2 and the older design-system tab labels. The prototype now uses the same vector glyphs.
- Use a 12 sp label minimum where the draft calls for 11 px. Touch targets remain at least 48 dp.
- SETTINGS replaces the prototype’s stale AGENT tab; Agent profile is pushed from Chat identity or menu. Owner override: the root Settings tab has no Back key; pushed Settings retains a return control.
- Do not expose the prototype-only SKIP TO ACTIVE action: no supported supervisor command safely performs it. WAKING retains CANCEL WAKE and OPEN CHAT.
- Countdown, spend, previews and timestamps use runtime data; unavailable values remain empty. No demo activity ships. The three starter agents are actual editable SQLite profiles provisioned only when the catalogue is empty.
- Legacy approvals may lack session ownership or authoritative risk metadata. Unknown ownership stays in ASKS; known destructive requests require two steps. Resolving historic ownership requires separate data migration planning.
- Preexisting runtime startup managers use legacy project.db while chat uses project databases. Preserve existing stored data in this layout change; unify only with an explicit data migration.


## 13. Owner-approved Settings and routing extension

The owner expanded the layout-only scope during implementation:

- Retain icon-only bottom navigation, with the familiar Material Settings gear. Root Settings has no Back button; its nested editors do.
- Settings shows compact Providers, Model groups, Tools, and Diagnostics destinations. Remove placeholder connection/budget/execution rows.
- Providers lists only configured entries. Add Provider opens a supported-provider dropdown and a masked API-key field. Validate & Save probes a catalog-managed model before native secure persistence. No model-name input is exposed.
- Fast and Pro each expose the six catalog candidates in editable fallback order. Models are read-only; UP/DOWN, SAVE and RESET are functional. The same versioned full-permutation document is validated for Settings, CLI and startup-file imports. Revision conflicts do not overwrite newer edits.
- Provider key persistence belongs to Android Keystore-backed native ciphertext files. Runtime keys exist only in memory and are handed over each session. Existing legacy runtime ciphertext is preserved but ignored; those keys must be re-added once. This corrects a preexisting conflict with PRD §3/§10 key custody.
- Each agent shows an immediate amber TYPING status with a restrained LED/caret pulse after Send, then streaming output. Completion, cancellation and errors stop the indicator. Saved persona, model group and isolated session history are used for model calls.
- Exhausted model routes return a visible failure with retry/provider guidance, never a successful echo of the user. Requests are bounded and cancelled when the client disconnects.
- Configuration reference and commands: ../docs/model-group-configuration.md. No new bridge frame names or schema migration are required.
