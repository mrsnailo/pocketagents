# Usage dashboard independent verification

Verdict: **FAIL / incomplete verification** (2026-11-10, implementation in progress).

Scope: read-only review of the current Usage UI, view-model/models, navigation additions,
and usage/bridge runtime diff against AGENTS.md, `docs/usage-dashboard-design.md`, and
prototype `screenUsage`, `usageRunSheet`, `usageFilterSheet`. Only this report was edited.
Line references below describe the reviewed snapshot and may move during implementation.

## Findings requiring resolution

1. **Run detail response race can show another run's data and chat target.**
   `UsageViewModel.handleTurnDetail` (~537) uses `pendingRunDetailTurnId`, rather than
   verifying the response's `turnId`. Both requests remain in the accepted query-ID map.
   Tap run A, then B before A resolves: A's response builds a detail with B's name/model
   but A's rounds, agent ID and session ID; B's response is then ignored because pending
   is cleared. Bind each detail response to the requested turn and discard superseded
   responses. Add an out-of-order response regression test.
2. **Long-range trend cannot fit its hourly buckets.** `queryTrend` (~152) requests
   hourly grouping for every range; `TrendCard` (~284) lays all buckets into one weighted
   Row with 4dp gaps. A populated 90-day ledger can yield 2160 bars, whose gaps alone
   exceed 8600dp. The prototype instead uses 7/10/13 buckets for 7D/30D/90D. Aggregate
   to a bounded bucket count and verify populated 320dp layouts and bar selection.
3. **Cost chart uses a $1 minimum maximum.** `TrendCard` (~280) clamps the chart maximum
   to 1, making a $0.01 peak only 1.2dp tall in the 120dp chart. Scale positive fractional
   costs to their real maximum; preserve a safe zero-data path. The prototype uses a
   very small positive floor rather than 1.
4. **Export CSV is a visible dead action.** Toolbar Download calls `exportCsv`, which
   remains a TODO (~648). U3 acceptance includes CSV export. Implement real export with
   clearly defined filter/range scope and verify the saved file contents.
5. **Request errors have no dependable recovery state.** `wireBridgeClient.onError`
   discards bridge errors. The screen uses one global error that unrelated successful
   activity/summary replies clear. A failed summary may remain loading or its error may
   disappear while data stays stale. Add query-specific failure handling and retry,
   including summary failure while activity succeeds and vice versa.

## Additional contract gaps

- Estimated counts are not identified in activity or run timeline. The new `RunRound`
  mapping omits `estimated`, while prototype timeline marks estimated requests. Preserve
  this distinction when displaying individual requests.
- Limits editor has no Remove/unlimited/reset action, despite VM/API deletion support.
  Opening it also does not prefill the configured limit, making edits hard to review.
- The required >=600dp run-detail supporting pane is absent: all widths use a bottom sheet.
- Loading is one progress bar rather than card skeletons; initial empty cards can display
  “No usage” before requests resolve. Disconnection uses plain text instead of the shared
  banner and does not distinguish never-loaded from stale last-loaded values.
- The timeline has no tool-call count. Source ledger currently has no such field, so this
  requires an explicit scope decision rather than fabricated values.

## Evidence

Executed in `/private/tmp/pocket-agents-usage/runtime`:

```sh
node --import tsx --test test/unit/usage.test.ts test/unit/usage-v2.test.ts
```

Exit **0**: 14 tests, 14 passed, 0 failed/skipped. These cover runtime rollups, V2 summary,
filters, grouping, events paging, turn rows, free/estimated share and budget status. They
do not validate the new Android mapping, query correlation, navigation or chart layout.

Early review found an undefined `events` reference in legacy `getSummary`, the COST query
using an incompatible grouping, and the unfiltered project path dropping `projectId`.
Those changed during review; the first no longer reproduces in the focused tests and the
latter two were corrected in the latest inspected source. They are not current findings.

## Outstanding acceptance evidence

- Required complete runtime build/tests and Android `test assembleDebug` results.
- New JVM tests of actual `ui.usage.UsageFormat` and frame mapping/correlation (existing
  `UsageAndHealthUiStateTest` targets the older screen-state helpers).
- Emulator comparison at normal/320dp width, large font, scrolling and keyboard/limits;
  TalkBack names, 48dp targets and readable large-text statistics.
- Real B7 Hacker News turn: real Kilo token counts, FREE, agent filter, complete rounds,
  row -> detail -> correct agent **and session** chat. Mocked ledger checks are separate.
- Every entry point and Android/system Back, reconnection, errors, empty data and paging
  across range/filter changes. Include saved navigation-state compatibility.
- CSV content/export and limit persistence/read-back, removal and invalid input.

No emulator, live-provider, socket integration, Android build or full-suite pass is
claimed by this verifier. The parent reported sandbox limits for sockets/ADB/default
Gradle caches; those limits are not successful acceptance checks.
