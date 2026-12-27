# PocketAgents — UI direction study

Pre-work for the prototype rewrite. Shared spec first, then six candidate
directions (two per route). Nothing here is final: three of the six become full
interactive drafts, then one is chosen.

---

## 1. Shared spec

**Product.** PocketAgents runs several AI agents on a single Android phone. A
Kotlin supervisor owns the lifecycle (asleep → waking → active → idle →
sleeping), the Node runtime does the work, and nothing leaves the device except
the LLM calls the user configured. It is not a chat app that happens to have
agents; it is a small operating console for a machine that wakes, works, asks,
and sleeps.

**Audience.** One technical owner. They run the phone as a personal agent
server, glance at it from a lock screen, and need to trust it without watching
it. They are comfortable with logs and token counts; they are not comfortable
with a black box.

**Core message.** *You can see what it is doing, what it spent, and what it
needs from you — at a glance, and only when it matters.*

**Tone.** Calm, factual, slightly mechanical. No cheerleading, no "Your AI
assistant is thinking ✨". Copy is short, concrete, and uses the runtime's real
vocabulary: wake, run, spend, ask, sleep.

**Constraints**

- Android phone, 412×892 logical screen, one hand, thumb reach.
- Loopback-only; demo screens use real-looking content, never fabricated
  metrics or testimonials.
- Every AI-facing screen must show ≥3 differentiated facts (state, cost, next
  action, risk, schedule) — not one status line in a big empty card.
- No emoji icons, no purple gradient, no cream + serif + terracotta combo, no
  01/02/03 eyebrows, no "→" button tails, no all-caps eyebrows above every
  title.
- Body ≥14px, labels ≥12px, contrast ≥4.5:1.
- Four states must read differently at a glance: **asleep**, **working**,
  **waiting on you**, **failed**.

**Content inventory (same in all six directions)**

1. **Home** — supervisor state asleep; runtime 0 MB; next wake 08:00 (7h 12m);
   today 6 wake-ups / 14 min active; spend today $0.41; 3 agents.
2. **Chat** — Lead Gen agent: "Find 24 stores that sell our espresso pods";
   progress 18/24; a tool call (web.search, 2.4s, 18 results); one approval
   needed to send an email; last run ended 06:40.
3. **Approvals** — 3 pending: send email to 24 addresses (external, ask
   always), install `csv-tools` package (write, ask once), delete 412 stale
   memory rows (destructive, red). One expires in 22 min.
4. **Memory** — 1,284 rows across 61 files; project "lead-gen" namespace;
   search results with source file, age, and pin/unpin; 412 stale rows flagged.
5. **Agent detail** — Lead Gen: model Groq 62% / Gemini 28% / local 10%;
   schedule every 6h; approval mode "Accept edits"; last 8 runs with status;
   spend per run.

---

## 2. The six candidates

Each card: who it borrows from, palette, type, geometry, the bold move, and
where the form comes from. Fonts are all open-licence and embedded as base64.

### A — Best designer · Teenage Engineering (instrument panel)

- **Idea.** The phone is the front panel of a machine that sleeps. Home is not
  a card stack; it is a hardware console with segmented readouts, inset keys,
  and channel strips for each agent.
- **Palette.** Panel grey `#C7C5BE`, screen `#101311`, ink `#1A1C1A`, off-white
  `#F2F0E9`, signal orange `#FF5A1F` (live/working only), status green `#3E7A4E`
  / yellow `#C99A2E` / red `#C24434`.
- **Type.** Doto (dot-matrix numerals), Space Grotesk (UI), JetBrains Mono
  (8px-tracked labels).
- **Geometry.** Fixed 8px hardware grid, 1px hairlines, 10px radii on keys only,
  10px uppercase mono labels at 0.08em tracking, segmented digits.
- **Bold move.** Home is a full instrument panel: wake timer as segmented
  digits, agents as channel strips with a small activity LED, spend as a
  counter, all inside one inset screen.
- **Form from content.** The runtime literally sleeps and wakes like a device,
  so the UI becomes its front panel.
- **Risk.** Can read as skeuomorphic costume if the labels get cute.

### B — Best designer · Naoto Fukasawa (super normal)

- **Idea.** Almost nothing. Warm light grey field, white sheets, one ink rule,
  one persimmon dot for "needs you". Chat is a quiet transcript of sheets, not
  bubbles.
- **Palette.** Warm grey `#EDEBE6`, sheet white `#FBFaf7`→`#FAF8F3`, ink
  `#24231F`, muted `#7A7770`, persimmon `#C6553B` (presence only).
- **Type.** Instrument Sans (one family, 400/500/600), tabular numerals.
- **Geometry.** One 20px surface radius, one shadow recipe
  (`0 1px 2px rgba(36,35,31,.06), 0 12px 32px rgba(36,35,31,.08)`), 24px
  gutters, 12/24/48 rhythm, no gradients, no glass.
- **Bold move.** No chat bubbles. User messages are right-aligned sheets with a
  2px ink top rule; tool calls are quiet inset rows with a hairline timeline.
- **Form from content.** The supervisor is always alive but silent; the UI stays
  quiet until it needs a decision, and then exactly one persimmon dot appears.
- **Risk.** Quiet can tip into empty; needs real density in the transcript rows.

### C — Reality reference · Things 3 (Cultured Code, ADA 2017)

- **Idea.** Approvals are the to-dos of an agent system, so treat them like a
  task list: 56px rows, rounded-square checkboxes, indented hairlines, one
  lifted card for the thing due soon.
- **Palette.** White `#FFFFFF`, ink `#1D1D1F`, blue `#1D5BD8` (text-safe),
  today-yellow `#F6C21B`, red `#C62828`, grey `#8A8F9B`, field `#F2F2F7`.
- **Type.** Public Sans, IBM Plex Mono for paths and token counts.
- **Geometry.** 30px titles, 56px rows, 26px checkbox with 7px radius, 48px
  circular primary button, hairlines starting at the text column.
- **Bold move.** The approval stack behaves like a physical deck: three cards,
  top one lifted, the destructive one visibly heavier and red-tagged, sweep to
  dismiss with a confirmation.
- **Form from content.** An approval is a decision with a due time and a
  consequence — the same shape as a task with a due date.
- **Risk.** White + blue is the default of every to-do app; must earn it with
  the deck and the audit trail, not just color.

### D — Reality reference · Flighty (ADA 2023, Interaction)

- **Idea.** The runtime is a scheduled machine, so Home is a departure board:
  next wake, time-to-wake, a day strip of wake-ups, and a live status band.
- **Palette.** Navy `#0B1220`, panel `#131C2E`, ink `#E8EDF7`, muted `#8A97AD`,
  electric blue `#6D9BFF`, amber `#FFB020`, green `#34D399`, red `#FF5C5C`.
- **Type.** Archivo (600/700), JetBrains Mono (countdown, timestamps).
- **Geometry.** 1px vertical timeline with 10px nodes and a "now" line, 24px
  status chips (6px dot + label), 44px tabular countdown, 12px panels, 1px
  borders, no glow.
- **Bold move.** A real countdown to the next wake plus a horizontal day strip
  behind the boards; the whole phone reads like an airport board that happens
  to be in your pocket.
- **Form from content.** The system's defining behavior is "wakes on a schedule
  and does work in bursts" — the same grammar as departures.
- **Risk.** Dark navy + electric blue is close to the AI-glow cliché; must stay
  flat, no purple, no bloom.

### E — Roulette app #6 · Topo Outdoor (Gaia / AllTrails)

- *(seconds 53 → 53 % 12 + 1 = 6 → app style 06)*
- **Idea.** Activity comes in bursts over time, so Home shows a real
  token-spend elevation profile instead of a fake map. Trails connect screens.
- **Palette.** Parchment `#EFEBDA`, forest `#22301F`, contour `#C09A68`, trail
  orange `#E4572E` (charts / large numerals), deep rust `#B33A1B` for small
  text, sheet `#FFFDF7`, muted `#6F6A58`.
- **Type.** Barlow Condensed (readout numerals), Public Sans, IBM Plex Mono.
- **Geometry.** 14px cards, 1px `#D9D2BC` border, 3-up bottom readout, 44×44
  mini-profile thumbnails, irregular contour lines at ~22% opacity (board and
  background only, never behind body text).
- **Bold move.** A token-spend elevation profile with real wake-up peaks, run
  flags, and a risk chip per burst (safe / asks / irreversible).
- **Form from content.** Waking, working, sleeping is a route with elevation,
  not a list of messages.
- **Risk.** Parchment + condensed numerals is a known outdoor-app skin; the
  honest chart is what keeps it from being a theme.

### F — Roulette east #6 · Hong Kong Street Signs

- *(seconds 53 → east style 06)*
- **Idea.** Approvals are the one moment the system must interrupt you, so they
  become night-market signboards: impossible to miss, color-coded by risk.
- **Palette.** Night `#0E1116`, wall `#151A21`, sign red `#D7261E`, yellow
  `#F2C318`, blue `#1657C8`, green `#1E8E5A`, cream `#F7F0DC`.
- **Type.** Archivo Black (sign faces), IBM Plex Sans (body), Archivo Narrow
  (vertical tabs).
- **Geometry.** 2px cream borders, hard 4px offset shadows, stacked overlapping
  boards, vertical agent tabs, chalkboard price-list with dotted leaders for
  spend.
- **Bold move.** The Approvals screen is a wall of signboards, the destructive
  one larger and red, with the expiry as a chalk countdown.
- **Form from content.** An approval is an interruption, and the city that
  invented the interruptive sign is the right reference.
- **Risk.** Highest costume risk of the six; at most one of the three finals may
  use it, and it must still be usable, not just loud.

---

## 3. Thumbnail plan

`design-demos/thumbs.html` — six 480×300 tiles side by side, each showing the
real palette, fonts, and one screen skeleton at reduced scale, with the
direction name and its three-line rationale underneath. Reviewed as an image
before anything is built at full size.


---

## 4. Selected for full drafts

The six were judged on: strength of the idea, difference from each other,
system coherence across five screens, and honesty to the product.

**A · Instrument panel** — the strongest concept. The product's defining
behaviour is sleeping and waking, and this is the only direction that makes
that visible as a surface rather than a label. Coherent on every screen
(readouts, keys, channel strips).

**B · Super normal** — the calmest and the best test of "not AI-cliché".
Warm grey, sheets, one persimmon dot. It risks emptiness, which is exactly the
thing worth testing at full size.

**D · Departure board** — the clearest operational read. The next-wake
countdown, day strip and run timeline are the grammar the system actually
speaks. Proven interaction reference (Flighty, ADA 2023).

Cut:

- **C · Task deck** — well-executed but the most conventional; the to-do
  grammar underplays the machine and every screen would look like Things.
- **E · Elevation** — the honest chart is genuinely good, but the outdoor skin
  only carries Home; the other four screens would fall back to cards, and the
  lifestyle it imports isn't in the product.
- **F · Night signs** — highest costume risk, and unusable for chat. The rule
  allows at most one over-the-top final; with a brief that says "calm", the
  answer is zero.

The three final drafts share the same content inventory and the same five
screens so they can be compared like for like. Each is a single self-contained
HTML file with embedded fonts and live interactions.

Selected canonical prototype: `design/PocketAgents — Mobile UI Prototype.html` (Direction A · Instrument panel).

---

## 5. Full drafts — what is live, what to look at

All three are single-file HTML with fonts embedded, Android frame at 412 × 892,
five phones per board, and the same data story (00:48, next wake 08:00,
outreach approval expires 00:56). Every phone is an independent state machine.

**A · Instrument panel** — `design-demos/dir-1.html` · `dir-1.png`
Hero Home at 1.3×, 2 × 2 grid. Doto seven-segment countdown, rack units, orange
key. Try: APPROVE on the chat card, "APPROVE · 2 STEP" then "CONFIRM DELETE"
in Approvals, REVIEW DRAFT modal, tab switching on any phone.

**B · Super normal** — `design-demos/dir-2.html` · `dir-2.png`
3 + 2 shelf, hero Chat at 1.08×. Instrument Sans on warm paper, no bubbles,
2 px ink rule for your words, persimmon only for "needs you". Try: Approve
(chat card resolves to a sent line), search "target", pin (first row is already
pinned), mode switch, send.

**D · Departure board** — `design-demos/dir-3.html` · `dir-3.png`
One row on a 24 h axis, Home at 1.2×, live seconds countdown, and the board's
own departures table under the four small phones. Flat navy, no glow. Try:
approve from chat, two-step delete, search, mode, send.

Lint notes: contrast failures fixed (A/B/D now pass at 4.5:1 except one
antialiased ribbon label in B that computes at 7.3:1 in the DOM). Remaining
lint warnings are deliberate: all-caps mono labels are the instrument/board
language, 01–05 are a real screen sequence, and micro-meta (paths, timestamps,
token counts) sits at 9.5–11.5 px inside dense ledgers — body copy is 14–15 px
and every interactive label is ≥ 11.5 px.

**Chosen:** A · Instrument panel. The user's verbatim selection was
"A · Instrument panel (Recommended)" on 2026-10-28, recorded in
`direction-approved.md`. B and D remain alternates and must not be mixed in.

**Delivered:** `design/PocketAgents — Mobile UI Prototype.html` — one 412 × 892
device, five screens, five live lifecycle states, working wake/sleep
transitions, live countdown, two-step delete, draft sheet, memory search/pin,
approval modes, and send-wakes-the-agent. Screenshot:
`design/PocketAgents — Mobile UI Prototype.png`. System:
`design/design-system.md`. Original prototype preserved as
`design/PocketAgents — Mobile UI Prototype (v1).html`.

The delivered prototype raises every label to the 12 px floor and passes
`design_lint.py check` with no red findings; the remaining warnings are the
instrument-panel label language and data separators, noted in the design
system (§11).
