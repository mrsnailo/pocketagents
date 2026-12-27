# Usage dashboard review and fixes — 2026-11-10

Branch: `feature/usage-dashboard-u1`; starting commit: `03dfeeb`.
Development used `/private/tmp/pocket-agents-usage`, an isolated local clone, because
sandbox permissions rejected `.git/worktrees` writes. The owner's modified database
and unrelated untracked files were preserved.

## Implemented behavior

- One lazy dashboard scroll, equal-width range segments, growing KPI tiles, sticky
  activity header, compact three-column rows, accessible status words, pagination
  on approaching Load more, and scrollable sheets; run details use a supporting pane
  at 600dp and wider. No global theme or navigation redesign.
- Real Agent/Model/Provider filter choices, active chips and Clear; token-ranked
  breakdown rows have icons/initial avatars, proportional meters and filter actions.
- Positive daily/per-agent token limit editor, existing value prefill, explicit
  removal, save-error display and budget readback. Dashboard totals are scoped;
  legacy tool-gateway budget enforcement retains its existing behavior.
- Run timeline icons, stored status/stop reason, cached tokens and estimated labels;
  Open chat uses stored agent/session identity. Older/archived sessions are validated
  by runtime instead of requiring the inbox cache. Later inbox refreshes preserve an
  explicitly opened usage session; rejected targets surface an error.
- Export writes the currently loaded activity rows through Android's document picker
  off main. Filename: `usage-loaded-activity.csv`; this is not an all-history export.
- String range encoding, summary `groupBy` discrimination, correct nested totals,
  finite sparkline normalization, bounded 6/7/10/13 chart bins, fractional-cost scaling,
  snake_case detail decoding, dollar conversion, request-cursor-based pagination,
  stale-query/detail rejection and shared bridge-auth-file loading.
- Runtime echoes query correlation IDs; Today starts at runtime local midnight and
  previous/current periods do not overlap at the boundary. MCP ledger routes map to
  `api_provider` only in the constrained legacy rollup. CLI invocations also record
  ledger events, including failed executions and estimated counts.
- Selected provider requests are recorded once from the stream helper, including
  final answers, tool rounds, summaries, compaction and interrupted selected streams.
  New turns share the stored owner-message ID, allowing exact optional goal lookup;
  old records are preserved without guessed goal/ownership mappings.
- Legacy two-part Usage navigation restores the default week safely.

## Actual validation

| Check | Result |
| --- | --- |
| `cd runtime && npm run build` | PASS; final bundle 857.9 KiB |
| `node --import tsx --test runtime/test/unit/usage*.test.ts` | PASS: 20/20; mocked provider streams, no network |
| Same focused tests with `TZ=Asia/Dhaka` | PASS: 20/20 |
| `node --import tsx --test --test-name-pattern='daily cost cap' runtime/test/unit/tool-gateway.test.ts` | PASS: 1/1; preserves existing enforcement |
| Cached Kotlin 2.0.0 + Compose compiler against local dependencies | PASS for changed production Kotlin, including MainActivity and ChatViewModel |
| Direct JUnit for UsageViewModelTest, NavStateTest, UsageChatNavigationTest | PASS: 27/27; no sockets; same Kotlin compiler/dependencies |
| `cd runtime && npm run build && npm test` | NOT PASS: full-suite attempt reports 803 tests, 665 pass, 135 fail, 3 cancelled; blocked loopback listeners (`listen EPERM ... 127.0.0.1`); owned processes stopped after 30s |
| `cd android && JAVA_HOME=/opt/homebrew/opt/openjdk@21 ./gradlew test assembleDebug` | BLOCKED before tasks: default cache lock write prohibited |
| Writable copied Gradle cache, `./gradlew --offline --no-daemon test assembleDebug` | BLOCKED: Gradle daemon bind throws `java.net.SocketException: Operation not permitted` |
| Writable cache, `bundleRuntimeAssets testDebugUnitTest assembleDebug` | BLOCKED by the same daemon socket restriction |
| `adb devices` | BLOCKED: ADB cannot install its socket listener; no emulator overrides or app-data operations performed |
| `git diff --check` | PASS |

Standalone compilation/JUnit are supplementary checks, **not** a substitute for the
required Gradle, APK or emulator gates. The new socket-backed uncached-session wire
regression and CLI-ledger assertions could not complete in this sandbox.

The rebuilt `runtime/dist/index.js` was copied to
`android/app/src/main/assets/runtime/index.js`, alongside the SQL migrations, using
the same mapping as `bundleRuntimeAssets`. Both JS files have SHA-256:
`97a0258d1bcf4ff21f78f746173e23682d9f255f82eae0671cfc78a423d90eeb`.
After integration, the runtime was rebuilt and the 20 focused runtime tests rerun
in the original checkout. The asset was refreshed from that build to avoid temporary
symlink paths in dependency module labels.

No APK was successfully rebuilt or installed; this only verifies the source assets
that the next APK build will consume.

## Independent verification and remaining acceptance

Three fresh reviews are preserved in:

- [Round 1](usage-dashboard-verification.md)
- [Round 2](usage-dashboard-verification-final.md)
- [Round 3](usage-dashboard-verification-round3.md)

The reviews' session rejection/inbox-refresh findings were subsequently addressed
and covered by the two passing `UsageChatNavigationTest` cases. Full device acceptance
remains incomplete: normal/320dp/large-font/keyboard/scroll/sheet comparisons, a live
Kilo multi-round browser run, and row → detail → recorded chat must still be checked.
No 10/10 visual score, performance budget, live-provider result or passing APK claim
is supported by this session.

Two pre-existing U1 foundation limitations remain: no model-catalog price fallback
for paid providers omitting monetary cost, and no ledger entries for failed provider
attempts before the router selects a candidate. These prevent declaring all of U1–U3
complete even after the enumerated dashboard fixes. No price or usage data was invented.

No commit, push, PR, release bump or tag was made: AGENTS.md requires the full local
checks to pass before a task commit. Suggested eventual commit after those gates:
`fix(usage): align dashboard interactions and ledger decoding with prototype`.
