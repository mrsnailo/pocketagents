# Implementation queue

The single source of truth for what agents build next. Agents update this file through their PRs (see `docs/agent-runbook.md`). The owner only merges PRs.

**Status values:**
- `todo`: not started.
- `in-progress (<branch>)`: an agent is working on it.
- `in-review (#PR)`: a PR is open with a verification report.
- `merged (#PR)`: done.
- `blocked (<reason>)`: needs the owner. The reason says exactly what is needed.

A phase may start when its status is `todo` and every phase in **Depends on** is `merged`. Phases in different tracks can run at the same time in separate worktrees.

## Track `ui`: native renovation (spec: `docs/ui-renovation-implementation-spec.md`)

| Phase | Depends on | Status |
|---|---|---|
| R0 Foundations | — | merged (#26) |
| R1 App shell + navigation | R0 | merged (#27) |
| R2 Components + node shape | R0 | merged (#28) |
| R3 Agents (Home) + Node | R1, R2 | merged (#29) |
| R4 Asks queue + Undo (runtime `approvals.list`) | R1, R2 | merged (#30) |
| R5 Chat | R1, R2 | merged (#31) |
| R6 Memory | R1, R2 | merged (#32) |
| R7 Settings General | R1, R2 | merged (#33) |
| R8a Runtime: skills + MCP | — | merged (#35) |
| R8b Settings Skills/MCP/Agents + Agent settings | R7, R8a | merged (#36) |
| R9 Cleanup, a11y, performance | R3, R4, R5, R6, R8b | in-progress (ui/r9-cleanup-a11y-perf) |

## Track `browser`: browser automation (spec: `docs/browser-automation-implementation-spec.md`)

| Phase | Depends on | Status |
|---|---|---|
| B1.1 Finish B1 verification | — | merged (#34) |
| B2 Tasks, tools, acting | B1.1 | merged (#40) |
| B3 Risk policy, durability, audit | B2 | merged (#41) |
| B4 Takeover + Browser screen | B3, ui:R2 | todo |
| B5 Spaces + Settings › Browser | B4, ui:R7 | merged (#43) |
| B6 Site memory | B3 | todo |

## Track `tools`: autonomous tool use (spec: `docs/tool-access-improvement-spec.md`)

| Phase | Depends on | Status |
|---|---|---|
| M0 Safety/protocol foundation | — | merged (#21) |
| M1a Loop semantics, descriptors, turn state machine | M0 | todo |
| M1b Live single-provider tool round trip | M1a | blocked (needs a live call with the owner's provider key; the agent prepares everything, then asks the owner to run or approve the one live check) |
| M1c Read-only `web_search` loop | M1b | todo |
| M1d Parallel read-only, dedupe, cache | M1c | todo |
| M2a Key custody | M0 | todo |
| M2b `web_fetch` | M2a, M1c | blocked (owner question §10.1: HTTP allowlist for `web_fetch`) |

Browser tools only become usable by agents in normal chats after `tools:M1c` merges. Before that they are tested through the bridge `tool_call` frame.

## Track `usage`: usage dashboard (spec: `docs/usage-dashboard-design.md`)

| Phase | Depends on | Status |
|---|---|---|
| U1 Data foundation (runtime `usage_events`, real tokens/cost) | — | in-review (#54) |
| U2 Query API v2 (`usage.query` v2, `usage.events`, `usage.turn`, `budgets.*`) | U1 | todo |
| U3 Dashboard screen (Android, entry points, run detail, CSV) | U2, ui:R7 | todo |
