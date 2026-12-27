# Usage dashboard — design (U1–U3)

Status: owner request 2026-11-09. Builds on the existing pipeline (`usage` daily table,
`UsageManager`, `usage.query` → `usage.summary`, `UsageScreen` under Node › Spending) instead of
replacing it. Ships after B7 (browser agent loop) because both touch `handleChatSend`.

## 1. Problem

The screen exists but its numbers are not trustworthy:

| Gap | Today |
|---|---|
| Tokens | Estimated as chars/4 over the whole message set, once per `chat.send` |
| Cost | `costUsd: 0` hard-coded for every chat/CLI call; only paid MCP tools record cost |
| Granularity | One daily row per (day, provider, model, purpose, project, agent); no request/turn/session |
| Coverage | Tool-loop rounds, summaries and compaction requests not recorded separately |
| Query | `usage.query {days}` → totals + by purpose/provider only; no by day/model/agent, no filters |
| Placement | Only reachable from Node › Spending; spec wants per-agent usage on the Agent screen |

With B7 a single turn can make 30–200 model requests, so per-request accounting is required, not
optional.

## 2. Principles (from research)

1. **Answer questions, not menus** (OpenRouter Activity): "How much did I use?", "Which agent/model
   used it?", "What exactly happened in that run?".
2. **KPI first on mobile**: 3–5 big numbers with delta vs previous period and a sparkline, two per
   row; one chart per scroll segment; detail behind tabs/sections, not stacked desktop panels.
3. **Filters are the interface**: range + agent/model/provider filters stay at the top; every
   breakdown row is also a filter.
4. **Tables for detail, lists on phones**: the request table is a compact row list with 3 visible
   columns; full fields in a detail sheet (supporting pane on large screens).
5. **Honest numbers**: real provider token counts when returned; estimates and free models are
   labelled, never silently mixed.

## 3. Data foundation (U1, runtime)

### 3.1 Request ledger
New global table `usage_events` (one row per model request or paid tool call):

```
id INTEGER PK, ts INTEGER (ms), project_id, agent_id, session_id, turn_id, round INTEGER,
route_kind ('api_provider'|'cli_agent'|'mcp'), provider, model,
purpose ('chat'|'tool_round'|'summary'|'compaction'|'job'|'sub_agent'|'embedding'|'cli_agent'|'tool'),
tokens_in, tokens_out, tokens_cached, tokens_reasoning, estimated INTEGER (0|1),
cost_usd_micros, free INTEGER (0|1), latency_ms, ok INTEGER, error_code, stop_reason
```
Indexes: `(ts)`, `(agent_id, ts)`, `(session_id, ts)`, `(model, ts)`.
Retention: 90 days of events; the existing daily `usage` table stays as the permanent rollup and
budget source (written in the same transaction).

### 3.2 Real numbers
- Tokens: read the provider `usage` object from the final SSE chunk (request
  `stream_options.include_usage` for OpenAI-compatible providers); Gemini `usageMetadata`.
  Fall back to the chars/4 estimate with `estimated=1`.
- Cost: provider-reported cost when present (OpenRouter `usage.cost`); otherwise a price table in
  the model catalog (`inputPerMTok`, `outputPerMTok`, `cachedPerMTok`); `:free`/keyless gateway
  models → `free=1`, cost 0.
- Every loop round, the pause summary and compaction requests record their own event (`round`,
  `purpose`), with the same `turn_id`.

### 3.3 Query API (bridge, additive)
- `usage.query { range: 'today'|'7d'|'30d'|'90d' | {from,to}, groupBy?: 'day'|'hour'|'model'|'provider'|'agent'|'purpose',
  filter?: { agentId?, provider?, model?, projectId?, purpose? } }` →
  `usage.summary { totals, previousTotals, series: [{bucket, tokensIn, tokensOut, costUsd, requests}],
  breakdown: [{key, label, tokens, costUsd, requests, share}], budgetStatus, freeShare, estimatedShare }`.
  Old `{days}` requests keep working (mapped to a range, old fields still returned).
- `usage.events { filter, range, cursor?, limit≤50 }` → `{ rows: [...event + agentName], nextCursor }`.
- `usage.turn { turnId }` → all rounds of one turn (for the run detail sheet).
- `budgets.get` / `budgets.set { scope, scopeId, kind, limit }` over the existing `budgets` table
  (adds kind `tokens_turn` used by B7's per-turn token budget).

## 4. Mobile UX (U2–U3, Android)

### 4.1 Placement
- **Settings › Usage & limits** (new row, icon `monitoring`): the full dashboard.
- **Node › Spending** row: opens the same screen (existing route).
- **Agent settings › Usage** row: "1.2M tokens · $0.00 this week" → dashboard pre-filtered to the agent.
- **Home header** `SPEND $x · N AGENTS` (spec) from real data; tap → dashboard.
- **Paused turn (`budget`)** footer links to the agent's budget setting.

### 4.2 Dashboard screen (single scroll, top to bottom)
1. **Top bar** "Usage" + overflow (Export CSV, Limits).
2. **Range** segmented button: Today · 7D · 30D · 90D (default 7D).
3. **Filter chips** (horizontal scroll): Agent ▾ · Model ▾ · Provider ▾; active filters show as
   filled chips with ✕; "Clear".
4. **KPI grid 2×2** (each tile: label, big number, Δ vs previous period, sparkline):
   Tokens (subtext "in 820K · out 410K") · Cost ("$0.00 · 100% free models") · Requests
   ("38 turns") · Avg latency. Estimated values show a `~` prefix and an info dot.
5. **Trend card**: stacked bars per bucket (in/out tokens), toggle Tokens / Cost; tap a bar →
   value tooltip; text summary under the chart for accessibility ("Peak: Tue, 410K tokens").
6. **Breakdown card**: segmented By agent · By model · By provider; ranked rows with avatar/icon,
   name, value, share %, proportional bar; tap row → applies that filter.
7. **Budget card**: daily cost limit progress (existing UI, restyled), per-turn token budget per
   agent with an Edit action → budgets sheet. Hidden if no limits and all usage free.
8. **Activity table** (data table): header row "Time · Agent / model · Tokens"; rows newest first,
   compact (time, agent avatar + model, `in→out`, cost or FREE badge, status dot); infinite paging
   via `usage.events`; sticky header. Tap row → **Run detail sheet**: turn timeline (each round:
   purpose, tokens, latency, tool calls count, stop reason), totals, "Open chat" (session link).
   On ≥600dp the detail is a supporting pane beside the table.

States: loading skeletons per card; empty ("No usage in this period" + range hint); disconnected
banner (shared component) with last-loaded data marked stale; error per card with Retry.

### 4.3 Visual rules
Material 3 Expressive tokens already in the app; numbers in JetBrains Mono 13sp for table cells
(owner override M466), compact formatting (1.2M, 820K, $0.03); no squeezed columns at 320dp
(weight + ellipsis; table hides latency column below 360dp); charts use primary/tertiary tonal
pair; dark mode verified.

## 4.4 Prototype
Interactive prototype: `design/PocketAgents — Mobile UI Prototype.html` → Settings › System ›
**Usage & limits** (also Node › Spending). It implements §4.2 with a synthetic 90-day ledger:
range, filter chips/sheets, KPI tiles with delta + sparkline, trend (tokens/cost, tap a bar),
breakdown (tap row = filter), limits, activity table with paging, run detail sheet with the
per-round timeline, CSV export stub. Use it as the visual reference for U3.

## 5. Phases & acceptance

| Phase | Scope | Acceptance |
|---|---|---|
| U1 | `usage_events`, real tokens/cost, per-round recording, migrations + retention | Unit tests: provider usage parsing (OpenAI-compat, Gemini, OpenRouter cost), estimate fallback flag, free flag, per-round rows share `turn_id`, rollup consistency |
| U2 | `usage.query` v2, `usage.events`, `usage.turn`, `budgets.*` | Integration tests for every groupBy/filter, paging, backward-compat `{days}` |
| U3 | Dashboard screen, entry points, run detail sheet, budgets sheet, CSV export | JVM tests for formatting/mapping; emulator at 320dp and large font: after the B7 Hacker News run the dashboard shows that turn's rounds with real Kilo token counts, FREE cost, agent filter works, row → run detail → Open chat |
