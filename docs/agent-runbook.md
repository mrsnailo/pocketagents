# Agent runbook: build the next phase

The owner starts you with one line: **"follow docs/agent-runbook.md, track `<ui|browser|tools>`"**. Do everything below without asking for more instructions. Stop only at the points marked **STOP**.

## 1. Rules (always)

- Follow `AGENTS.md` fully.
  - Never merge.
  - Never push to `main`.
  - Never weaken or delete tests.
  - Mock all LLM calls in tests.
  - Commit only after the checks pass.
- **Never work in `/Users/tubeonai/Work/pocket-agents` itself.** It holds the owner's uncommitted changes, which are skipped: don't touch, commit, copy or discard them. Always use a worktree (step 3).
- **One phase per run, one PR per phase.** Stay inside the phase's scope list. If you must touch something outside it, say why in the PR.
- **Be honest.** The PR and report state plainly anything you couldn't verify. Don't claim a check passed without pasted evidence.
- **Shared emulator:** only one agent uses the emulator at a time. Before starting it, check `adb devices`. If another session's emulator is running, use it and don't stop it. Restore any `wm size` / `wm density` / settings overrides you made.

## 2. Pick the phase

1. Fetch origin and read `docs/implementation-queue.md` on `origin/main`.
2. **Refresh statuses** in your track. For every `in-review (#N)` row, run `gh pr view N --json state`. If it's `MERGED`, set the row to `merged (#N)` in your PR later.
3. **If a PR in your track is open and has review comments or a FAIL** you haven't addressed, continue that PR instead of starting a new phase:
   - check out its branch;
   - address the comments and failures;
   - re-run step 5;
   - push.
4. **Otherwise choose the first `todo` row in your track whose dependencies are all `merged`.**
   - None available because the dependencies are still in review → **STOP** and report "Waiting for the owner to merge #N".
   - Only `blocked` rows remain → **STOP** and report exactly what the owner needs to do.

## 3. Set up

```
git -C /Users/tubeonai/Work/pocket-agents fetch origin
git -C /Users/tubeonai/Work/pocket-agents worktree add -b <track>/<phase-slug> ../pocket-agents-<phase> origin/main
```

Then follow the environment section of the track's spec. For `ui` that is §8, and the browser and tools specs have the same steps:
- `df -h`: need ≥ 10 GB free.
- Copy `jniLibs` from the main checkout and check `libnode.so` with `cmp`.
- Copy `android/local.properties`.
- Symlink `node_modules` and `runtime/node_modules`.
- Run `(cd runtime && npm run build)`.
- `JAVA_HOME=/opt/homebrew/opt/openjdk@21`.
- Emulator, headless only: `-no-window -no-snapshot -gpu swiftshader_indirect -feature -Vulkan`.

## 4. Build

- Read `AGENTS.md`, then the track spec: its "how to use" / ground-truth sections, its invariants and contracts, and the full section for your phase. For UI phases, also read `design/design-system-m3.md` and the prototype screens named in the phase.
- Re-check the spec's ground-truth facts against the code. If one is wrong, fix the spec in your PR and note it.
- Implement the phase. Commit in logical steps, each with passing tests.

## 5. Verify (two layers)

1. **Self-check.** Run every gate in your phase's gate table and the spec's common gates. Write `docs/<track-evidence-dir>/evidence/<PHASE>.md` with the exact commands, exit codes, trimmed output and screenshot paths:
   - `ui` uses `docs/ui-renovation/`;
   - `browser` uses `docs/browser-automation/`;
   - `tools` uses `docs/tool-access/`.
2. **Independent verification.** Start a **new** sub-agent with no shared context: in Claude Code, the `Agent` tool with the `general-purpose` type, never a fork.
   - Give it the verification prompt from the UI spec §2.2, with the phase id, worktree path and spec path filled in. That prompt works for every track; replace the UI-specific paths with the track's spec and evidence directory.
   - It writes `docs/<track-evidence-dir>/verification/<PHASE>.md` with a verdict.
   - **On `FAIL`:** fix every reason it gives, then start a **fresh** verifier again. You get at most 3 rounds.
   - **After 3 FAILs:** open the PR as a draft with all reports attached, set the queue row to `blocked (verification failed 3×, see #PR)` and **STOP**.
   - **On `PASS WITH NOTES`:** fix what's cheap. List the rest in the PR under "Notes for the owner".
   - **If your environment cannot start sub-agents:** open the PR, set the row to `in-review`, and tell the owner in your final message to run the verification prompt in a separate session.

## 6. Hand off

- In the same PR, update `docs/implementation-queue.md`:
  - set your row to `in-review (#PR)`;
  - set any rows you found merged in step 2 to `merged (#N)`.
- Update `tracker.md` with a phase entry. Update `memory.md` only for decisions that will matter later.
- Push and open a PR to `main`. Title it `<track>(<phase>): <summary>`. The body covers:
  - what changed;
  - the gate results table (one line per gate);
  - the verifier verdict and a link to its report;
  - what you couldn't verify;
  - "Notes for the owner".
- Wait for CI:

  ```
  gh pr checks <N> --watch
  ```

  If CI fails, fix it and push. Repeat until it is green or the failure is clearly not yours (say so).
- Remove temporary emulator overrides and `adb forward` / `adb reverse` rules.
- Leave the worktree in place.
- **STOP** and report in 5 lines or fewer:
  - the PR link;
  - the verdict;
  - CI status;
  - anything the owner must decide;
  - what's next in the track.

## 7. Owner loop

1. Read the PR's verdict and "Notes for the owner".
2. Merge, or comment on the PR.
3. Send the same one line again. The agent continues the PR (if you commented) or starts the next phase.

Run tracks in parallel by starting one agent per track: `ui`, `browser` and `tools`.
