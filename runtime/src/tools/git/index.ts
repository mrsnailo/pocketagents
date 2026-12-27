import path from 'node:path';
import { lstat, mkdir, open, writeFile } from 'node:fs/promises';
import { assertWritableWorkspacePath, pathTouchesGitDir, resolveContainedPath } from '../../adapters/toolhost/security.js';
import { GitCommandError, describeGitFailure, type GitResult, type GitRunner } from '../../git/runner.js';
import {
  DIFF_SAFETY_ARGS,
  assertSafeRef,
  capPatchPerFile,
  diffSummary,
  parseNumstat,
  resolveCommit,
  untrackedFiles,
  type DiffSpec,
  type DiffSummary,
} from '../../git/diff.js';
import type {
  GitBranchEntry,
  GitBranchListResult,
  CheckoutResult,
  GitListFilesResult,
  GitCallContext,
  GitCommitOptions,
  GitDiffOptions,
  GitDiffResult,
  GitShowResult,
  GitCommitResult,
  GitLogEntry,
  GitStatusEntry,
  GitStatusResult,
} from './types.js';

export type * from './types.js';

export interface GitToolConfig {
  /** Fixed root, or a resolver returning the active project's workspace per call. */
  workspaceDir: string | (() => string);
  /** The git runner (the only component allowed to execute git). */
  runner: GitRunner;
}

export const AGENT_COAUTHOR_EMAIL = 'agent@pocketagents.local';
const MAX_LOG_DEPTH = 200;
const MAX_COMMIT_MESSAGE_CHARS = 20_000;
const FIELD = '\x1f';
const RECORD = '\x1e';

/** Agent display name made safe for a `Name <email>` trailer. */
export function coAuthorTrailer(agentName: string | undefined): string {
  const name = (agentName ?? '').replace(/[<>\r\n\0]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100) || 'PocketAgents Agent';
  return `Co-authored-by: ${name} <${AGENT_COAUTHOR_EMAIL}>`;
}

/**
 * Typed git tools exposed to agents (git_status, git_log, git_add, git_commit). Paths
 * are confined to the active workspace; every command goes through GitRunner, and the
 * commit author is always the owner identity the runner supplies.
 */
export class GitTool {
  constructor(private readonly config: GitToolConfig) {}

  private workspaceDir(): string {
    const { workspaceDir } = this.config;
    return typeof workspaceDir === 'function' ? workspaceDir() : workspaceDir;
  }

  private resolveDir(subpath = '', ctx: GitCallContext = {}): { root: string; cwd: string } {
    // A session worktree (G2.5) resolved by the caller wins over the project checkout.
    const root = ctx.workspaceDir ?? this.workspaceDir();
    const cwd = resolveContainedPath(subpath, root);
    if (cwd === null) {
      throw new Error(`PATH_TRAVERSAL_DENIED: subpath '${subpath}' resolves outside workspace`);
    }
    return { root, cwd };
  }

  async status(subpath = '', ctx: GitCallContext = {}): Promise<GitStatusResult> {
    const { root, cwd } = this.resolveDir(subpath, ctx);
    const result = await this.run(
      ['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all', '--', '.'],
      root, cwd, ctx,
    );
    return { ...parsePorcelainV2(result.stdout), ...(result.truncated ? { truncated: true } : {}) };
  }

  async log(depth = 10, subpath = '', ctx: GitCallContext = {}): Promise<GitLogEntry[]> {
    const { root, cwd } = this.resolveDir(subpath, ctx);
    const n = Math.min(Math.max(Math.trunc(Number(depth) || 10), 1), MAX_LOG_DEPTH);
    // No commits yet: an empty history, not an error.
    const head = await this.config.runner.run(['rev-parse', '--verify', '--quiet', 'HEAD'], { root, cwd, signal: ctx.signal });
    if (head.code !== 0) {
      await this.run(['rev-parse', '--git-dir'], root, cwd, ctx); // surfaces NOT_A_GIT_REPOSITORY
      return [];
    }
    const result = await this.run(
      ['log', `--max-count=${n}`, '--no-color', `--format=%H${FIELD}%an${FIELD}%ae${FIELD}%at${FIELD}%B${RECORD}`],
      root, cwd, ctx,
    );
    return result.stdout
      .split(RECORD)
      .map((record) => record.replace(/^\n/, ''))
      .filter((record) => record.length > 0)
      .map((record) => {
        const [oid, name, email, at, ...message] = record.split(FIELD);
        return {
          oid,
          message: message.join(FIELD).trim(),
          author: { name, email, timestamp: Number(at) },
        };
      });
  }

  async add(filepath: string, subpath = '', ctx: GitCallContext = {}): Promise<{ ok: boolean; path: string }> {
    const result = await this.addPaths([filepath], subpath, ctx);
    return { ok: true, path: result.paths[0] };
  }

  /**
   * Stage files (including deletions). Every path must stay inside the workspace, may
   * not touch `.git`, and may not use pathspec magic (`:(top)`, `:/`, `:!`): magic is
   * rejected up front and GIT_LITERAL_PATHSPECS (runner env) keeps the rest literal.
   */
  async addPaths(filepaths: readonly string[], subpath = '', ctx: GitCallContext = {}): Promise<{ ok: boolean; paths: string[] }> {
    const { root, cwd } = this.resolveDir(subpath, ctx);
    if (!Array.isArray(filepaths) || filepaths.length === 0) throw new Error('INVALID_ARGUMENT: filepath is required');
    if (filepaths.length > MAX_ADD_PATHS) throw new Error(`INVALID_ARGUMENT: at most ${MAX_ADD_PATHS} paths per call`);
    const rels = filepaths.map((filepath) => {
      if (typeof filepath !== 'string' || filepath.length === 0) throw new Error('INVALID_ARGUMENT: filepath is required');
      if (filepath.startsWith(':')) throw new Error(`PATHSPEC_MAGIC_REJECTED: '${filepath.slice(0, 40)}' uses pathspec magic; pass plain paths`);
      const target = resolveContainedPath(filepath, cwd);
      if (target === null || target === cwd || resolveContainedPath(target, root) === null) {
        throw new Error(`PATH_TRAVERSAL_DENIED: filepath '${filepath}' resolves outside workspace`);
      }
      const rel = path.relative(cwd, target);
      if (pathTouchesGitDir(filepath) || pathTouchesGitDir(path.relative(root, target))) {
        throw new Error('GIT_DIR_WRITE_DENIED: files under .git cannot be staged');
      }
      return rel;
    });
    // `--` ends options; GIT_LITERAL_PATHSPECS (runner env) disables pathspec magic.
    await this.run(['add', '--', ...rels], root, cwd, ctx);
    return { ok: true, paths: rels };
  }

  /**
   * Bounded diff: file stats plus unified hunks capped per file and in total.
   * `staged` = index vs HEAD; `against` = working tree vs that commit; default =
   * working tree vs index. Untracked files are listed by name.
   */
  async diff(opts: GitDiffOptions = {}, ctx: GitCallContext = {}): Promise<GitDiffResult> {
    const { root, cwd } = this.resolveDir(opts.subpath ?? '', ctx);
    if (opts.staged && opts.against) throw new Error('INVALID_ARGUMENT: use either staged or against, not both');
    const spec: DiffSpec = opts.against ? { kind: 'worktree', against: assertSafeRef(opts.against, 'against') }
      : opts.staged ? { kind: 'staged' } : { kind: 'unstaged' };
    if (spec.kind === 'worktree') await resolveCommit(this.config.runner, root, spec.against, ctx.signal);
    const scope = path.relative(root, cwd) || '.';
    const summary = await diffSummary(this.config.runner, root, spec, { signal: ctx.signal, paths: [scope], maxFiles: 200 });
    const maxChars = clampInt(opts.maxChars, 1_000, 60_000, 20_000);
    const patchResult = await this.config.runner.run(
      ['diff', ...DIFF_SAFETY_ARGS, '-M', '-U3', ...(spec.kind === 'staged' ? ['--cached'] : spec.kind === 'worktree' ? [spec.against] : []), '--', scope],
      { root, signal: ctx.signal, maxOutputBytes: 512 * 1024 },
    );
    if (patchResult.code !== 0) throw this.toError('diff', patchResult);
    const capped = capPatchPerFile(patchResult.stdout, Math.max(Math.floor(maxChars / 4), 2_000), maxChars);
    const untracked = spec.kind === 'staged' ? { paths: [], truncated: false } : await untrackedFiles(this.config.runner, cwd, ctx.signal, 100);
    return {
      mode: spec.kind === 'worktree' ? 'against' : spec.kind,
      ...(spec.kind === 'worktree' ? { against: spec.against } : {}),
      ...statOf(summary),
      untracked: untracked.paths,
      patch: capped.text,
      truncated: summary.truncated || patchResult.truncated || capped.truncatedFiles > 0 || untracked.truncated,
    };
  }

  /** A commit (metadata, stat, capped patch), or one file's content at a revision. */
  async show(opts: { ref?: string; path?: string; maxChars?: number } = {}, ctx: GitCallContext = {}): Promise<GitShowResult> {
    const { root } = this.resolveDir('', ctx);
    const ref = assertSafeRef(opts.ref ?? 'HEAD');
    const maxChars = clampInt(opts.maxChars, 1_000, 60_000, 20_000);
    const oid = await resolveCommit(this.config.runner, root, ref, ctx.signal);
    if (opts.path !== undefined) {
      const file = normalizeTreePath(opts.path);
      const result = await this.config.runner.run(['show', ...DIFF_SAFETY_ARGS, `${oid}:${file}`], { root, signal: ctx.signal, maxOutputBytes: maxChars * 4 });
      if (result.code !== 0) {
        if (/does not exist|exists on disk, but not in/i.test(result.stderr)) throw new Error(`PATH_NOT_FOUND: '${file}' is not in ${ref}`);
        throw this.toError('show', result);
      }
      if (result.stdout.includes('\0')) return { oid, path: file, binary: true, content: '', truncated: false };
      const truncated = result.truncated || result.stdout.length > maxChars;
      return { oid, path: file, binary: false, content: result.stdout.slice(0, maxChars), truncated };
    }
    const meta = await this.run(['log', '-1', '--no-color', `--format=%H${FIELD}%an${FIELD}%ae${FIELD}%at${FIELD}%P${FIELD}%B`, oid], root, root, ctx);
    const [hash, name, email, at, parents, ...message] = meta.stdout.split(FIELD);
    const parentList = parents.trim() ? parents.trim().split(/\s+/) : [];
    // A root commit is shown against the empty tree; a merge against its first parent.
    const stat = await this.config.runner.run(
      ['show', ...DIFF_SAFETY_ARGS, '-M', '--format=', '--numstat', '-z', ...(parentList.length > 1 ? ['--first-parent'] : []), oid],
      { root, signal: ctx.signal, maxOutputBytes: 1024 * 1024 },
    );
    if (stat.code !== 0) throw this.toError('show', stat);
    const patch = await this.config.runner.run(
      ['show', ...DIFF_SAFETY_ARGS, '-M', '-U3', '--format=', ...(parentList.length > 1 ? ['--first-parent'] : []), oid],
      { root, signal: ctx.signal, maxOutputBytes: 512 * 1024 },
    );
    if (patch.code !== 0) throw this.toError('show', patch);
    const files = parseNumstat(stat.stdout);
    const capped = capPatchPerFile(patch.stdout, Math.max(Math.floor(maxChars / 4), 2_000), maxChars);
    let additions = 0;
    let deletions = 0;
    for (const f of files) {
      additions += f.additions ?? 0;
      deletions += f.deletions ?? 0;
    }
    return {
      oid: hash.trim(),
      parents: parentList,
      author: { name, email, timestamp: Number(at) },
      message: message.join(FIELD).trim(),
      files: files.slice(0, 200).map((f) => ({ path: f.path, ...(f.oldPath ? { oldPath: f.oldPath } : {}), additions: f.additions, deletions: f.deletions, binary: f.binary })),
      additions,
      deletions,
      patch: capped.text,
      truncated: files.length > 200 || patch.truncated || capped.truncatedFiles > 0,
    };
  }

  /** Local branches (and remote-tracking ones with `all`), current branch marked. */
  async branchList(opts: { all?: boolean } = {}, ctx: GitCallContext = {}): Promise<GitBranchListResult> {
    const { root } = this.resolveDir('', ctx);
    const format = ['%(HEAD)', '%(refname)', '%(objectname:short)', '%(upstream:short)', '%(upstream:track)', '%(contents:subject)'].join('%00');
    const result = await this.run(['branch', '--list', '--no-color', `--format=${format}`, ...(opts.all ? ['--all'] : [])], root, root, ctx);
    const branches: GitBranchEntry[] = [];
    let current: string | null = null;
    for (const line of result.stdout.split('\n')) {
      if (!line) continue;
      const [head, refname, oid, upstream, track, subject] = line.split('\0');
      if (!refname || refname.endsWith('/HEAD')) continue;
      const remote = refname.startsWith('refs/remotes/');
      const name = refname.replace(/^refs\/(heads|remotes)\//, '');
      if (head === '*') current = name;
      branches.push({
        name,
        current: head === '*',
        remote,
        oid,
        ...(upstream ? { upstream } : {}),
        ...(track ? { track: track.replace(/^\[|\]$/g, '') } : {}),
        subject: (subject ?? '').slice(0, 120),
      });
      if (branches.length >= MAX_BRANCHES) break;
    }
    return { current, branches, truncated: branches.length >= MAX_BRANCHES };
  }

  /** Create a branch at `startPoint` (default HEAD) without switching to it. */
  async branchCreate(name: string, startPoint: string | undefined, ctx: GitCallContext = {}): Promise<{ ok: true; branch: string; oid: string }> {
    const { root } = this.resolveDir('', ctx);
    const branch = assertBranchName(name);
    const start = startPoint === undefined || startPoint === '' ? 'HEAD' : assertSafeRef(startPoint, 'startPoint');
    const oid = await resolveCommit(this.config.runner, root, start, ctx.signal);
    const exists = await this.config.runner.run(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { root, signal: ctx.signal });
    if (exists.code === 0) throw new Error(`BRANCH_EXISTS: '${branch}' already exists`);
    await this.run(['branch', '--no-track', branch, oid], root, root, ctx);
    return { ok: true, branch, oid };
  }

  /**
   * Switch the (session) worktree to another local branch, or create one from HEAD.
   * `branch` may also name a remote-tracking branch (`origin/develop`): the session then
   * works on a local branch that tracks it, at the remote's commit. When the local branch
   * of that name is checked out elsewhere, `ownBranch` is created from the remote branch.
   * Refuses with uncommitted changes unless `discardChanges` is explicitly true.
   */
  async checkout(opts: { branch: string; create?: boolean; discardChanges?: boolean; ownBranch?: string }, ctx: GitCallContext = {}): Promise<CheckoutResult> {
    const { root } = this.resolveDir('', ctx);
    const branch = assertBranchName(opts?.branch);
    const status = await this.status('', ctx);
    const tracked = status.entries.filter((e) => !e.untracked);
    if (tracked.length > 0 && opts.discardChanges !== true) {
      const files = tracked.slice(0, 20).map((e) => e.filepath).join(', ');
      throw new Error(`CHECKOUT_DIRTY_TREE: uncommitted changes in ${files}; commit them first or pass discardChanges: true to drop them`);
    }
    const refExists = async (ref: string) =>
      (await this.config.runner.run(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { root, signal: ctx.signal })).code === 0;
    const discard = opts.discardChanges === true ? ['--discard-changes'] : [];
    const finish = async (name: string, extra: Partial<CheckoutResult> = {}): Promise<CheckoutResult> => {
      const head = await this.run(['rev-parse', 'HEAD'], root, root, ctx);
      return { ok: true, branch: name, previous: status.branch, oid: head.stdout.trim(), ...extra };
    };
    const inUse = (stderr: string) => /already (checked out|used by worktree)/i.test(stderr);

    if (!opts.create && !(await refExists(`refs/heads/${branch}`))) {
      const slash = branch.indexOf('/');
      if (slash > 0 && (await refExists(`refs/remotes/${branch}`))) {
        return await this.checkoutRemoteBranch({ root, tracking: branch, local: branch.slice(slash + 1), ownBranch: opts.ownBranch, discard, refExists, inUse, finish }, ctx);
      }
      if (slash > 0) {
        throw new Error(`BRANCH_NOT_FOUND: '${branch}' has not been fetched. Run git_fetch with branch: '${branch.slice(slash + 1)}', then check it out again.`);
      }
      if (await refExists(`refs/remotes/origin/${branch}`)) {
        throw new Error(`BRANCH_NOT_FOUND: no local branch '${branch}', but the remote has it: check out 'origin/${branch}' to work from it.`);
      }
      throw new Error(`BRANCH_NOT_FOUND: no local branch '${branch}'. If the remote has it, run git_fetch with branch: '${branch}' and check out 'origin/${branch}'; to start a new branch pass create: true.`);
    }
    const args = ['switch', '--quiet', ...discard, ...(opts.create ? ['-c', branch] : [branch])];
    const result = await this.config.runner.run(args, { root, signal: ctx.signal });
    if (result.code !== 0) {
      if (inUse(result.stderr)) throw new Error(branchInUseMessage(branch, await refExists(`refs/remotes/origin/${branch}`)));
      if (/already exists/i.test(result.stderr)) throw new Error(`BRANCH_EXISTS: '${branch}' already exists`);
      throw this.toError('switch', result);
    }
    return await finish(branch);
  }

  private async checkoutRemoteBranch(
    p: {
      root: string; tracking: string; local: string; ownBranch?: string; discard: string[];
      refExists: (ref: string) => Promise<boolean>; inUse: (stderr: string) => boolean;
      finish: (name: string, extra?: Partial<CheckoutResult>) => Promise<CheckoutResult>;
    },
    ctx: GitCallContext,
  ): Promise<CheckoutResult> {
    const { root, tracking } = p;
    const sw = (args: string[]) => this.config.runner.run(['switch', '--quiet', ...p.discard, ...args], { root, signal: ctx.signal });
    // Existing local branch: switch to it and bring it up to the remote when nothing is lost.
    const useExisting = async (name: string): Promise<CheckoutResult | 'in_use'> => {
      const result = await sw([name]);
      if (result.code !== 0) {
        if (p.inUse(result.stderr)) return 'in_use';
        throw this.toError('switch', result);
      }
      const ahead = Number((await this.run(['rev-list', '--count', `refs/remotes/${tracking}..HEAD`], root, root, ctx)).stdout.trim()) || 0;
      const behind = Number((await this.run(['rev-list', '--count', `HEAD..refs/remotes/${tracking}`], root, root, ctx)).stdout.trim()) || 0;
      if (behind > 0 && ahead === 0) {
        await this.run(['merge', '--ff-only', '--quiet', `refs/remotes/${tracking}`], root, root, ctx);
        return await p.finish(name, { tracking, updated: behind });
      }
      return await p.finish(name, { tracking, ...(ahead > 0 ? { ahead } : {}), ...(behind > 0 ? { behind } : {}) });
    };
    const createFrom = async (name: string): Promise<CheckoutResult> => {
      const result = await sw(['-c', name, '--track', `refs/remotes/${tracking}`]);
      if (result.code !== 0) throw this.toError('switch', result);
      return await p.finish(name, { tracking, created: true });
    };

    if (!(await p.refExists(`refs/heads/${p.local}`))) return await createFrom(p.local);
    const existing = await useExisting(p.local);
    if (existing !== 'in_use') return existing;
    if (!p.ownBranch) throw new Error(branchInUseMessage(p.local, false));
    const own = assertBranchName(p.ownBranch);
    if (!(await p.refExists(`refs/heads/${own}`))) return await createFrom(own);
    const mine = await useExisting(own);
    if (mine === 'in_use') throw new Error(branchInUseMessage(own, false));
    return mine;
  }

  /**
   * List the files of the working copy: tracked files plus untracked ones that are not
   * ignored. Without `glob`, entries below `depth` levels are folded into their directory
   * with a file count, so a large repository still fits in one answer.
   */
  async listFiles(opts: { path?: string; depth?: number; glob?: string; limit?: number } = {}, ctx: GitCallContext = {}): Promise<GitListFilesResult> {
    const { root, cwd } = this.resolveDir(opts.path ?? '', ctx);
    const base = path.relative(root, cwd).split(path.sep).join('/');
    if (pathTouchesGitDir(base)) throw new Error('GIT_DIR_READ_DENIED: .git is repository metadata; use the git tools');
    const depth = clampInt(opts.depth, 1, 10, 2);
    const limit = clampInt(opts.limit, 1, MAX_LIST_ENTRIES, 200);
    const glob = typeof opts.glob === 'string' && opts.glob.trim() ? opts.glob.trim() : null;
    if (glob && glob.length > 200) throw new Error('INVALID_ARGUMENT: glob is too long');
    const result = await this.run(
      ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', '.'],
      root, cwd, { ...ctx },
    );
    // Paths are relative to `cwd`; a tracked file deleted from disk is still listed until staged.
    const files = [...new Set(result.stdout.split('\0').filter(Boolean))].sort();
    const prefix = base ? `${base}/` : '';
    const entries: GitListFilesResult['entries'] = [];
    if (glob) {
      const match = globMatcher(glob);
      for (const file of files) {
        if (match(file) || match(prefix + file)) entries.push({ path: prefix + file, type: 'file' });
      }
    } else {
      const dirs = new Map<string, { path: string; type: 'dir'; files: number }>();
      for (const file of files) {
        const parts = file.split('/');
        if (parts.length <= depth) {
          entries.push({ path: prefix + file, type: 'file' });
          continue;
        }
        const dir = `${prefix}${parts.slice(0, depth).join('/')}/`;
        let entry = dirs.get(dir);
        if (!entry) {
          entry = { path: dir, type: 'dir', files: 0 };
          dirs.set(dir, entry);
          entries.push(entry);
        }
        entry.files++;
      }
    }
    return {
      path: base || '.',
      totalFiles: files.length,
      entries: entries.slice(0, limit),
      ...(entries.length > limit || result.truncated ? { truncated: true, hint: 'More entries exist: pass a deeper path or a glob to narrow the listing.' } : {}),
      ...(files.length === 0 ? { empty: true } : {}),
    };
  }

  /** Read a working-tree file (capped). `.git` metadata is not readable. */
  async readFile(filepath: string, opts: { maxChars?: number } = {}, ctx: GitCallContext = {}): Promise<{ path: string; content: string; size: number; binary: boolean; truncated: boolean }> {
    const { root } = this.resolveDir('', ctx);
    if (typeof filepath !== 'string' || !filepath) throw new Error('INVALID_ARGUMENT: path is required');
    const target = resolveContainedPath(filepath, root);
    if (target === null) throw new Error(`PATH_TRAVERSAL_DENIED: '${filepath}' resolves outside the workspace`);
    if (pathTouchesGitDir(filepath) || pathTouchesGitDir(path.relative(root, target))) throw new Error('GIT_DIR_READ_DENIED: .git is repository metadata; use the git tools');
    let info;
    try {
      info = await lstat(target);
    } catch {
      throw new Error(`PATH_NOT_FOUND: '${filepath}'`);
    }
    if (!info.isFile()) throw new Error(`NOT_A_FILE: '${filepath}'`);
    const maxChars = clampInt(opts.maxChars, 1_000, 200_000, 40_000);
    const handle = await open(target, 'r');
    try {
      const buffer = Buffer.alloc(Math.min(info.size, maxChars * 4));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const bytes = buffer.subarray(0, bytesRead);
      const rel = path.relative(root, target);
      if (bytes.includes(0)) return { path: rel, content: '', size: info.size, binary: true, truncated: false };
      const text = bytes.toString('utf8');
      return { path: rel, content: text.slice(0, maxChars), size: info.size, binary: false, truncated: text.length > maxChars || info.size > bytesRead };
    } finally {
      await handle.close();
    }
  }

  /** Create or overwrite a working-tree file. Never inside `.git`. */
  async writeFile(filepath: string, content: string, ctx: GitCallContext = {}): Promise<{ ok: true; path: string; bytes: number; created: boolean }> {
    const { root } = this.resolveDir('', ctx);
    if (typeof filepath !== 'string' || !filepath) throw new Error('INVALID_ARGUMENT: path is required');
    if (typeof content !== 'string') throw new Error('INVALID_ARGUMENT: content must be a string');
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > MAX_WRITE_BYTES) throw new Error(`INVALID_ARGUMENT: content exceeds ${MAX_WRITE_BYTES} bytes`);
    const target = assertWritableWorkspacePath(filepath, root);
    if (target === root) throw new Error('INVALID_ARGUMENT: path names the workspace itself');
    let created = true;
    try {
      const info = await lstat(target);
      if (!info.isFile()) throw new Error(`NOT_A_FILE: '${filepath}'`);
      created = false;
    } catch (e) {
      if (e instanceof Error && e.message.startsWith('NOT_A_FILE')) throw e;
    }
    await mkdir(path.dirname(target), { recursive: true });
    // Re-check after creating parents: a parent could be a symlink created concurrently.
    assertWritableWorkspacePath(path.relative(root, target), root);
    await writeFile(target, content, 'utf8');
    return { ok: true, path: path.relative(root, target), bytes, created };
  }

  async commit(opts: GitCommitOptions, ctx: GitCallContext = {}): Promise<GitCommitResult> {
    const { root, cwd } = this.resolveDir(opts?.subpath ?? '', ctx);
    const message = typeof opts?.message === 'string' ? opts.message.trim() : '';
    if (!message) throw new Error('INVALID_ARGUMENT: commit message is required');
    if (message.length > MAX_COMMIT_MESSAGE_CHARS) throw new Error('INVALID_ARGUMENT: commit message is too long');
    const trailer = coAuthorTrailer(ctx.agentName);
    const identity = this.config.runner.ownerIdentity({ root });
    // Author/committer come only from the runner (-c user.name/user.email); any
    // agent-supplied author fields are ignored by construction.
    const result = await this.config.runner.run(
      ['commit', '--quiet', '--cleanup=whitespace', '-m', message, '--trailer', trailer],
      { root, cwd, signal: ctx.signal, identity },
    );
    if (result.code !== 0) {
      const text = `${result.stdout}\n${result.stderr}`;
      if (/nothing to commit|nothing added to commit|no changes added to commit/i.test(text)) {
        throw new Error('NOTHING_TO_COMMIT: stage changes with git_add first');
      }
      throw this.toError('commit', result);
    }
    const head = await this.run(['rev-parse', 'HEAD'], root, cwd, ctx);
    return {
      oid: head.stdout.trim(),
      author: `${identity.name} <${identity.email}>`,
      coAuthoredBy: trailer.slice('Co-authored-by: '.length),
    };
  }

  private async run(args: string[], root: string, cwd: string, ctx: GitCallContext) {
    const result = await this.config.runner.run(args, { root, cwd, signal: ctx.signal });
    if (result.code !== 0) throw this.toError(args[0], result);
    return result;
  }

  private toError(subcommand: string, result: GitResult): Error {
    if (/not a git repository/i.test(result.stderr)) {
      return new Error('NOT_A_GIT_REPOSITORY: the workspace has no git repository');
    }
    return new GitCommandError(describeGitFailure(subcommand, result), result);
  }
}

const MAX_ADD_PATHS = 100;
const MAX_BRANCHES = 200;
const MAX_WRITE_BYTES = 1024 * 1024;
const MAX_LIST_ENTRIES = 1000;

/** Matcher for a simple glob: `*` within a path segment, `**` across segments, `?` one character. */
export function globMatcher(glob: string): (file: string) => boolean {
  let source = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') { i++; source += '(?:.*/)?'; } else source += '.*';
      } else source += '[^/]*';
    } else if (ch === '?') source += '[^/]';
    else source += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  // A pattern without a slash matches the file name in any directory (like .gitignore).
  const re = new RegExp(glob.includes('/') ? `^${source}$` : `(?:^|/)${source}$`);
  return (file) => re.test(file);
}
const BRANCH_NAME = /^(?!-)(?!\/)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)(?!.*\.lock(\/|$))(?!.*[/.]$)[A-Za-z0-9._\/-]{1,200}$/;

/** Throw unless `name` is a plain, valid local branch name. */
function branchInUseMessage(branch: string, onRemote: boolean): string {
  const hint = onRemote ? ` To work from the remote's copy on a branch of your own, check out 'origin/${branch}'.` : '';
  return `BRANCH_IN_USE: '${branch}' is checked out in another working copy (the project checkout or another chat).${hint}`;
}

export function assertBranchName(name: unknown): string {
  if (typeof name !== 'string' || !BRANCH_NAME.test(name) || name === 'HEAD' || name.split('/').some((part) => part.startsWith('.'))) {
    throw new Error(`INVALID_ARGUMENT: '${String(name).slice(0, 80)}' is not a valid branch name`);
  }
  return name;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback;
  return Math.min(Math.max(n, min), max);
}

/** A repository-relative path for `rev:path` lookups (no traversal, no absolute paths). */
function normalizeTreePath(p: unknown): string {
  if (typeof p !== 'string' || !p || p.includes('\0')) throw new Error('INVALID_ARGUMENT: path is required');
  const normalized = path.posix.normalize(p.replace(/\\/g, '/')).replace(/^\.\//, '');
  if (normalized.startsWith('/') || normalized === '..' || normalized.startsWith('../') || normalized === '.') {
    throw new Error(`PATH_TRAVERSAL_DENIED: '${p}'`);
  }
  return normalized;
}

function statOf(summary: DiffSummary) {
  return {
    files: summary.files.map((f) => ({
      path: f.path,
      ...(f.oldPath ? { oldPath: f.oldPath } : {}),
      status: f.status,
      additions: f.additions,
      deletions: f.deletions,
      ...(f.binary ? { binary: true } : {}),
    })),
    additions: summary.additions,
    deletions: summary.deletions,
  };
}

/** Parse `git status --porcelain=v2 -z --branch` output. */
export function parsePorcelainV2(stdout: string): Omit<GitStatusResult, 'truncated'> {
  const fields = stdout.split('\0');
  const entries: GitStatusEntry[] = [];
  let branch: string | null = null;
  let unborn = false;
  let upstream: string | undefined;
  let ahead: number | undefined;
  let behind: number | undefined;

  const entry = (filepath: string, x: string, y: string, extra: Partial<GitStatusEntry> = {}): GitStatusEntry => ({
    filepath,
    staged: x !== '.' && x !== '?' && x !== 'U',
    modified: y === 'M' || y === 'T',
    untracked: false,
    deleted: x === 'D' || y === 'D',
    conflicted: false,
    index: x,
    worktree: y,
    ...extra,
  });

  for (let i = 0; i < fields.length; i++) {
    const line = fields[i];
    if (!line) continue;
    if (line.startsWith('# ')) {
      const [key, ...rest] = line.slice(2).split(' ');
      const value = rest.join(' ');
      if (key === 'branch.oid') unborn = value === '(initial)';
      else if (key === 'branch.head') branch = value === '(detached)' ? null : value;
      else if (key === 'branch.upstream') upstream = value;
      else if (key === 'branch.ab') {
        const m = /^\+(\d+) -(\d+)$/.exec(value);
        if (m) {
          ahead = Number(m[1]);
          behind = Number(m[2]);
        }
      }
      continue;
    }
    const kind = line[0];
    if (kind === '1') {
      // 1 XY sub mH mI mW hH hI path
      const parts = splitN(line, ' ', 9);
      entries.push(entry(parts[8], parts[1][0], parts[1][1]));
    } else if (kind === '2') {
      // 2 XY sub mH mI mW hH hI Xscore path, then NUL origPath
      const parts = splitN(line, ' ', 10);
      const origPath = fields[++i];
      entries.push(entry(parts[9], parts[1][0], parts[1][1], { renamedFrom: origPath }));
    } else if (kind === 'u') {
      // u XY sub m1 m2 m3 mW h1 h2 h3 path
      const parts = splitN(line, ' ', 11);
      entries.push({ ...entry(parts[10], parts[1][0], parts[1][1]), staged: false, modified: false, deleted: false, conflicted: true });
    } else if (kind === '?') {
      entries.push({
        filepath: line.slice(2),
        staged: false,
        modified: false,
        untracked: true,
        deleted: false,
        conflicted: false,
        index: '?',
        worktree: '?',
      });
    }
  }

  return {
    entries,
    clean: entries.length === 0,
    branch,
    unborn,
    ...(upstream !== undefined ? { upstream } : {}),
    ...(ahead !== undefined ? { ahead, behind } : {}),
  };
}

/** Split into at most `n` parts; the last part keeps any remaining separators (paths). */
function splitN(line: string, sep: string, n: number): string[] {
  const parts: string[] = [];
  let rest = line;
  while (parts.length < n - 1) {
    const idx = rest.indexOf(sep);
    if (idx === -1) break;
    parts.push(rest.slice(0, idx));
    rest = rest.slice(idx + 1);
  }
  parts.push(rest);
  return parts;
}
