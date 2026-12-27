# PocketAgents — Mobile Design System v1 (archived)

> **Archived visual language (R9, 2026-11-07).** Colour, type, shape and motion are replaced by [`design-system-m3.md`](design-system-m3.md) (Material 3 Expressive). Behaviour rules here (approval tiers, send-while-asleep, sessions, a11y floor) still apply.

**Direction A · Instrument panel**  
Companion to `PocketAgents — Mobile UI Prototype.html` (412 × 892, one device, every key live).  
Source of truth for behaviour: PRD §5 (lifecycle), §8 (safety), §18 (chat UI). This document covers the visual and interaction layer only.

---

## 1. What this is

PocketAgents is a single-user agent server that lives on one phone. The UI has two jobs: **let the owner read the machine** and **let the owner decide things**. Everything else is removed.

Direction A treats the phone as the front panel of a small, well-built instrument: a grey metal board outside, a dark screen inside, one orange key for the thing that needs a human, and a dot-matrix readout for the only number that changes on its own.

It is not a SaaS dashboard, not a chat clone, and not a "friendly AI" mascot. The design language is borrowed from lab equipment and field recorders — visible hierarchy, labelled keys, no decoration that isn't a readout.

**Approved direction:** `direction-approved.md` — user chose *A · Instrument panel (Recommended)* on 2026-10-28. The canonical prototype is consolidated in `design/PocketAgents — Mobile UI Prototype.html`.

---

## 2. Principles

1. **Show the machine, then the conversation.** Home answers *what is this phone doing and when will it do it again* before it shows chat. Chat is one tab, not the product.
2. **One accent, one meaning.** Orange `#FF5A1F` means *a human must decide something*. It is never a brand flourish, a link colour, or a hover state.
3. **Paper is for decisions; screen is for the machine.** Dark screen = telemetry, steps, logs. Paper `#F2F0E9` = keys, the draft you are about to send, the confirmation slip. A paper surface is always something you can act on or that just happened.
4. **Every state is visible.** ASLEEP, WAKING, ACTIVE, IDLE, SLEEPING each have their own composition, LED colour, and verb set. Nothing changes silently.
5. **Typography carries state.** The countdown is the only Doto; data is mono; prose is grotesk. If a string is machine output, it is mono and usually uppercase. If it is a human voice, it is sentence case.
6. **Calm is subtraction.** No gradients in the app, no shadows, no glass, no ornamental icons, no avatars. The only motion is a pulse on the running step, a 180 ms sheet, and a confirmation slip.

---

## 3. Foundations

### 3.1 Colour

The palette is a physical object palette: a grey board, a near-black screen, one sheet of paper, three signal lamps, one action.

| Token | Hex | Role | Contrast |
| --- | --- | --- | --- |
| `--screen` | `#101311` | App background, all screens | — |
| `--screen-2` | `#171B16` | Bottom sheet, raised surface | 1.09 : 1 vs screen |
| `--inset` | `#191D18` | Inset cards, inputs, keys, tool chips | 1.15 : 1 vs screen |
| `--line` | `#2A2F29` | Section rules, tab top border | 1.45 : 1 |
| `--line2` | `#22261F` | Row hairlines, card borders | 1.25 : 1 |
| `--paper` | `#F2F0E9` | Primary text, primary key, toast slip | **16.4 : 1** on screen |
| `--muted` | `#9AA197` | Secondary labels, sub-readouts | **7.05 : 1** |
| `--dim` | `#899084` | Metadata, step notes, tool details | **5.69 : 1** |
| `--faint` | `#8C948A` | Axis labels, timestamps | **5.98 : 1** |
| `--orange` | `#FF5A1F` | **Needs you**: pending, expiry, ask bar, toast dot | **6.0 : 1** |
| `--green` | `#5FAE74` | Done, idle-healthy, approved | **6.94 : 1** |
| `--amber` | `#D9A43B` | Running, next wake, write-tier ask | **8.3 : 1** |
| `--red` | `#E0604C` | Destructive, decline, stop | **5.29 : 1** |
| `--ink` | `#1A1C1A` | Text on the grey board | **9.93 : 1** on `--panel` |
| `--panel` | `#C7C5BE` | Board / light-theme surface | — |

Working colours not in the root variables:

| Hex | Use |
| --- | --- |
| `#1D221C` | User message block background |
| `#333A30` | User block border |
| `#20251F` | Key default fill |
| `#394034` | Key default border |
| `#3A4038` | Off LED, inactive tab dot |
| `#262B24` | Wake-plan bar track, model-mix track |
| `#8E9A84` | Model-mix fill |
| `#211D16` / `#3F382A` / `#C9BFA6` | Stale-memory warning block (bg / border / text) |
| `#12140F` | Ink on paper keys and the toast slip |
| `#160A04` | Text on the orange ask bar (6.2 : 1) |
| `#F0A08F` | Danger text on dark red key (`#1a1010`, 9.0 : 1) |

Rules

- Only one orange element per viewport. On Home it is the ask bar; in Chat it is the approval card; in Approvals it is the external-send risk row and expiry. If two compete, the lower-priority one becomes amber or paper.
- Green is confirmation, never "success decoration". A green LED with no label is allowed only in the header row.
- Risk tiers are colour + word: external = orange, write = amber, destructive = red + striped edge. Never colour alone.
- The board (grey) is the only light surface in the system. The app never uses a light background in v1 dark console; a light theme is defined in §9.

### 3.2 Type

Three families, each with one job. All are embedded as subset WOFF2 in the prototype; the Compose build should ship the same families as resources.

| Family | Weights | Job | Notes |
| --- | --- | --- | --- |
| **Doto** | 700 | The countdown only | Dot-matrix, tabular. Never used for words longer than a time. |
| **Space Grotesk** | 400 / 500 / 700 | Titles, prose, memory titles, sheet heading | Tight tracking on large sizes. |
| **JetBrains Mono** | 400 / 500 | Every label, value, step, chip, row, key, tab | Uppercase labels; sentence case only in English prose. |

Scale

| Role | Size / line | Tracking | Family | Example |
| --- | --- | --- | --- | --- |
| Readout | 70 / 0.92 | +.015em | Doto 700 | `7:11:47` |
| Screen title | 38 / 1.05 | −.03em | Grotesk 500 | `Inbox triage` |
| Agent name | 30 / 1.1 | −.02em | Grotesk 500 | `Lead Gen` |
| KPI value | 21 / 1.2 | −.01em | Grotesk 500 | `$0.41` |
| Sheet title | 19 / 1.25 | 0 | Grotesk 500 | `Espresso pods for your shop` |
| Body | 15 / 1.45–1.5 | 0 | Grotesk 400 | message text, gate title (500) |
| Memory title | 14 / 1.35 | 0 | Grotesk 500 | `24 target stores in Berlin + Hamburg` |
| Note | 13 / 1.45 | 0 | Grotesk 400 | mode explanation, clocksub |
| Label | 12 / 1.4 | +.04–.10em | Mono 400/500 | `NEXT WAKE 08:00 · INBOX TRIAGE` |
| Micro-label | 12 / 1.2 | +.10–.14em | Mono 400 | section headers, tab labels |

Rules

- **12 px is the floor.** Nothing in the app is smaller. The board harness also uses 12 px captions.
- Machine strings are uppercase mono with tracking; sentences keep normal case. Do not uppercase prose.
- Numbers are tabular in Doto and mono. Money always two decimals; times always 24 h `HH:MM`; durations `1m42s`; token counts `38.2K`; memory counts with thousands separators.
- Long titles wrap, never truncate with an ellipsis unless the row has a fixed one-line contract (channel rows, run rows).
- The dot-matrix readout is reserved for time-to-next-wake. Using it for anything else destroys its meaning.

### 3.3 Space, grid, shape

- **Base unit 4 px**, rhythm 8 px. Screen padding **14 px** left/right; row padding 8–10 px vertical; section gap 11–14 px.
- **Device**: 412 × 892 logical; status bar 32; gesture area 24; content 836; screen radius 36; bezel 10 px at radius 44. The board around it is not part of the app.
- **Hairlines, not shadows.** 1 px `--line` between sections; 1 px `--line2` between rows. No elevation inside the app. The toast slip and the device frame are the only shadows in the prototype.
- **Radii**: 3 px inputs/keys/chips, 4 px KPI/Tab/toast, 5 px gate/user block, 6 px sheet. Nothing is pill-shaped except the gesture bar.
- **The left rail** (356–380 px) is a board harness: lifecycle switcher, try-list, live state table, token swatches. It is not part of the Android app and must not be ported to Compose.
- **8 px grid** on the grey board only, at 4.5% ink. It reads as material, not as a layout grid.

### 3.4 Motion

| Event | Duration | Easing | Notes |
| --- | --- | --- | --- |
| Key press / hover | 120 ms | linear | background and border only |
| Toast slip | 180 ms in, 2.4 s hold | ease-out | slides down 6 px; `pointer-events:none` |
| Sheet | 180 ms | ease-out | from bottom, 80 % scrim |
| WAKING → ACTIVE | 2 300 ms after tap | — | boot steps animate, then auto-transition |
| SLEEPING → ASLEEP | 1 700 ms after tap | — | "flushed" toast on completion |
| Running step LED | 1 100 ms | ease-in-out | opacity 1 → .35 → 1, infinite |

- No spring physics, no bounce, no page-load choreography. The machine is already on; the UI only reports changes.
- `prefers-reduced-motion`: disable the LED pulse and the toast slide; keep the state transitions (they carry information).

### 3.5 Iconography

- Status uses **LED dots** (7 px, 2 px ring at 14 % of the colour), not icons.
- The only SVGs are the Android status bar (signal, Wi-Fi, battery) and the search glyph. No icon font, no emoji, no logo marks inside the app.
- Direction is carried by words and arrows in copy, not by chevrons on every row.

---

## 4. Components

### 4.1 Frame

Status bar 32 px (time left, radios right, colour follows the screen), centred punch 14 px, gesture bar 24 px with a 100 × 4 paper pill at 50 % opacity. The app is edge-to-edge behind the status bar only if the Compose build keeps the same contrast; the prototype paints a solid `--screen` bar.

### 4.2 Screen header

`LABEL · LABEL` left, state right. 12 px mono, `--muted`; the right side carries a 7 px LED and the state word in `--paper`. Bottom hairline `--line`.

State → LED map: ASLEEP/SLEEPING/IDLE `off`; WAKING `amber`; ACTIVE `green`; needs-you `amber` regardless of lifecycle.

Do not repeat the state in the header and the body. On Home the body owns it; on Chat/Agent the header owns it; on Approvals/Memory the header shows counts instead.

### 4.3 Readout

Doto 70 px `HH:MM:SS` + 13 px mono sub-line `NEXT WAKE 08:00 · INBOX TRIAGE`. The digits update every second; the sub-line does not.

- The readout only appears in ASLEEP and SLEEPING. It is the hero of the calm state.
- Below it, a 3-up KPI row: `00:26 LAST RUN`, `$0.41 SPEND 24H`, `3 ASKS`. Values 21 px, labels 12 px mono.
- Do not add a fourth KPI. If a number matters more, it belongs in the wake plan or the ask bar.

### 4.4 Wake plan

24 vertical bars in a 54 px strip, one per hour, aligned to the bottom. Height 34 px for a wake hour, 10 px for a sleep hour; 3 px gaps; colours: `#262B24` idle hour, `#5B6654` past wake, `--amber` next wake, `--paper` current hour.

Header: `WAKE PLAN · 24H` + `5 WAKES · 38.2K TOK`. Axis: `00 06 12 18 24` in 12 px.

The plan is a read, not a control. Tapping it does nothing in v1; schedule editing lives in the Agent screen.

### 4.5 Lifecycle body

Shared skeleton for WAKING / ACTIVE / IDLE:

1. 12 px mono label with LED: `RUNNING · WAKE 08:00`
2. 38 px Grotesk title — the verb of the state: `Power on`, `Inbox triage`, `Waiting`
3. 12 px mono sub-line with elapsed time and progress
4. `.steps` ledger: 14 px dot · 12 px mono label · right-aligned value
5. Two keys, side by side, equal width

Step states: `ok` green dot, `run` amber dot + pulse, pending hollow `#3A4038` dot. Completed steps keep their value (e.g. `18 RESULTS`) so the ledger reads as a record.

Verbs are state-specific and never reused:

| State | Title | Keys |
| --- | --- | --- |
| ASLEEP | (readout) | `WAKE NOW` / `OPEN CHAT` |
| WAKING | `Power on` | `CANCEL WAKE` / `SKIP TO ACTIVE` |
| ACTIVE | `Inbox triage` | `STOP` / `OPEN CHAT` |
| IDLE | `Waiting` | `SLEEP NOW` / `AGENT` |
| SLEEPING | (readout, "SUSPENDING NODE") | — |

### 4.6 Key

| Variant | Fill | Border | Text | Use |
| --- | --- | --- | --- | --- |
| `key` | `#20251F` | `#394034` | paper | secondary action |
| `key.primary` | paper | paper | `#12140F` 600 | the one next action |
| `key.danger` | red | red | `#160A07` 600 | confirmed destructive |
| `key.arm` | `#2A1713` | `#5A2A22` | `#F0A08F` | first step of a two-step |
| `key.ghost` | transparent | `#394034` | paper | low-emphasis |

Height 37–40 px visual in the prototype. **Production target: 48 dp minimum touch area** — keep the visual 38 dp and add 5 dp of padding to the hit target. Keys are mono 12 px, letter-spacing .06em, uppercase. Never put an arrow at the end of a key.

### 4.7 Tabs

Five equal cells: `HOME CHAT ASKS MEMORY AGENT`, 12 px mono, a 5 px dot above the label. Active: `#252B23` fill, `#3B4238` border, paper text and dot. Badge: orange count at top-right of ASKS.

The tab bar is docked to the bottom on every screen. Home wraps the ask bar and tabs in `.homefoot` so the bar sits directly above the tabs, not floating in the content flow.

### 4.8 Ask bar and clear line

Full-width orange key: `3 APPROVALS WAITING` left, bold `OPEN` right. Mono 12 px, `#160A04` text. One per Home, always directly above the tabs.

When nothing is pending: a 12 px mono line with a green LED — `ALL CLEAR · NEXT WAKE 08:00`. No illustration, no celebration.

### 4.9 Gate card (approval)

Structure top to bottom:

1. LED + risk label (`EXTERNAL · SEND`, `WRITE · ASK ONCE`, `DESTRUCTIVE · ALWAYS ASK`); expiry right in amber when applicable
2. 15 px Grotesk title, the action in plain language
3. 12 px mono meta: payload, size, irreversibility
4. Key pair: `DECLINE` outline + `APPROVE` paper

Destructive variant: 4 px left stripe of alternating `--red` / `#7A2C20` 6 px bands, `#5A2A22` border, warm-red wash. Its approve key is `APPROVE · 2 STEP` (`key.arm`); pressing it swaps the same key to `CONFIRM DELETE` (`key.danger`) and nothing happens until that second press. The prototype keeps the armed state until the next render; production should disarm on navigation or after 10 s.

Expiry is always absolute (`EXPIRES 00:56 · 8 MIN`), never a progress bar.

### 4.10 Message blocks (PRD §18)

User block: `#1D221C`, 1 px `#333A30`, radius 5, 56 px left inset, 12 px padding. `YOU · 00:24` tag 12 px mono `#A8AFA4`; body 15 px. No tail, no bubble arrow.

Agent block: no background. 12 px mono `LEAD GEN · 00:26` with amber LED, then 15 px prose. Attached blocks stack 6 px below.

Tool chip: inset row, 12 px mono; name left (500), duration next (`2.4s`), result right (`18 SENT`). Collapsed by default; tap expands inputs/outputs. Never hide a write/destructive tool call — the chip is the audit trail inside the conversation.

Approval card: 1 px orange border, 4 % orange wash, radius 4. Header `APPROVAL REQUIRED` / `EXPIRES 00:56`, 15 px question, 12 px mono payload, keys `REVIEW DRAFT` + `APPROVE`. After approval the card is replaced by a one-line green record: `APPROVED · SEND EMAIL · LOGGED 00:48`.

Block catalogue to implement (status in the prototype):

| PRD block | Component | In demo | Notes |
| --- | --- | --- | --- |
| Markdown | `AgentText` | partial | 15 px, 1.5 line, max 68 ch; headings become 15 px 500, no display sizes inside chat |
| Code | `CodeBlock` | — | `#12150F`, 13 px mono, language label 12 px, copy key; horizontal scroll, never wrap |
| Table | `TableBlock` | — | inset surface, 12 px mono, first column left, numbers right; "expand" opens landscape sheet |
| Math | `MathBlock` | — | 17 px, paper, centred, tap for source |
| Images / files | `FileChip` | — | 56 px thumb or 3-letter type tag, filename 13 px, size 12 px mono, open/share keys |
| Link preview | `LinkCard` | — | 72 px row: source 12 px mono, title 14 px, host 12 px; no large hero images |
| Tool chip | `ToolChip` | yes | see above |
| Approval card | `ApprovalCard` | yes | see above |
| Plan / progress | `PlanCard` | home only | chat version: checklist rows, live `run` dot, current step at top |
| Artifact | `ArtifactCard` | — | 12 px mono type (`HTML · 12 KB`), open in sandboxed WebView, save/share |

Streaming: render the open block at ~30 Hz, keep completed blocks immutable; new blocks attach without reflowing prior ones. Long-press a message for copy / retry / branch / save-to-memory; a single tap on a tool chip expands it.

### 4.11 Composer

Inset input 41 px, 12 px mono placeholder `TYPE OR STEER`, paper `SEND` key 70 px. Enter sends. Attachments and slash suggestions open above the composer, never over the thread. While the node is ASLEEP, sending is allowed: the message is queued, the node wakes (state `ACTIVE`), and the confirmation slip says `WOKEN BY YOUR MESSAGE` (PRD §6).

### 4.12 Draft sheet

Bottom sheet on the dark screen, 16 px margin, radius 6, 80 % scrim. Header `DRAFT · OUTREACH.EML` + `3.1 KB · 24 RECIPIENTS` in 12 px mono; 19 px title; body in a `#12150F` well, 13 px mono, 1.65 line, max 240 px scroll; keys `CLOSE` + `APPROVE & SEND`. The sheet is a paper object: it is the only place where long-form content is read before an irreversible act.

### 4.13 Toast slip

Paper chip, 12 px mono, orange 5 px dot, anchored top-right inside the screen, replacing the header's right label for 2.4 s. `pointer-events:none`. Copy is a completed verb, not a sentence: `APPROVED · LOGGED TO AUDIT`, `AWAKE · 3 TOOLS ATTACHED`, `SUSPENDED · 41 MB FLUSHED`, `WOKEN BY YOUR MESSAGE`.

Why top-right: a bottom snackbar collides with the ask bar and the composer; a full-width banner costs 40 px of layout. The slip is read as a stamp on the panel, which matches the concept.

### 4.14 Rail (harness only)

Lifecycle keys (5), try-list (5 prompts), live NOW table (state, next wake, countdown, pending, spend, memory), type/colour spec, footer. It exists to prove the states and must not ship to Android.

---

## 5. Screens

PRD §4.7 lists seven screens. The prototype ships five by deliberate merge (resolved 2026-10-28, gap A7): Usage lives in the Agent screen (model mix + runs), Health lives in Home (state, countdown, system rows), and **Jobs has no screen yet** — schedule CRUD UI is tracker T2.12 with the `config.*` frames (D16), and the F35 pause-all switch ships with the Health screen work (T2.13). Block rendering is split D4-style: the four blocks this file demos visually (markdown, tool chip, approval card, plan card) are MVP; code/table/math/file/link-preview/artifact have component specs here but get their prototype passes in T2.14.

### Home — five compositions

| Life | Body | Bottom |
| --- | --- | --- |
| ASLEEP | readout, KPI, wake plan, `WAKE NOW`/`OPEN CHAT`, system, channels | ask bar + tabs |
| SLEEPING | same as ASLEEP, sub-line `SUSPENDING NODE` | ask bar + tabs |
| WAKING | label, `Power on`, 4 boot steps, `CANCEL WAKE`/`SKIP TO ACTIVE` | ask bar + tabs |
| ACTIVE | label, `Inbox triage`, 4 run steps, `STOP`/`OPEN CHAT` | ask bar + tabs |
| IDLE | label, `Waiting`, 3 result steps, `SLEEP NOW`/`AGENT` | ask bar + tabs |

System block (3 rows: NET / BATTERY / MEMORY) and Channels (LEAD GEN, INBOX, WATCH, MEMORY with next run) appear in every life. The ask bar is the only element that changes colour with pending decisions; everything else is stable.

### Chat

Header state (`NEEDS YOU` / `WORKING` / lifecycle) with active agent badge → thread (bottom-anchored; first child margin-top:auto) → quick starter chips (`⚡ SYSTEM HEALTH`, `◈ SEARCH MEMORY`, `⬡ SCHEDULE BACKUP`, `⚙ CLI AGENT`) → composer → tabs. The thread scrolls to the bottom on send and on approval so the newest block is visible. The approval card is inline; approving it writes a record line into the thread and, if the node was asleep, moves it to IDLE and appends the executed tool call.

Messages display the agent's DiceBear avatar badge (`bottts-neutral`, `shapes`, `pixel-art`, `identicon`) with a local procedural glyph fallback. Code blocks render in monospaced format with a 1-tap "COPY" action.

### Approvals

Header `APPROVALS` + `3 PENDING · 1 EXPIRES`. Gates ordered external → write → destructive. Then `RECENT DECISIONS` (3 rows, 24 h), the policy paragraph, and a footer `REVIEWED 24H · 7` / `ASK MODE · EXTERNAL`. Empty: `ALL CLEAR · NOTHING WAITING`.

### Memory

Header stats → search → namespace segment (`PROJECT · LEAD-GEN` / `GLOBAL`) → rows (title 14 px, score 12 px mono, path + age, PIN key) → stale warning (412 rows, REVIEW) → index stats (FTS5 / VEC). Search filters live; pin toggles persist for the session. Prune routes to the existing destructive ask instead of duplicating it.

### Agent

Agent profile switcher (e.g., `LEAD GEN`, `RESEARCH SCOUT`, `CODE REVIEWER`) → **Avatar Customization** (DiceBear hero preview with style pills `BOTTTS`, `SHAPES`, `PIXEL-ART`, `IDENTICON`, re-roll seed, and accent color dots) → **Persona / Base System Prompt** (monospaced textarea with 1-tap presets `ASSISTANT`, `LEAD GEN`, `REVIEWER`, `SCOUT`, backed by SQLite `agents.instructions`) → **Modular Skills Matrix** (interactive toggle rows for `WEB.SEARCH`, `SHELL.EXEC`, `DEVICE.HEALTH`, `MEMORY.SEARCH`, `CLI.AGENT`, backed by SQLite `agent_skills`) → approval mode segmented keys (`PLAN ONLY`, `ACCEPT EDITS`, `ASK FIRST`) + one-sentence consequence → recent runs last 5 → colophon `POCKETAGENTS ENGINE / MODEL`.

Approval modes (PRD §8): `PLAN ONLY` (proposes, executes nothing), `ACCEPT EDITS` (workspace writes run; sends/deletes ask), `ASK FIRST` (every call asks). The note under the keys must state the current mode's consequence in one sentence; never rely on the label alone.

---

## 6. Content and voice

- **Keys are verbs, three words max.** `WAKE NOW`, `OPEN CHAT`, `REVIEW DRAFT`, `CONFIRM DELETE`, `SLEEP NOW`.
- **Destructive keys name the object**: `CONFIRM DELETE`, not `YES` or `OK`.
- **Status is a noun + number**: `3 PENDING · 1 EXPIRES`, `18 OF 24 FOUND`, `41 MESSAGES`.
- **No exclamation, no "Oops", no "Let's", no emoji.** The machine is competent; the copy is flat.
- **Errors** state what happened, what was kept, and the next action: `DECLINED · LOGGED TO AUDIT`, `NO MATCH IN PROJECT`, `WAITING · 3 ASKS`.
- **Nothing is invented.** In the prototype the data story is fixed (see §8); in production every number comes from SQLite or the runtime, and empty states are honest (`NO MATCH`, `ALL CLEAR`).
- **Privacy is a caption, not a badge**: `RUNS ON THIS PHONE / NOTHING LEAVES IT`.

---

## 7. Accessibility

- **Contrast**: all text ≥ 4.5 : 1 against its real background; the lowest pairs in use are red 5.29, `--dim` 5.69 and orange 6.0. Hairlines are decorative and may fall below 3 : 1.
- **Size**: body 15 px, labels 12 px, nothing smaller. At 200 % font scale the layouts must switch to scroll rather than truncate; the mono label floor becomes 12 sp and rows grow.
- **Touch**: visual keys 38 dp, hit area 48 dp. Tab cells are 62 × 74 dp. The gate key pair is the largest target on the screen.
- **Colour is never the only signal**: each LED has a word; each risk tier has a label; pending has a count; destructive has a stripe and two-step text.
- **TalkBack**: the readout is one node, `Next wake in 7 hours 11 minutes`; steps announce state (`completed`, `running`); the toast is a polite live region; the LED is hidden from accessibility and the state word is announced instead.
- **Motion**: honour reduced motion; the state changes remain because they are information.
- **Focus**: every key is reachable in reading order; the sheet traps focus and restores it on close.

---

## 8. Data story (keep demos coherent)

| Fact | Value | Appears |
| --- | --- | --- |
| Now | 00:48 | status bar, chat timestamps |
| Next wake | 08:00 · inbox triage | readout sub-line, rail |
| Countdown | 7:11:47 at open | readout, rail |
| Approval expiry | 00:56 (8 min) | chat card, approvals |
| Spend 24 h | $0.41 (Lead Gen $0.32) | KPI, runs |
| Memory | 1,284 rows · 61 files · FTS 1.4 MB · VEC 2.1 MB | home, memory |
| Schedule | 5 wakes (00, 08, 12, 18, 22) · 38.2K tokens | wake plan |
| Agent runs | 00:26, 23:10, 22:10, 18:00, 12:00 | agent, chat |
| Pending | email (external), csv-tools (write), 412 rows (destructive) | home, chat, approvals |

If a standalone screenshot is taken, freeze the clock at 00:48 and the countdown at 7:11:47.

---

## 9. Light theme (Material 3 requirement, PRD §18)

The console is dark-first because it is a machine panel. A light theme is a paper inversion of the same semantics, not a second design:

| Token | Dark | Light |
| --- | --- | --- |
| background | `#101311` | `#F2F0E9` |
| surface | `#191D18` | `#E9E6DE` |
| surface variant | `#171B16` | `#FFFFFF` |
| on background | `#F2F0E9` | `#1A1C1A` |
| on surface variant | `#D6D9CE` | `#2C2E29` |
| outline | `#2A2F29` | `#CFCBC1` |
| primary (needs you) | `#FF5A1F` | `#C2410C` (text-safe on paper) |
| success | `#5FAE74` | `#2F7A47` |
| warning | `#D9A43B` | `#8A5A00` |
| error | `#E0604C` | `#A83224` |

Dynamic colour (Material You) may tint system chrome but must not remap the four signal colours; they are meanings, not a palette. The readout, mono labels, hairlines and paper keys survive inversion unchanged in role.

---

## 10. Compose / Material 3 mapping

### Theme

```kotlin
PocketAgentsTheme(darkTheme = true) {
  // colorScheme: the table in §3.1 / §9
  // typography: readout = Doto, display/title/body = Space Grotesk, label = JetBrains Mono
  // shapes: small 3.dp, medium 4.dp, large 6.dp
}
```

- Do not use `MaterialTheme.typography` defaults for the readout; define a custom `ReadoutStyle` with `fontFeatureSettings = "tnum"`.
- `WindowCompat.setDecorFitsSystemWindows(window, false)`; draw the status bar in `--screen` (dark) or `--paper` (light); gesture inset 24.dp.
- Keep the frame at 412 × 892 as the reference for screenshots, but all layouts are constraint-based (`fillMaxWidth`, weights), not absolute.

### Composables

| UI | Compose |
| --- | --- |
| Screen header | `Row` + `Text`/`Led` (Canvas circle) + `HorizontalDivider` |
| Readout | `Text` Doto `displayLarge`; use `basicMarquee` never — the digits must not move |
| KPI row | `Row` with three `Surface(tonalElevation = 0.dp, shape = 4.dp)` |
| Wake plan | `Canvas` drawing 24 rounded rects; data from `ScheduleState` |
| Lifecycle panel | `AnimatedContent(targetState = lifecycle, transitionSpec = fadeIn(180) togetherWith fadeOut(120))` |
| Step ledger | `Column` of rows; `run` dot animated with `rememberInfiniteTransition` (respect animator duration scale) |
| Ask bar | `Button` with `containerColor = Orange`, `contentColor = OnOrange`, full width |
| Tabs | `NavigationBar` is too tall and too rounded; build a custom row of 5 `Surface` keys |
| Gate card | `Card(shape = 5.dp)`; destructive stripe via `drawBehind` |
| Message list | `LazyColumn` with `reverseLayout = true` or scroll-to-bottom on new item; keys per message id |
| Blocks | `sealed interface MessageBlock`; one composable per block, `key(block.id)` |
| Tool chip | `Surface` + `Row` + `AnimatedVisibility` for the expanded payload |
| Composer | `BasicTextField` in a `Surface`, `KeyboardActions(onSend)`; attach/slash as `DropdownMenu` above |
| Draft sheet | `ModalBottomSheet` with 6.dp top shape; `Scaffold` scrim 80 % |
| Status slip | Custom `Box` aligned `TopEnd`, `graphicsLayer` offset animation; `semantics { liveRegion = Polite }` |
| Approval two-step | `var armed by remember(id) { mutableStateOf(false) }`, reset in `LaunchedEffect` with 10 s delay |

### State

```
LifecycleState { ASLEEP, WAKING, ACTIVE, IDLE, SLEEPING }
ApprovalMode { PLAN_ONLY, ACCEPT_EDITS, ASK_FIRST }
RiskTier { READ, WRITE, EXTERNAL, DESTRUCTIVE }
```

- The UI never invents a state: it renders `lifecycle` from the supervisor and `pending` from the runtime. The wake countdown is derived from `nextWakeEpoch`, not stored.
- On `approval.request`, insert the card at the end of the thread and raise the ASKS badge; on `approval.decide`, replace the card with the audit record.
- When the node is ASLEEP and the user sends `chat.send`, show the queued state, wake the node, and append the `WOKEN BY YOUR MESSAGE` slip (PRD §6).

### Rendering budget (PRD §18)

- 30 Hz max for the streaming block; 60 fps scrolling; markdown/code/table parsing off the main thread; recent messages in memory, older pages from SQLite.
- The LED pulse and the countdown are the only continuous animations. Do not animate the wake-plan bars.

---

## 11. Anti-slop rules

Do not add, even if a template suggests it:

- Purple/indigo gradients, glassmorphism, glow, neon.
- Emoji icons, sparkle "AI" marks, robot mascots, avatars.
- Cream + serif + terracotta; beige "calm AI" landing-page palettes.
- Rounded 24 px cards on every surface; same card repeated with a left colour bar.
- Chat bubble tails, typing dots with three bouncing circles, skeleton shimmer.
- Uppercase eyebrows above every heading *as decoration*. (Here the mono labels are the interface itself — they carry values and state — not an eyebrow.)
- `01 / 02 / 03` numbering unless the content is a real sequence. The steps ledger is a real sequence; the gates are ordered by risk; the rail's TRY list is not numbered.
- Arrow `→` at the end of buttons or links.
- Fake logos, testimonials, user counts, or metrics.
- Colour-only status; icon-only controls without a label.

Deliberate, documented exceptions: the all-caps mono label language (it is the instrument), the `·` separators (they separate real values: `WEB.SEARCH · 2.4s · 18 RESULTS`), and one Doto readout (time is the one thing the machine owns).

---

## 12. Coverage

| Area | Prototype | Next |
| --- | --- | --- |
| Lifecycle | 5 states, auto transitions, toasts | wire to supervisor events |
| Home | readout, KPI, plan, system, channels, ask bar | schedule editing |
| Chat | text, tool chips, approval card, composer, draft sheet, send-wakes | markdown, code, table, image, link, plan, artifact blocks; reply/edit/branch/save |
| Approvals | 3 risk tiers, two-step delete, expiry, decisions, policy | edit-before-approve, spend preview |
| Memory | search, namespace, pin, stale prune, index | semantic search, file viewer, delete flow |
| Agent | model mix, mode, runs, tools, disable | per-tool policy, spend caps, logs |
| Themes | dark console | light inversion + dynamic colour |
| A11y | contrast, labels, 12 px floor | TalkBack pass, 200 % font scale, 48 dp targets |

---

## 13. Files

| File | What |
| --- | --- |
| `design/PocketAgents — Mobile UI Prototype.html` | Final single-device prototype, fonts embedded, all keys live |
| `design/PocketAgents — Mobile UI Prototype.png` | Board screenshot (1500 × 1776 @ 1.5 dpr) |
| `design/PocketAgents — Mobile UI Prototype (v1).html` | Original prototype, preserved unchanged |
| `design/PocketAgents — Mobile UI Prototype.html` | Canonical interactive prototype (Direction A) |
| `design/layout-v2-spec.md` | Messaging layout adaptation spec (chat full-screen, Home as agent inbox) |
| `directions.md` | Six direction cards, selection, what is live in each draft |
| `direction-approved.md` | Gate record with the user's verbatim choice |

Run: open the HTML directly; no server, no network. The prototype is vanilla JS with a single `store` and `renderAll()`; state is per-session and resets on reload.

---

*PocketAgents design system v1 · direction A · 2026-10-28*
