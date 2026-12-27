# Selective CI validation

Local validation remains required before a task commit. CI independently checks
clean Linux checkouts, dependency/toolchain setup, and the code proposed for merge.
Android therefore remains in CI for applicable PRs and main changes; it does not
run on every feature-branch push.

| Event/change | Runtime tests | Android tests/APK |
| --- | --- | --- |
| Feature push without a PR | — | — |
| Feature push with an open PR | One PR run | One PR run if applicable |
| Android-only PR or main push | — | Yes; includes building embedded runtime |
| Runtime, shared, or build-script change | Yes | Yes; runtime is bundled in the APK |
| Documentation/design-only PR or main push | — | — |
| Manual `ci` dispatch | Yes | Yes |

Documentation-only runs still execute lightweight `changes` and `quality-gate`
jobs. This produces a stable result for required-check configurations without
starting Node/Gradle build jobs. Existing `changes`, `runtime`, and `android` job
identities are retained; `quality-gate` fails if an applicable job failed, was
cancelled, or unexpectedly skipped. Whether the repository currently requires
these checks must be verified by a repository administrator: the protection and
ruleset APIs returned HTTP 403 during this change.

PR path detection considers the entire PR diff. A documentation-only follow-up
commit on a PR that already changes Android/runtime code can rerun those checks;
CI does not reuse a previous commit's success without verifying the new head.
New runs cancel superseded runs for the same PR/event or main ref. Release jobs
have separate concurrency and are not cancelled by CI.

npm download caching and the existing Gradle cache reduce setup work. Gradle's
build cache is enabled; runtime coverage checks remain unchanged. The repository
currently has no tracked runtime lockfile, so npm caching uses
`runtime/package.json` and installs remain `npm install`, with offline preference.

Evidence from the 20 most recent CI runs inspected on 2026-11-04: seven commits
had both push and PR runs. For commit `19109cd`, Android ran for 144 seconds on the
push and 134 seconds on the PR. The change removes the duplicate feature-push
build, rather than removing shared verification. These are observed job durations,
not a prediction of billed minutes or future runtime.

Release trigger cadence is unchanged: VERSION changes on main, version tags,
and manual release dispatch can still start the Release workflow. Release
publication policy was outside this CI optimization.
