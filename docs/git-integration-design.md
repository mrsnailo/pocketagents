# Git integration design

Status: approved direction (owner, 2026-11-09). Engine: real `git` binary. Build in phases G0–G4, one PR each.

## 1. Goals

- Owner signs in to GitHub (or any HTTPS git host) once, adds a repo as a project, and agents work on it safely.
- Parallel chat sessions on the same project never conflict: each editing session gets its own worktree and branch.
- Anything outward-facing (push, PR) always asks the owner. Tokens never touch disk outside the Keystore.
- Efficient on a phone: partial clones, lazy worktrees, bounded storage.

Non-goals (for now): SSH remotes, rebase UI, submodules, LFS, running a repo's build/test toolchain.

## 2. Current state (before G0)

- Runtime tools `git_status`, `git_log`, `git_add`, `git_commit` via isomorphic-git (`runtime/src/tools/git/index.ts`). No remote ops, no auth.
- Projects (`runtime/src/projects/manager.ts`) have `type: git_repo | single_file | notes_only` and a `workspaceDir`; nothing runs `git init` or clone. On Android the default workspace is the app `dataDir` (contains the databases).
- Bugs: `git_status` marks unstaged edits as staged; `git_commit` lets the agent set any author; Git built-in tool icon (`ms_code.xml`) renders as ×.

## 3. Engine: bundled git binary

### 3.1 Build
- `scripts/build-git-android.sh` cross-compiles pinned versions with the Android NDK (arm64-v8a, API 29+):
  git (latest stable 2.x), zlib, OpenSSL 3, curl (HTTPS only), expat (for http push).
- Git build flags: `RUNTIME_PREFIX=YesPlease`, `NO_PERL`, `NO_PYTHON`, `NO_TCLTK`, `NO_GETTEXT`, `NO_INSTALL_HARDLINKS`, `NO_SVN_TESTS`; dependencies statically linked; stripped.
- Outputs only what the workflow needs:
  - `libgit.so` — the `git` executable (builtins cover clone/fetch/push/worktree/merge/diff/status/log/commit…).
  - `libgit_remote_http.so` — `git-remote-https` (separate executable in git).
  - Templates are not shipped (`init.templateDir` set empty).
- Checksums of sources pinned in the script; the build is reproducible and documented. The binaries are committed like the Node binaries (`android/app/src/main/jniLibs/arm64-v8a/`, gitignored today → follow the same delivery path as `libnode*.so`).
- Licence: git is GPLv2 (separate program, aggregation). Settings → About lists bundled programs with versions and a link to the exact source tarballs and build script.

### 3.2 Execution on Android
- Android forbids exec from writable dirs; files in `nativeLibraryDir` are executable (same mechanism as `libnode_bin.so`).
- The runtime creates `files/git/exec/` with symlinks `git → <nativeLibraryDir>/libgit.so`, `git-remote-https → …/libgit_remote_http.so` and runs git with `GIT_EXEC_PATH=files/git/exec`.
- Environment for every git process (built by one function, never inherited wholesale):
  - `HOME=files/git/home`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_TERMINAL_PROMPT=0`, `GIT_ASKPASS=` (unset), `LANG=C.UTF-8`.
  - `GIT_SSL_CAINFO=files/git/cacerts.pem`: the runtime concatenates Android's system CAs (`/apex/com.android.conscrypt/cacerts`, else `/system/etc/security/cacerts`) at start; user-added CAs excluded deliberately. (`GIT_SSL_CAPATH` does not work: Android names these files by OpenSSL's old subject hash, which OpenSSL 3 cannot look up.)
  - Global config in `files/git/home/.gitconfig`: `init.defaultBranch=main`, `core.autocrlf=false`, `fetch.prune=true`, `pull.ff=only`, `credential.helper=` (cleared), `protocol.allow=never` with `protocol.https.allow=always` (no `file:`/`ext:`/`git:` transports from untrusted repos), `core.hooksPath=/dev/null` (repo hooks never run), `safe.directory` scoped to the workspaces root.
- Runner (`runtime/src/git/runner.ts`): `spawn` with argv arrays only (no shell), cwd confined to the project/worktree dir, per-command timeout and output cap, `AbortSignal` from the chat turn, structured result `{code, stdout, stderr, durationMs}`. Progress parsing for clone/fetch (`--progress`) feeds job progress.
- Only the runner may execute git. ToolHost keeps `git` off its generic allowlist once G0 lands (agents use typed git tools, not raw commands).

### 3.3 Credentials
- Stored only in the Android Keystore (same custody as provider keys). Handed to runtime memory per session via `secrets.set` under `git:<host>` (e.g. `git:github.com`). Never in SQLite, config, logs, `.git/config`, or process environment.
- Git obtains them through an in-memory credential helper: the runner passes `-c credential.helper=` then `-c credential.helper=!<node> <helper.js>`, where the helper talks to the runtime over a one-shot Unix socket/loopback token and prints `username`/`password` for the requested host only. Remote URLs are stored without credentials; any URL containing userinfo is rejected.
- Stderr/stdout are scrubbed of token patterns before logging or returning to the model.

## 4. Sign-in

### 4.1 GitHub (primary): GitHub App + device flow
- Owner registers a GitHub App (Settings → Developer settings → GitHub Apps) with "Enable Device Flow", permissions Contents RW, Pull requests RW, Metadata R; no client secret needed. The client ID is app config (`git.github.client_id`).
- Flow: Settings → Accounts → Connect GitHub → runtime calls `POST github.com/login/device/code` → sheet shows the user code + "Open GitHub" (github.com/login/device) → runtime polls `login/oauth/access_token` (respects `interval`/`slow_down`) → stores access + refresh token in Keystore via Android → "Connected as @login".
- Tokens expire (8 h) and refresh (6 months) automatically in the runtime; refresh results are sent back to Android for Keystore storage.
- Repo access is controlled by which repos the owner installs the App on; the repo picker lists installations' repos.
- Fallback until a client ID exists: fine-grained personal access token paste (same storage).

### 4.2 Other hosts
- Settings → Accounts → Add git host: host + username + token (GitLab, Gitea, Bitbucket, self-hosted). HTTPS only.

### 4.3 Commit identity
- Author = owner identity from the account (GitHub: name + `<id>+<login>@users.noreply.github.com`), set by the runner via `-c user.name/-c user.email`. Agents cannot set author/committer.
- Each agent commit gets a trailer `Co-authored-by: <Agent name> <agent@pocketagents.local>`.

## 5. Projects

- Workspaces root: `files/workspaces/`. Project repo (the "main checkout"): `files/workspaces/<projectId>/repo`. The app `dataDir` is never a workspace (migration moves the default project to its own dir).
- Add project:
  - **Clone from GitHub**: repo picker (search) → branch → clone.
  - **Clone from URL**: any HTTPS remote + chosen account.
  - **New empty repo**: `git init` (+ optional first commit).
  - **Notes only**: no repo.
- Clone defaults: `--filter=blob:none` (partial clone; file contents fetched on demand), `--single-branch`, `--no-tags`; runs as a background job with progress notification; size guard (abort above a configurable limit, default 1 GB) and an optional "Wi-Fi only" setting.
- Project metadata (project DB): `remote_url`, `host`, `account_ref` (`git:<host>`), `default_branch`. Never the token.
- Project card: branch, ahead/behind, dirty count, "N sessions with unmerged work"; actions Pull, Push, Changes, Switch branch.

## 6. Session worktrees

- **Lazy**: created the first time a chat session runs a mutating file or git tool on a `git_repo` project. Read-only sessions use the main checkout.
- Create: `git worktree add -b pa/<agent-slug>/<session-short>-<topic> files/workspaces/<projectId>/sessions/<sessionId> <default_branch>`; session → worktree mapping stored in the project DB. All tools in that session resolve paths against the worktree.
- End of session (owner closes it or the agent finishes a task with commits): agent asks **Merge into <default> or Push branch + PR?** every time.
  - Merge: in the main checkout, `git merge --ff-only`, else `git merge --no-ff`; any conflict aborts (`git merge --abort`) and the agent reports the conflicting files and asks.
  - Push/PR: see §7.
- Cleanup:
  - Merged or pushed → `git worktree remove` + delete local branch.
  - No commits → remove worktree + branch.
  - Unmerged work → keep the branch; remove the worktree dir after 7 days idle (recreated on resume); project card lists it with Merge / Push / PR / Discard.
  - `git worktree prune` on runtime start. Cap live worktrees per project (default 5); creating a 6th asks to clean up.
- Resume: a resumed chat reattaches to its worktree (recreated from the kept branch if it was pruned).
- `single_file` and `notes_only` projects never use worktrees.

## 7. Agent tools and approvals

| Tool | Approval |
|---|---|
| `git_status`, `git_log`, `git_diff`, `git_branch_list`, `git_show` | none (read-only) |
| `git_add`, `git_commit`, `git_branch_create`, `git_checkout` (within the session worktree) | project-mutation approval (existing policy) |
| `git_fetch`, `git_pull` (ff-only; conflicts stop and report) | ask once per task |
| `git_push` | **always asks**: card shows agent, remote/branch, commit list; force push never allowed; pushing to the default branch is off by default (owner setting) |
| `github_pr_create`, `github_pr_list`, `github_pr_status` | create always asks; list/status read-only |
| `git_merge_session` (end-of-session merge into default branch) | always asks |
| `git_remote_list`, `github_repo_list` (repositories the signed-in GitHub account can access, paged) | none (read-only) |
| `git_remote_set` (add a remote or change its URL; https only, no credentials in the URL; `origin` also updates the project's remote metadata) | always asks (`git_remote`) |

- `git_read_file` (read-only) and `git_write_file` (project mutation; never under `.git`) give chat agents file access in their working copy (added in G3: no other file-writing tool existed).
- Approvals are kind-scoped: browser approvals never authorize git actions and vice versa. Kinds: `git_push`, `git_merge`, `github_pr` (always ask) and `git_sync` (fetch/pull: one ask covers that agent's fetch/pull in the same chat session and project for 30 min). The ToolGateway enforces `approvalKind` registrations; the ask's payload binds agent/session and, for push, the exact tip that is pushed (`<oid>:refs/heads/<branch>`).
- `.git` is never written by agents: file tools and `git_add` refuse `.git` path segments (case-insensitive, through symlinks), pathspec magic is refused, ToolHost refuses commands that run in or name `.git`.
- Partial clones: commands that may lazily fetch blobs (checkout, switch, restore, show, diff, log, merge, worktree, rev-list) get the host-bound credential grant when the checkout has a promisor remote.
- Tool results are compact text (status summaries, diff stat + capped hunks), never raw multi-MB output.

## 8. Runtime ↔ app frames (new)

- `git.accounts.list` / `git.accounts.remove`; `git.github.deviceStart` → `{userCode, verificationUri, expiresIn}`; `git.github.devicePoll` result pushes `git.accounts.updated`.
- `projects.clone {url|githubRepo, branch?, accountRef}` → job with `git.progress {projectId, phase, percent}`.
- `projects.gitState {projectId}` → branch, ahead/behind, dirty, sessions with unmerged work.
- `git.session.finish {sessionId, action: merge|push|pr|discard}` (push/pr: push the branch, open the PR for `pr`, then remove the worktree + local branch).
- G3/G4 owner actions (no agent approval; the app confirms a push with its commit list): `projects.pull {projectId}` (fetch + fast-forward only), `projects.push.preview {projectId}` → plan, `projects.push {projectId, headOid}` (exactly the previewed tip, never forced), `projects.diff {projectId, sessionId?}` → changed files, `projects.diff.file {projectId, sessionId?, path, oldPath?, untracked?}` → capped unified diff.

## 9. Phases

| Phase | Scope | Exit criteria |
|---|---|---|
| **G0** | Build script + bundled binaries, exec-path setup, runner, env/config hardening; port existing four tools to the runner; fix status/author bugs and the icon; per-project workspace dirs (+ migration); `git init` for new `git_repo` projects; remove isomorphic-git; APK size measured | Emulator smoke: init, commit, clone a public repo over HTTPS, worktree add/remove; runtime + Android gates green; APK size reported |
| **G1** | Credentials custody, credential helper, GitHub device flow, PAT fallback, other hosts, Settings → Accounts UI, commit identity | Emulator: connect GitHub, clone a private repo, push to a test branch |
| **G2** | Add project flows (clone GitHub/URL, new repo), background clone job with progress, project card git state | Emulator: clone via picker, card shows state |
| **G2.5** | Session worktrees lifecycle, cleanup, resume, caps | Two parallel sessions edit the same file without conflict; merge flow works |
| **G3** | Remaining agent tools + approvals (diff, branch, checkout, fetch, pull, push, merge_session) | Agent completes edit → commit → push-branch with one push ask |
| **G4** | GitHub PR tools, push/merge ask cards, Changes view | Agent opens a PR from a session branch |

## 10. Risks

- **APK size**: current 67 MB, release cap 80 MB. If git exceeds ~12 MB: raise the cap or deliver git as a one-time verified download (SHA-256 pinned) on first use.
- **Binary upkeep**: track git/OpenSSL/curl security releases; bump via the build script.
- **Large repos**: partial clone + size guard; storage shown per project with a Delete local copy action.
- **CA trust**: system CAs only; corporate/self-signed hosts unsupported initially.
