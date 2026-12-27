# Smart CI

The `ci` workflow in `.github/workflows/ci.yml` runs on pushes and pull requests.
If **every** changed path matches `**.md`, `docs/**`, `design/**`, `spikes/**`,
`.gitignore`, or `LICENSE`, GitHub skips the entire workflow.

For other changes, the lightweight `changes` job uses `dorny/paths-filter@v3`
to select the existing build jobs:

| Changed paths | Runtime | Android |
| --- | --- | --- |
| `runtime/**` | Build and coverage tests | Skipped |
| `package*.json` at the repository root | Build and coverage tests | Skipped |
| `android/**` | Skipped | Unit tests and debug APK |
| `shared/**` or `.github/workflows/ci.yml` | Build and coverage tests | Unit tests and debug APK |
| Other paths outside these filters | Skipped | Skipped |

Changes spanning multiple rows run the union of their jobs. Pushes compare with
the previous push on the same ref; pull requests compare the full PR diff with
their base. First pushes of new branches compare against the default branch's
merge base; an initial push of the default branch treats all files as added.
The top-level ignore rules apply only when **all** paths are ignored: in a mixed
change, even `runtime/README.md` matches the runtime component filter.

## Required checks

The job names `runtime` and `android` stay unchanged. When the workflow runs,
an unaffected job is skipped at job level before allocating a runner or installing
dependencies. GitHub treats such skipped jobs as successful for required checks.
The `changes` job can also be required so that a detection failure blocks merging.

Skipping the **whole workflow** with `paths-ignore` is different: required checks
can remain Pending on docs-only PRs. If these checks are required, manually run CI
on the PR's head branch to produce results for that commit. See GitHub's
[path-filter documentation](https://docs.github.com/en/actions/writing-workflows/workflow-syntax-for-github-actions#onpushpull_requestpull_request_targetpathspaths-ignore)
and [skipped-job documentation](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-jobs-with-conditions).

## Manual full run

Once this workflow is present on the default branch, open **Actions → ci → Run
workflow**, choose the branch, and run it. Or use GitHub CLI:

```sh
gh workflow run ci.yml --ref feature/smart-ci
```

Replace the ref with the branch you want to validate. `workflow_dispatch` bypasses
both the top-level path ignores and component detection and always runs **both**
build jobs. It requires write access to the repository.

## Local validation

```sh
actionlint .github/workflows/ci.yml
(cd runtime && npm run build && npm test)
(cd android && JAVA_HOME=/opt/homebrew/opt/openjdk@21 ANDROID_HOME=/Users/tubeonai/Library/Android/sdk ./gradlew testDebugUnitTest)
```
