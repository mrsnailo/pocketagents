# Usage dashboard final independent verification

Reviewed 2026-11-10 against `AGENTS.md`, `docs/usage-dashboard-design.md`, and the prototype's dashboard, filter and run-detail functions. Implementation review was read-only; this report is the only verifier edit.

Verdict: **incomplete; not ready for full U1–U3 acceptance**. The central ledger fixes final-answer omission and duplicate turn estimates on the covered paths, but accounting and error-state gaps remain. Visual acceptance has not been performed.

## Concrete findings

1. **Paid requests without provider-reported monetary cost still become $0.** In `runtime/src/bridge/index.ts:2952`, cost is `usage?.costUsd ?? 0`. There is no catalog-price fallback in the reviewed router/usage path. A paid provider returning valid token counts but no `usage.cost` therefore records zero cost and `estimated=0`, defeating trustworthy cost totals and daily budget enforcement. U1 explicitly requires catalog pricing when monetary cost is absent. This is a remaining foundation gap, not a newly introduced regression.
2. **The ledger is per selected output-producing candidate, not per actual provider attempt.** `streamOnce` records only when `selected` is true (`bridge/index.ts:2944`), and the router invokes `onCandidateUsed` only after first text or valid completion (`router/model-groups.ts:187–213`). HTTP failures, empty responses and cancellation before first content are not recorded, including failed candidates preceding successful fallback. The request count and failure history under-report attempted provider work. The new three ledger tests mock `onCandidateUsed` directly, so they do not exercise this distinction.
3. **Open chat can silently open the wrong session for older usage.** The new `MainActivity.kt` callback invokes `ChatViewModel.switchSession(detail.sessionId)`, which returns immediately unless the target is already in `uiState.sessions` for the selected agent (`ui/ChatViewModel.kt:544`). The runtime's sessions list defaults to the latest 50 unarchived sessions across the project. A 90-day run can refer to an older or archived session outside that cache. Selecting that run opens the agent's latest/remembered conversation instead of the requested session. Use a target-session navigation path that asks the runtime to validate/switch the actual target rather than treating the cached inbox as authoritative.

## Improvements confirmed by source inspection

- Run-detail responses now match `turnId` before mutating selected detail; superseded detail responses are ignored.
- Hourly data is rebinned into 6/7/10/13 chart bars, and positive fractional costs scale against their actual maximum.
- CSV now uses Android's document creation flow and writes quoted fields off main. Its scope is **currently loaded activity rows**, reflected in the filename, not the full selected range.
- Limit editing pre-fills saved values, rejects invalid positive values and supports removal.
- Run timeline maps and displays estimated usage.
- Successful summary/activity replies no longer clear unrelated errors. Retry clears errors when it starts the next full request set. Per-card error isolation remains unimplemented.
- A ≥600dp supporting pane is now present in source; its actual width/large-text layout has not been verified on a device.
- Central `streamOnce` writes successful final answers, tool rounds, pause summaries, compaction and interrupted streams under the user-message turn ID. The extra whole-turn estimate is suppressed when an event was recorded.

## Evidence executed independently

From `runtime/`:

```sh
node --import tsx --test test/unit/usage.test.ts test/unit/usage-v2.test.ts test/unit/usage-chat-ledger.test.ts
```

Exit 0: **20 tests passed**, none failed or skipped. This includes reported usage, estimate fallback and interruption with exactly one ledger row and rollup call for a mocked final response. It does not prove router-fallback request coverage, multi-round summary/compaction accounting or live provider behavior.

The orchestrator reports direct cached Kotlin/Compose compilation and 25 JVM usage/navigation tests passing; those were not independently rerun by this verifier. Required full runtime, Gradle `test assembleDebug`, bridge socket integration and emulator execution remain blocked by the reported sandbox socket restrictions; no pass is claimed for them.

## Outstanding UX acceptance

- No emulator comparison at normal/320dp width, large fonts, keyboard, scrolling, TalkBack or empty/loading/error/disconnected states. No visual score is assigned.
- No live B7 Hacker News/Kilo run proving real token counts, FREE attribution, agent filtering and row → detail → correct agent/session chat.
- Card skeletons and per-card errors/retries are absent. Disconnection is plain text and initial loading can coexist with “No usage” messages.
- The timeline has no tool-call count, because the source event model has none. Full prototype fidelity requires a real field or an explicit owner scope decision.
- CSV document creation/content, full-range export expectations, limit save/read-back/removal and all entry/back/reconnect flows still need device evidence.

No live-provider, emulator, complete Android build, full-suite or resource-budget acceptance is claimed.
