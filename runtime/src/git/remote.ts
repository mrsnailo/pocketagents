/**
 * Remote operations for agents and the owner (docs/git-integration-design.md §7, G3).
 *
 * - fetch: `fetch --prune --no-tags <remote>` with the configured refspecs.
 * - pull: fetch, then fast-forward only. Diverged history or local changes that would be
 *   overwritten stop the pull and are reported; nothing is merged or rebased.
 * - push: never forced. The caller first builds a plan (branch, exact tip, commits not
 *   on the remote) that the owner approves; push then sends exactly that tip with an
 *   explicit `<oid>:refs/heads/<branch>` refspec, so a later commit cannot slip in.
 *
 * Credentials come from the runner's host-bound helper (G1); URLs never carry them.
 */
import { describeGitFailure, GitCommandError, type GitResult, type GitRunner } from './runner.js';
import { hasUrlUserinfo, parseHttpsRemote } from './credentials.js';

export const REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_LISTED_COMMITS = 20;
const NETWORK_TIMEOUT_MS = 180_000;
const FIELD = '\x1f';

export interface PushCommit {
  oid: string;
  subject: string;
}

export interface PushPlan {
  remote: string;
  /** Remote URL without credentials. */
  remoteUrl: string;
  host: string | null;
  branch: string;
  /** Exact commit that will be pushed. */
  headOid: string;
  /** Remote-tracking tip of the branch (last push/fetch), or null when unknown. */
  remoteOid: string | null;
  /** Ref the commit list is measured against (`<remote>/<branch>` or `<remote>/<default>`). */
  baseRef: string | null;
  /** Commits not on `baseRef`, newest first (at most 20 listed). */
  commits: PushCommit[];
  commitCount: number;
  /** The branch is the project's default branch. */
  isDefaultBranch: boolean;
}

export interface FetchResult {
  ok: true;
  remote: string;
  /** Remote-tracking refs that changed: `origin/main 1a2b3c4..5d6e7f8`, `+ origin/x`, `- origin/y`. */
  updated: string[];
  durationMs: number;
}

export type PullOutcome = 'fast_forward' | 'up_to_date' | 'local_ahead';

export interface PullResult {
  ok: true;
  outcome: PullOutcome;
  branch: string;
  target: string;
  from: string;
  to: string;
  /** Commits brought in. */
  commits: number;
  /** Files changed by the fast-forward (at most 50 listed). */
  files: string[];
}

export class GitRemoteError extends Error {
  constructor(readonly code: string, message: string, readonly details: Record<string, unknown> = {}) {
    super(`${code}: ${message}`);
    this.name = 'GitRemoteError';
  }
}

export interface GitRemoteOpsOptions {
  runner: GitRunner;
  /** Test-only: allow `file://` remotes (production is HTTPS only via protocol.allow). */
  allowFileRemotesForTests?: boolean;
  timeoutMs?: number;
}

/** A plain branch name for a fetch refspec (no refspec syntax, no option look-alikes). */
const FETCH_BRANCH = /^(?!-)(?!\/)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)(?!.*\.lock(\/|$))(?!.*[/.]$)[A-Za-z0-9._\/-]{1,200}$/;

export interface RemoteCallOptions {
  remote?: string;
  /** Project account (`git:<host>`) whose credential the helper may answer with. */
  accountRef?: string | null;
  signal?: AbortSignal;
}

export interface RemoteInfo {
  name: string;
  /** Fetch URL with any userinfo removed. */
  fetchUrl: string;
  /** Push URL (differs only when `pushurl` is configured), userinfo removed. */
  pushUrl: string;
  /** HTTPS host, or null for remotes git tools cannot use (ssh, file, …). */
  host: string | null;
}

/**
 * `url` without userinfo (`https://user:token@host/x` → `https://host/x`), scp-style ssh
 * (`git@host:path`) left as is. Never use the input in output when it carried credentials.
 */
export function stripUrlUserinfo(url: string): string {
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i, '$1');
}

export class GitRemoteOps {
  constructor(private readonly options: GitRemoteOpsOptions) {}

  /** Configured remotes with their URLs (credentials stripped). No network. */
  async listRemotes(root: string, signal?: AbortSignal): Promise<RemoteInfo[]> {
    const result = await this.runner.run(['config', '--get-regexp', '^remote\\..*\\.(url|pushurl)$'], { root, signal, timeoutMs: 10_000 });
    // Exit 1 = no remote configured.
    if (result.code !== 0 && result.code !== 1) throw new GitCommandError(describeGitFailure('config', result), result);
    const byName = new Map<string, { url?: string; pushUrl?: string }>();
    for (const line of result.stdout.split('\n')) {
      const m = /^remote\.(.+)\.(url|pushurl)\s+(.*)$/i.exec(line.trim());
      if (!m) continue;
      const entry = byName.get(m[1]) ?? {};
      if (m[2].toLowerCase() === 'url') entry.url ??= m[3];
      else entry.pushUrl ??= m[3];
      byName.set(m[1], entry);
    }
    const remotes: RemoteInfo[] = [];
    for (const [name, entry] of byName) {
      if (!entry.url) continue;
      const fetchUrl = stripUrlUserinfo(entry.url);
      let host: string | null = null;
      try {
        host = parseHttpsRemote(fetchUrl).host;
      } catch {
        host = null;
      }
      remotes.push({ name, fetchUrl, pushUrl: stripUrlUserinfo(entry.pushUrl ?? entry.url), host });
    }
    return remotes.sort((a, b) => (a.name === 'origin' ? -1 : b.name === 'origin' ? 1 : a.name.localeCompare(b.name)));
  }

  /**
   * Validate a URL for `setRemote`: HTTPS without credentials (file:// in tests only).
   * Returns the normalized URL and its host.
   */
  validateRemoteUrl(url: string): { url: string; host: string | null } {
    if (typeof url !== 'string' || !url.trim()) throw new GitRemoteError('INVALID_ARGUMENT', 'url is required');
    const trimmed = url.trim();
    if (hasUrlUserinfo(trimmed)) {
      throw new GitRemoteError('GIT_URL_USERINFO_REJECTED', 'the URL contains credentials; use the plain https URL (the signed-in account is used automatically)');
    }
    if (this.options.allowFileRemotesForTests && trimmed.startsWith('file://')) return { url: trimmed, host: null };
    try {
      const parsed = parseHttpsRemote(trimmed);
      return { url: trimmed, host: parsed.host };
    } catch {
      throw new GitRemoteError('REMOTE_NOT_HTTPS', 'only https:// remote URLs are supported (for GitHub: https://github.com/<owner>/<repo>.git)');
    }
  }

  /** Add the remote, or point an existing one at `url`. Returns what changed. */
  async setRemote(root: string, name: string, url: string, signal?: AbortSignal): Promise<{ remote: string; url: string; host: string | null; action: 'added' | 'updated' | 'unchanged'; previousUrl: string | null }> {
    if (!REMOTE_NAME.test(name)) throw new GitRemoteError('INVALID_REMOTE', `'${String(name).slice(0, 40)}' is not a valid remote name`);
    const target = this.validateRemoteUrl(url);
    const existing = (await this.listRemotes(root, signal)).find((r) => r.name === name);
    if (existing && existing.fetchUrl === target.url) {
      return { remote: name, url: target.url, host: target.host, action: 'unchanged', previousUrl: existing.fetchUrl };
    }
    const args = existing ? ['remote', 'set-url', '--', name, target.url] : ['remote', 'add', '--', name, target.url];
    const result = await this.runner.run(args, { root, signal, timeoutMs: 10_000 });
    if (result.code !== 0) throw new GitCommandError(describeGitFailure('remote', result), result);
    return { remote: name, url: target.url, host: target.host, action: existing ? 'updated' : 'added', previousUrl: existing?.fetchUrl ?? null };
  }

  private get runner(): GitRunner {
    return this.options.runner;
  }

  /** Configured URL of a remote; rejects userinfo and (outside tests) anything but HTTPS. */
  async remoteUrl(root: string, remote = 'origin', signal?: AbortSignal): Promise<{ url: string; host: string | null }> {
    if (!REMOTE_NAME.test(remote)) throw new GitRemoteError('INVALID_REMOTE', `'${remote.slice(0, 40)}' is not a valid remote name`);
    const result = await this.runner.run(['remote', 'get-url', '--push', '--', remote], { root, signal, timeoutMs: 10_000 });
    if (result.code !== 0) throw new GitRemoteError('NO_REMOTE', `the repository has no remote named '${remote}'`);
    const url = result.stdout.trim().split('\n')[0];
    if (hasUrlUserinfo(url)) throw new GitRemoteError('GIT_URL_USERINFO_REJECTED', 'the remote URL contains credentials; remove them and sign in under Settings → Accounts');
    try {
      return { url, host: parseHttpsRemote(url).host };
    } catch {
      if (this.options.allowFileRemotesForTests && url.startsWith('file://')) return { url, host: null };
      throw new GitRemoteError('REMOTE_NOT_HTTPS', 'only HTTPS remotes are supported');
    }
  }

  /**
   * Fetch the remote's configured branches, or just `branch`. A clone is single-branch,
   * so any other remote branch only becomes available by naming it here.
   */
  async fetch(root: string, opts: RemoteCallOptions & { branch?: string } = {}): Promise<FetchResult> {
    const remote = opts.remote ?? 'origin';
    if (opts.branch !== undefined && !FETCH_BRANCH.test(opts.branch)) {
      throw new GitRemoteError('INVALID_ARGUMENT', `'${String(opts.branch).slice(0, 80)}' is not a valid branch name`);
    }
    const { url } = await this.remoteUrl(root, remote, opts.signal);
    const before = await this.remoteRefs(root, remote, opts.signal);
    const started = Date.now();
    const result = opts.branch
      ? await this.network(['fetch', '--no-tags', '--quiet', remote, `+refs/heads/${opts.branch}:refs/remotes/${remote}/${opts.branch}`], root, url, opts)
      : await this.network(['fetch', '--prune', '--no-tags', '--quiet', remote], root, url, opts);
    if (result.code !== 0) {
      if (opts.branch && /couldn't find remote ref|no such ref/i.test(result.stderr)) {
        throw new GitRemoteError('BRANCH_NOT_FOUND', `the remote '${remote}' has no branch '${opts.branch}'`);
      }
      throw remoteFailure('fetch', result);
    }
    if (opts.branch) await this.followBranch(root, remote, opts.branch, opts.signal);
    const after = await this.remoteRefs(root, remote, opts.signal);
    const updated: string[] = [];
    for (const [ref, oid] of after) {
      const old = before.get(ref);
      if (old === undefined) updated.push(`+ ${ref} ${oid.slice(0, 7)}`);
      else if (old !== oid) updated.push(`${ref} ${old.slice(0, 7)}..${oid.slice(0, 7)}`);
    }
    for (const ref of before.keys()) if (!after.has(ref)) updated.push(`- ${ref}`);
    return { ok: true, remote, updated: updated.slice(0, 50), durationMs: Date.now() - started };
  }

  /**
   * Fetch, then fast-forward the current branch to `target` (its upstream, else the
   * given fallback such as `origin/main`). Never merges or rebases.
   */
  async pullFastForward(root: string, opts: RemoteCallOptions & { fallbackTarget?: string } = {}): Promise<PullResult> {
    const branch = await this.currentBranch(root, opts.signal);
    if (!branch) throw new GitRemoteError('DETACHED_HEAD', 'check out a branch before pulling');
    const upstream = await this.runner.run(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], { root, signal: opts.signal, timeoutMs: 10_000 });
    const target = upstream.code === 0 && upstream.stdout.trim() ? upstream.stdout.trim() : opts.fallbackTarget;
    if (!target) throw new GitRemoteError('NO_UPSTREAM', `branch '${branch}' has no upstream to pull from`);
    const remote = target.split('/')[0];
    await this.fetch(root, { ...opts, remote: REMOTE_NAME.test(remote) ? remote : opts.remote });

    const targetOid = await this.revParse(root, `refs/remotes/${target}`, opts.signal);
    if (!targetOid) throw new GitRemoteError('NO_UPSTREAM', `'${target}' does not exist on the remote`);
    const head = (await this.revParse(root, 'HEAD', opts.signal)) ?? '';
    const behind = await this.count(root, `HEAD..${targetOid}`, opts.signal);
    const ahead = await this.count(root, `${targetOid}..HEAD`, opts.signal);
    if (behind === 0) {
      return { ok: true, outcome: ahead > 0 ? 'local_ahead' : 'up_to_date', branch, target, from: head, to: head, commits: 0, files: [] };
    }
    if (ahead > 0) {
      throw new GitRemoteError('PULL_DIVERGED', `'${branch}' and '${target}' have diverged (${ahead} local, ${behind} remote commits); nothing was changed`, { ahead, behind, branch, target });
    }
    const merge = await this.runner.run(['merge', '--ff-only', '--quiet', targetOid], { root, signal: opts.signal, timeoutMs: NETWORK_TIMEOUT_MS });
    if (merge.code !== 0) {
      const files = overwrittenFiles(merge.stderr);
      if (files.length > 0 || /would be overwritten|Your local changes/i.test(merge.stderr)) {
        throw new GitRemoteError('PULL_BLOCKED_BY_LOCAL_CHANGES', 'uncommitted changes would be overwritten; commit or discard them first; nothing was changed', { files });
      }
      throw new GitCommandError(describeGitFailure('merge', merge), merge);
    }
    const changed = await this.runner.run(['diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z', head, targetOid], { root, signal: opts.signal, timeoutMs: 30_000 });
    const files = changed.code === 0 ? changed.stdout.split('\0').filter(Boolean) : [];
    return { ok: true, outcome: 'fast_forward', branch, target, from: head, to: targetOid, commits: behind, files: files.slice(0, 50) };
  }

  /**
   * What a push of `branch` (default: the checked-out branch) would send: exact tip,
   * remote URL and the commits the remote does not have yet.
   */
  async pushPlan(root: string, opts: RemoteCallOptions & { branch?: string; defaultBranch?: string | null } = {}): Promise<PushPlan> {
    const remote = opts.remote ?? 'origin';
    const { url, host } = await this.remoteUrl(root, remote, opts.signal);
    const branch = opts.branch ?? (await this.currentBranch(root, opts.signal));
    if (!branch) throw new GitRemoteError('DETACHED_HEAD', 'check out a branch before pushing');
    const headOid = await this.revParse(root, `refs/heads/${branch}`, opts.signal);
    if (!headOid) throw new GitRemoteError('BRANCH_NOT_FOUND', `no local branch '${branch}'`);
    const remoteOid = await this.revParse(root, `refs/remotes/${remote}/${branch}`, opts.signal);
    const fallback = opts.defaultBranch ? await this.revParse(root, `refs/remotes/${remote}/${opts.defaultBranch}`, opts.signal) : null;
    const baseRef = remoteOid ? `${remote}/${branch}` : fallback ? `${remote}/${opts.defaultBranch}` : null;
    const baseOid = remoteOid ?? fallback;
    const range = baseOid ? `${baseOid}..${headOid}` : headOid;
    const commitCount = await this.count(root, range, opts.signal);
    const log = await this.runner.run(
      ['log', `--max-count=${MAX_LISTED_COMMITS}`, '--no-color', `--format=%H${FIELD}%s`, range],
      { root, signal: opts.signal, timeoutMs: 30_000 },
    );
    const commits = log.code === 0
      ? log.stdout.split('\n').filter(Boolean).map((line) => {
        const [oid, subject] = line.split(FIELD);
        return { oid, subject: (subject ?? '').slice(0, 200) };
      })
      : [];
    return {
      remote,
      remoteUrl: url,
      host,
      branch,
      headOid,
      remoteOid,
      baseRef,
      commits,
      commitCount,
      isDefaultBranch: Boolean(opts.defaultBranch) && branch === opts.defaultBranch,
    };
  }

  /**
   * Push exactly `headOid` to `refs/heads/<branch>` on the remote. No force, ever: a
   * remote that moved on is reported (PUSH_REJECTED_NON_FAST_FORWARD). On success the
   * remote-tracking ref is updated so later plans and PRs see what the remote has.
   */
  async push(root: string, expected: { branch: string; headOid: string }, opts: RemoteCallOptions = {}): Promise<{ ok: true; remote: string; branch: string; oid: string; created: boolean }> {
    const remote = opts.remote ?? 'origin';
    const { url } = await this.remoteUrl(root, remote, opts.signal);
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(expected.headOid)) throw new GitRemoteError('INVALID_ARGUMENT', 'headOid must be a full commit id');
    const current = await this.revParse(root, `refs/heads/${expected.branch}`, opts.signal);
    if (current !== expected.headOid) {
      throw new GitRemoteError('PUSH_CONTEXT_CHANGED', `'${expected.branch}' moved since the push was approved; ask again`);
    }
    const created = (await this.revParse(root, `refs/remotes/${remote}/${expected.branch}`, opts.signal)) === null;
    const result = await this.network(['push', '--porcelain', '--quiet', remote, `${expected.headOid}:refs/heads/${expected.branch}`], root, url, opts);
    if (result.code !== 0) throw remoteFailure('push', result);
    await this.runner.run(['update-ref', '-m', 'push', `refs/remotes/${remote}/${expected.branch}`, expected.headOid], { root, signal: opts.signal, timeoutMs: 10_000 });
    return { ok: true, remote, branch: expected.branch, oid: expected.headOid, created };
  }

  async currentBranch(root: string, signal?: AbortSignal): Promise<string | null> {
    const head = await this.runner.run(['symbolic-ref', '--quiet', '--short', 'HEAD'], { root, signal, timeoutMs: 10_000 });
    return head.code === 0 && head.stdout.trim() ? head.stdout.trim() : null;
  }

  async revParse(root: string, ref: string, signal?: AbortSignal): Promise<string | null> {
    const result = await this.runner.run(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { root, signal, timeoutMs: 10_000 });
    return result.code === 0 ? result.stdout.trim() : null;
  }

  private async count(root: string, range: string, signal?: AbortSignal): Promise<number> {
    const result = await this.runner.run(['rev-list', '--count', range], { root, signal, timeoutMs: 30_000 });
    return result.code === 0 ? Number(result.stdout.trim()) || 0 : 0;
  }

  /**
   * Make `branch` one of the branches the remote is followed for, so later plain fetches
   * update it and a local branch can track it (a single-branch clone follows only one).
   */
  private async followBranch(root: string, remote: string, branch: string, signal?: AbortSignal): Promise<void> {
    const configured = await this.runner.run(['config', '--get-all', `remote.${remote}.fetch`], { root, signal, timeoutMs: 10_000 });
    const specs = configured.code === 0 ? configured.stdout.split('\n').map((l) => l.trim().replace(/^\+/, '')) : [];
    if (specs.some((spec) => spec.startsWith('refs/heads/*:') || spec.startsWith(`refs/heads/${branch}:`))) return;
    const added = await this.runner.run(['remote', 'set-branches', '--add', remote, branch], { root, signal, timeoutMs: 10_000 });
    if (added.code !== 0) throw new GitCommandError(describeGitFailure('remote', added), added);
  }

  private async remoteRefs(root: string, remote: string, signal?: AbortSignal): Promise<Map<string, string>> {
    const result = await this.runner.run(['branch', '--remotes', '--no-color', '--format=%(refname:short)%00%(objectname)'], { root, signal, timeoutMs: 10_000 });
    const refs = new Map<string, string>();
    if (result.code !== 0) return refs;
    for (const line of result.stdout.split('\n')) {
      const [ref, oid] = line.split('\0');
      if (ref && oid && ref.startsWith(`${remote}/`) && !ref.endsWith('/HEAD')) refs.set(ref, oid);
    }
    return refs;
  }

  private network(args: string[], root: string, url: string, opts: RemoteCallOptions): Promise<GitResult> {
    const config: Record<string, string> = {};
    if (this.options.allowFileRemotesForTests && url.startsWith('file://')) config['protocol.file.allow'] = 'always';
    return this.runner.run(args, {
      root,
      signal: opts.signal,
      timeoutMs: this.options.timeoutMs ?? NETWORK_TIMEOUT_MS,
      ...(opts.accountRef ? { accountRef: opts.accountRef } : {}),
      config,
    });
  }
}

/** Where the owner gives the PocketAgents GitHub App access to more repositories. */
export const GITHUB_APP_ACCESS_HINT = 'If this is your GitHub repository, ask the owner to give the PocketAgents GitHub app access to it: in the app, Settings › Accounts › Choose repositories (on GitHub: https://github.com/settings/installations, Configure next to PocketAgent App), then try again.';

/** Classify a failed fetch/push into a stable code with a one-line, scrubbed reason. */
export function remoteFailure(subcommand: 'fetch' | 'push', result: GitResult): GitRemoteError {
  const text = `${result.stderr}\n${result.stdout}`;
  const detail = describeGitFailure(subcommand, result);
  if (result.timedOut) return new GitRemoteError('GIT_TIMEOUT', `${subcommand} took too long`);
  if (result.aborted) return new GitRemoteError('GIT_ABORTED', `${subcommand} was cancelled`);
  if (subcommand === 'push' && /non-fast-forward|fetch first|\[rejected\]|failed to push some refs.*rejected|stale info/i.test(text)) {
    return new GitRemoteError('PUSH_REJECTED_NON_FAST_FORWARD', 'the remote branch has commits this branch does not have; fetch/pull first (force push is never used)');
  }
  if (/protected branch|GH006|pre-receive hook declined/i.test(text)) {
    return new GitRemoteError('PUSH_REJECTED_PROTECTED', 'the remote refused the push (protected branch or server rule)');
  }
  if (/could not read Username|Authentication failed|terminal prompts disabled|invalid username or password|HTTP 401/i.test(text)) {
    return new GitRemoteError('GIT_AUTH_REQUIRED', 'the remote needs credentials; connect the account under Settings → Accounts');
  }
  // The phone signs in to GitHub through the PocketAgents GitHub App, which only sees the repositories
  // it is installed on: a 403/404 there usually means the owner has not given the app that repository.
  const githubHint = /github\.com/i.test(text) ? ` ${GITHUB_APP_ACCESS_HINT}` : '';
  if (/HTTP 403|returned error: 403|Permission to .* denied|access denied|403 Forbidden/i.test(text)) {
    return new GitRemoteError('GIT_PERMISSION_DENIED', subcommand === 'push'
      ? `the connected account cannot write to this repository.${githubHint}`
      : `the connected account cannot read this repository.${githubHint}`);
  }
  if (/HTTP 404|returned error: 404|repository .* not found|not found/i.test(text)) {
    return new GitRemoteError('GIT_REMOTE_NOT_FOUND', `the remote repository was not found (or the account cannot see it).${githubHint}`);
  }
  if (/Could not resolve host|Failed to connect|Connection timed out|Network is unreachable|Couldn't connect/i.test(text)) {
    return new GitRemoteError('GIT_NETWORK', 'no connection to the remote host');
  }
  return new GitRemoteError('GIT_FAILED', detail.replace(/^GIT_FAILED: /, ''));
}

function overwrittenFiles(stderr: string): string[] {
  const out: string[] = [];
  let collecting = false;
  for (const line of stderr.split('\n')) {
    if (/would be overwritten by merge|untracked working tree files would be/i.test(line)) {
      collecting = true;
      continue;
    }
    if (collecting) {
      if (/^\s+\S/.test(line)) out.push(line.trim());
      else collecting = false;
    }
  }
  return out.slice(0, 20);
}
