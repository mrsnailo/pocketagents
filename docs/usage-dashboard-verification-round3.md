# Usage dashboard independent verification — round 3

Reviewed 2026-11-10 in `/private/tmp/pocket-agents-usage`. Scope: current tracked diff excluding the generated runtime bundle, new usage tests, prior verification reports, `AGENTS.md`, the usage design, runbook and prototype dashboard/filter/run-detail functions. Only this report was changed by this verifier.

**Verdict: FAIL for complete U1–U3 acceptance; suitable for an explicitly incomplete handoff.** The latest Open chat fix resolves the identified cache prerequisite on the acknowledged success path. It does not supply the missing device acceptance or resolve the remaining accounting gaps. No visual score or 10/10 claim is supported.

## Latest Open chat fix

`MainActivity.kt:701` now calls `openUsageSession(agentId, sessionId)`. `ChatViewModel.kt:547` sends `sessions.switch` for the supplied nonblank target without looking it up in `uiState.sessions`. The runtime (`bridge/index.ts:2212–2235`) reads the actual session and rejects mismatched current-project/agent ownership before acknowledging and sending history. `handleSessionSwitched` checks the selected agent/project, adopts the acknowledged session and resynchronizes it. This removes the previous deterministic refusal to open a valid old/archived session absent from the inbox cache; the second `setSelectedAgent` is guarded and does not reset an already selected agent.

The added regression asserts the uncached request's session and agent, then injects a successful acknowledgement and checks the selected session. It is useful but was **not executed** in this review because its fixture requires a local listening socket. It does not test real runtime validation/history, rejection, connection loss or a subsequent session-list refresh.

Residual behavior worth carrying into the next fix/verification:

- A rejected `sessions.switched` is silently ignored by the existing handler (`ChatViewModel.kt:1080`). Navigation already opened the agent's remembered/latest conversation. A removed session or disconnect between loading usage and tapping Open chat can therefore leave a different conversation visible without an explanation. The new method does not establish a pending target or a retry/error state.
- `handleSessionsListed` (`ChatViewModel.kt:1067–1075`) still chooses a cached remembered/latest candidate when the current session is absent from the returned list. A later refresh/reconnect can replace an explicitly opened archived/older session. Verify that case before claiming durable session restoration. This is an existing selection policy exposed by the newly supported target path, rather than a regression in the ownership validation.

## Remaining accounting findings

1. **Paid token usage can still be recorded at zero monetary cost.** `bridge/index.ts:2952` uses `usage?.costUsd ?? 0`; the reviewed router has no model-catalog price fallback. A paid provider that reports token counts but no monetary cost yields zero cost with `estimated=0`. This contradicts design §3.2 and can understate budget spend. `memory.md` already identifies price fallback as deferred; that documents the gap but does not fulfill the design.
2. **The ledger still omits provider attempts before a candidate is selected.** Recording requires `selected` (`bridge/index.ts:2944`); `onCandidateUsed` runs after accepted text/completion in `router/model-groups.ts`. Failed/empty fallback attempts and cancellation before accepted content are absent from request/failure history. The new ledger tests invoke the callback directly, so their success does not prove per-attempt accounting.

These foundation gaps remain from round 2. Source inspection found no additional confirmed success-path regression caused specifically by the last Open chat edit.

## Evidence

Independently executed from `runtime/`:

```sh
node --import tsx --test test/unit/usage.test.ts test/unit/usage-v2.test.ts test/unit/usage-chat-ledger.test.ts
```

Exit **0**: **20 passed, 0 failed, 0 skipped**. Coverage includes rollups, grouping/filtering/paging, local-midnight Today, scoped zero spend, and mocked reported/estimated/interrupted final requests without a second whole-turn estimate. It does not establish live-provider counts, router fallback attempts, a real multi-round browser turn or Android navigation.

The orchestrator reports 25 direct usage/navigation JVM tests and cached Kotlin/Compose compilation passing. This verifier did not rerun those commands. Full runtime/Gradle gates, socket integration and ADB/emulator checks remain reported blocked by sandbox socket permissions; no successful complete build/test/device gate is inferred from partial checks. No commit is approved by this report.

## Prototype and acceptance gaps

- No emulator comparison at normal/320dp width or large font, keyboard/limits, scrolling, accessibility/touch targets, dark mode or the ≥600dp supporting pane. The pane exists in source; its rendered usability remains unknown.
- No real B7 Hacker News/Kilo turn demonstrating reported tokens, FREE attribution, all rounds, filtering and row → detail → the correct agent **and session**. Fixtures are separate evidence.
- Card skeletons and per-card error/retry states remain absent. A single loading bar/global error cannot represent independent card completion; initial loading still shows empty messages. Disconnection uses plain text that always claims last-loaded data, including before any successful load.
- Run timeline still lacks tool-call counts; the event model has no such field. Implement real data or record an explicit owner-approved scope adjustment.
- CSV exports only currently loaded activity rows and relative display times; the filename communicates loaded scope. Document creation/content and the intended full-range export expectation still need acceptance. Limit persistence/read-back/removal, all entry/back flows, refresh/reconnect and invalid/deleted-session Open chat need device evidence.

The first-round corrections remain visible in source: turn-detail correlation, bounded trend bins, fractional-cost scaling, actual document export, limit prefill/removal, estimated timeline labels and the supporting pane. These are implementation findings, not visual acceptance.
