# Usage cursor and dark dashboard correction (2026-11-10)

## Behavior

Android's platform JSONObject converts explicit JSON null to the string `"null"`
through `optString`. The final activity page therefore became a continuation
request with cursor `"null"`, producing `USAGE_CURSOR_INVALID`. Reading nullable
fields by type fixes this; empty/sentinel/non-string continuations end paging.
A rejected continuation reloads page one once. Failure of that fresh request
stays retryable and does not loop. Runtime validates cursor delimiters, safe
integer timestamps and nonempty turn IDs. Existing database records are untouched.

Usage now scopes PaTheme to Dark with PaType, uses the shared PaButtonGroup,
Roboto Flex labels and owner-requested JetBrains Mono numeric values. Prototype
card spacing, surface roles, chart colors/legend/selected outline, filters and
contiguous activity rows replace the outlined layout. Large text uses single
column KPIs and wraps range/breakdown groups; Trend actions stack on narrow or
large-text layouts. System/app theme preferences are not modified.

The owner's latest dark/mono request overrides the M3 spec's System-default mode
and Roboto Flex KPI values. Prototype M3 card/group shapes govern this changed
screen rather than the older Direction A small-radius examples. See memory.md.

## Checks actually run

| Check | Result |
| --- | --- |
| `cd runtime && npm run build` | PASS; rebuilt 858.1 KiB runtime bundle |
| `cd runtime && node --import tsx --test 'test/unit/usage*.test.ts'` | PASS, 21/21; includes malformed cursors and valid generated-cursor round trip through final null page |
| Cached Kotlin 2.0.0/Compose compiler, changed Usage production sources and shared components | PASS; supplementary compilation, not Gradle/APK |
| Cached compiler + plain JVM JUnit `UsageViewModelTest` | PASS, 7/7; null/sentinel paging, bounded recovery, existing query/session/budget behavior |
| `UsageAndroidJsonTest` using Robolectric with cached SDK 34 implementation | PASS, 1/1; explicitly confirms platform `optString` produces `"null"`, then verifies fixed decoder |
| `cd runtime && npm run build && npm test` | NOT PASS; failures reported, run stopped before completion |
| `cd runtime && node --import tsx --test test/integration/usage-query.test.ts` | BLOCKED: `listen EPERM: operation not permitted 127.0.0.1` |
| `cd android && JAVA_HOME=/opt/homebrew/opt/openjdk@21 ./gradlew test assembleDebug` | BLOCKED: default Gradle cache lock write prohibited |
| Same Gradle gate with writable `/private/tmp/pa-ui-gradle`, `--offline --no-daemon` | BLOCKED: daemon `java.net.SocketException: Operation not permitted` |
| `adb devices` | BLOCKED: cannot install socket listener; no emulator settings or data changed |
| `git diff --check` | PASS |

Standalone compilation/test commands used arguments and cached dependency paths in
`/private/tmp/usage-fix.args`, `usage-fix-tests.args`, `usage-fix-test-cp`.
Robolectric ran offline against the cached
`android-all-instrumented-14-robolectric-10818077-i4.jar`. These supplementary
checks do not replace the required Gradle test/APK gate.

The generated `runtime/dist/index.js` was copied into the tracked APK runtime asset.
Both SHA-256 hashes: `c328495cbb42896f039db42b857309f37a9f7de390e9526280269e2ad5f28a5d`.

Independent read-only review identified activity-row gaps and a fixed-width Trend
control at large text; both were corrected. Dark Usage and mono values were
reviewed as explicit owner overrides. No production fixture data was added.

## Remaining acceptance

No APK was built/installed and no live screenshot comparison was possible. Normal
and narrow widths, large text, keyboard/sheets, scrolling/pagination, genuine
loading/empty/error states and navigation still need emulator verification in an
environment permitting ADB/Gradle sockets. No 10/10 visual fidelity, performance
budget or live-provider result is claimed. Existing U1 pricing/fallback-attempt
limitations remain outside this correction. No commit, push, PR, release bump,
tag or merge was made because required full validation is incomplete.
