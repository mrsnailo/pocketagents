/**
 * Background clone jobs (docs/git-integration-design.md §5, G2).
 *
 * `git clone --filter=blob:none --single-branch --no-tags --progress` into
 * `<workspacesRoot>/<projectId>/repo`, with:
 * - HTTPS-only sources; URLs carrying userinfo are rejected (credentials come only from
 *   the in-memory credential helper selected by `accountRef`, wired by G1).
 * - throttled `git.progress` frames parsed from git's `--progress` stderr;
 * - a size guard (received bytes and on-disk size) that aborts and removes the partial
 *   directory; cancellation does the same;
 * - on success a `git_repo` project with remote metadata (never a token).
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { ProjectEntry, CreateProjectInput } from '../projects/manager.js';
import { describeGitFailure, type GitRunner } from './runner.js';
import { directorySize, type GitStateStore } from './state.js';

export const DEFAULT_CLONE_MAX_BYTES = 1024 * 1024 * 1024;
export const DEFAULT_CLONE_TIMEOUT_MS = 30 * 60_000;
const DISK_CHECK_INTERVAL_MS = 2_000;
const PROGRESS_MIN_INTERVAL_MS = 400;

// ---------------------------------------------------------------------------
// Source validation
// ---------------------------------------------------------------------------

export interface CloneSourceInput {
  url?: unknown;
  github?: unknown;
}

export interface CloneSource {
  /** Normalised remote URL, stored as `remote_url` (never contains credentials). */
  url: string;
  host: string;
  /** Repository name derived from the path (default project name). */
  repoName: string;
}

const GITHUB_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const GITHUB_REPO = /^[A-Za-z0-9._-]{1,100}$/;
const ACCOUNT_REF = /^git:([a-z0-9.-]{1,253})(?::[A-Za-z0-9_.@-]{1,100})?$/;

export class CloneInputError extends Error {
  constructor(readonly code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'CloneInputError';
  }
}

/**
 * Validate and normalise a clone source. Production accepts `https:` only; tests may
 * allow `file:` (local bare repositories) through `allowFileUrls`, which no frame can set.
 */
export function parseCloneSource(input: CloneSourceInput, opts: { allowFileUrls?: boolean } = {}): CloneSource {
  if (input.github !== undefined && input.github !== null) {
    const g = input.github as { owner?: unknown; repo?: unknown };
    const owner = typeof g.owner === 'string' ? g.owner.trim() : '';
    let repo = typeof g.repo === 'string' ? g.repo.trim() : '';
    if (repo.endsWith('.git')) repo = repo.slice(0, -4);
    if (!GITHUB_OWNER.test(owner)) throw new CloneInputError('INVALID_GITHUB_OWNER', 'owner must be a GitHub user or organisation name');
    if (!GITHUB_REPO.test(repo) || repo === '.' || repo === '..') throw new CloneInputError('INVALID_GITHUB_REPO', 'repo must be a GitHub repository name');
    return { url: `https://github.com/${owner}/${repo}.git`, host: 'github.com', repoName: repo };
  }
  const raw = typeof input.url === 'string' ? input.url.trim() : '';
  if (!raw) throw new CloneInputError('INVALID_URL', 'a repository URL or GitHub owner/repo is required');
  if (raw.length > 2048 || /[\s\0-\x1f\x7f]/.test(raw)) throw new CloneInputError('INVALID_URL', 'the URL contains whitespace or control characters');
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new CloneInputError('INVALID_URL', 'not a valid URL (use https://host/owner/repo)');
  }
  if (parsed.username || parsed.password) {
    throw new CloneInputError('URL_HAS_CREDENTIALS', 'remove the user name/token from the URL; sign in under Settings → Accounts instead');
  }
  if (parsed.protocol === 'file:' && opts.allowFileUrls) {
    const name = parsed.pathname.replace(/\/+$/, '').split('/').pop()?.replace(/\.git$/, '') || 'repo';
    return { url: parsed.href, host: 'localhost', repoName: name };
  }
  if (parsed.protocol !== 'https:') throw new CloneInputError('UNSUPPORTED_PROTOCOL', 'only https:// remotes are supported');
  if (!parsed.hostname) throw new CloneInputError('INVALID_URL', 'the URL has no host');
  if (parsed.search || parsed.hash) throw new CloneInputError('INVALID_URL', 'query strings and fragments are not allowed in a remote URL');
  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length === 0) throw new CloneInputError('INVALID_URL', 'the URL has no repository path');
  if (segments.some((s) => s === '.' || s === '..')) throw new CloneInputError('INVALID_URL', 'the URL path is not canonical');
  const repoName = decodeURIComponent(segments[segments.length - 1]).replace(/\.git$/, '') || 'repo';
  return { url: parsed.href, host: parsed.hostname.toLowerCase(), repoName };
}

/**
 * Branch names a caller may pass to `--branch`. Mirrors git's check-ref-format rules
 * closely enough to reject option injection and malformed refs.
 */
export function validateBranchName(branch: string): string {
  const b = branch.trim();
  const ok = b.length > 0 && b.length <= 200
    && !b.startsWith('-') && !b.startsWith('/') && !b.endsWith('/') && !b.endsWith('.') && !b.endsWith('.lock')
    && !b.includes('..') && !b.includes('//') && !b.includes('@{') && b !== '@'
    && !/[\0-\x20\x7f~^:?*[\\]/.test(b)
    && !b.split('/').some((part) => part.startsWith('.'));
  if (!ok) throw new CloneInputError('INVALID_BRANCH', `'${b.slice(0, 80)}' is not a valid branch name`);
  return b;
}

/** `git:<host>[:<id>]`, bound to the clone host so a token is never offered to another host. */
export function validateAccountRef(accountRef: unknown, host: string): string | undefined {
  if (accountRef === undefined || accountRef === null || accountRef === '') return undefined;
  if (typeof accountRef !== 'string') throw new CloneInputError('INVALID_ACCOUNT', 'accountRef must be a string');
  const m = ACCOUNT_REF.exec(accountRef);
  if (!m) throw new CloneInputError('INVALID_ACCOUNT', 'accountRef must look like git:<host>');
  if (m[1] !== host) throw new CloneInputError('ACCOUNT_HOST_MISMATCH', `account ${accountRef} cannot be used for ${host}`);
  return accountRef;
}

// ---------------------------------------------------------------------------
// Progress parsing
// ---------------------------------------------------------------------------

export type ClonePhase =
  | 'queued' | 'connecting' | 'enumerating' | 'counting' | 'compressing'
  | 'receiving' | 'resolving' | 'checkout' | 'finalizing' | 'done';

export interface CloneProgressEvent {
  phase: ClonePhase;
  /** Percent of the current phase (0–100). */
  percent: number;
  /** Weighted estimate across the whole clone (0–100). */
  overallPercent: number;
  /** Total bytes received so far across every fetch the clone made. */
  receivedBytes: number;
}

const PHASES: ReadonlyArray<readonly [RegExp, ClonePhase]> = [
  [/^remote: Enumerating objects/, 'enumerating'],
  [/^remote: Counting objects/, 'counting'],
  [/^remote: Compressing objects/, 'compressing'],
  [/^Receiving objects/, 'receiving'],
  [/^Resolving deltas/, 'resolving'],
  [/^(Updating files|Checking out files|Filtering content)/, 'checkout'],
];

/** [start, end] of each phase on the overall progress bar. */
const OVERALL_RANGE: Partial<Record<ClonePhase, readonly [number, number]>> = {
  enumerating: [0, 2],
  counting: [2, 4],
  compressing: [4, 6],
  receiving: [6, 80],
  resolving: [80, 90],
  checkout: [90, 99],
};

const UNIT: Record<string, number> = { bytes: 1, byte: 1, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3, TiB: 1024 ** 4 };

/** Incremental parser for `git clone --progress` stderr (lines end with `\r` or `\n`). */
export class CloneProgressParser {
  private pending = '';
  private completedBytes = 0;
  private currentBytes = 0;
  private overall = 0;

  push(chunk: string): CloneProgressEvent[] {
    const text = this.pending + chunk;
    const lines = text.split(/[\r\n]/);
    this.pending = lines.pop() ?? '';
    const events: CloneProgressEvent[] = [];
    for (const line of lines) {
      const event = this.parseLine(line.trim());
      if (event) events.push(event);
    }
    return events;
  }

  get receivedBytes(): number {
    return this.completedBytes + this.currentBytes;
  }

  private parseLine(line: string): CloneProgressEvent | null {
    if (!line) return null;
    const match = PHASES.find(([re]) => re.test(line));
    if (!match) return null;
    const phase = match[1];
    const pct = /:\s+(\d{1,3})%/.exec(line);
    let percent = pct ? Math.min(100, Number(pct[1])) : 0;
    if (!pct && /, done\.?$/.test(line)) percent = 100;
    if (phase === 'receiving') {
      const bytes = /,\s+([\d.]+)\s+(bytes?|KiB|MiB|GiB|TiB)\b/.exec(line);
      if (bytes) this.currentBytes = Math.round(Number(bytes[1]) * (UNIT[bytes[2]] ?? 1));
      if (/, done\.?$/.test(line)) {
        // A partial clone fetches again during checkout; keep a running total.
        this.completedBytes += this.currentBytes;
        this.currentBytes = 0;
      }
    }
    const range = OVERALL_RANGE[phase];
    if (range) {
      const estimate = Math.round(range[0] + ((range[1] - range[0]) * percent) / 100);
      // Lazy blob fetches during checkout restart "Receiving objects"; never go backwards.
      this.overall = Math.max(this.overall, estimate);
    }
    return { phase, percent, overallPercent: this.overall, receivedBytes: this.receivedBytes };
  }
}

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

export interface CloneRequest {
  url?: unknown;
  github?: unknown;
  branch?: unknown;
  accountRef?: unknown;
  name?: unknown;
}

export type CloneJobState = 'running' | 'done' | 'failed' | 'cancelled';

export interface CloneJobSnapshot {
  jobId: string;
  projectId: string;
  name: string;
  url: string;
  host: string;
  branch: string | null;
  state: CloneJobState;
  phase: ClonePhase;
  percent: number;
  overallPercent: number;
  receivedBytes: number;
  startedAt: number;
  finishedAt: number | null;
  error: string | null;
  /** Error code (e.g. CLONE_TOO_LARGE, CLONE_AUTH_FAILED) for UI copy. */
  errorCode: string | null;
}

/** Narrow view of ProjectManager the clone service needs (keeps tests light). */
export interface CloneProjectRegistry {
  workspacesRoot(): string;
  listProjects(): ProjectEntry[];
  createProject(input: CreateProjectInput): ProjectEntry;
}

export interface CloneJobManagerOptions {
  runner: GitRunner;
  projects: CloneProjectRegistry;
  store: GitStateStore;
  /** Frame sink: `git.progress` and `projects.cloned`. */
  emit: (type: string, payload: unknown) => void;
  /** Size guard in bytes, read per job so Settings changes apply. */
  maxBytes?: () => number;
  timeoutMs?: number;
  maxConcurrent?: number;
  /** Test-only: accept file:// sources and enable git's file transport for them. */
  allowFileUrlsForTests?: boolean;
  diskCheckIntervalMs?: number;
  onLog?: (event: { level: 'info' | 'warn'; msg: string; [key: string]: unknown }) => void;
}

interface RunningJob {
  snapshot: CloneJobSnapshot;
  controller: AbortController;
  cancelReason: 'cancelled' | 'too_large' | null;
  done: Promise<CloneJobSnapshot>;
}

const MAX_FINISHED_JOBS = 20;

export class CloneJobManager {
  private readonly jobs = new Map<string, RunningJob>();

  constructor(private readonly options: CloneJobManagerOptions) {}

  /** Validate the request and start a background clone. Throws CloneInputError on bad input. */
  start(request: CloneRequest): CloneJobSnapshot {
    const source = parseCloneSource(request, { allowFileUrls: this.options.allowFileUrlsForTests });
    const branch = typeof request.branch === 'string' && request.branch.trim() ? validateBranchName(request.branch) : null;
    const accountRef = validateAccountRef(request.accountRef, source.host);
    const requestedName = typeof request.name === 'string' ? request.name.trim().slice(0, 80) : '';
    const running = [...this.jobs.values()].filter((j) => j.snapshot.state === 'running').length;
    if (running >= (this.options.maxConcurrent ?? 2)) {
      throw new CloneInputError('CLONE_BUSY', 'another clone is already running; wait for it to finish');
    }

    const projectId = randomUUID();
    const jobId = randomUUID();
    const snapshot: CloneJobSnapshot = {
      jobId,
      projectId,
      name: requestedName || source.repoName,
      url: source.url,
      host: source.host,
      branch,
      state: 'running',
      phase: 'queued',
      percent: 0,
      overallPercent: 0,
      receivedBytes: 0,
      startedAt: Date.now(),
      finishedAt: null,
      error: null,
      errorCode: null,
    };
    const job: RunningJob = { snapshot, controller: new AbortController(), cancelReason: null, done: Promise.resolve(snapshot) };
    this.jobs.set(jobId, job);
    this.trimFinished();
    job.done = this.run(job, source, accountRef);
    return { ...snapshot };
  }

  /** Cancel by job id or project id. Returns false when nothing was running. */
  cancel(id: string): boolean {
    for (const job of this.jobs.values()) {
      if ((job.snapshot.jobId === id || job.snapshot.projectId === id) && job.snapshot.state === 'running') {
        job.cancelReason ??= 'cancelled';
        job.controller.abort();
        return true;
      }
    }
    return false;
  }

  list(): CloneJobSnapshot[] {
    return [...this.jobs.values()].map((j) => ({ ...j.snapshot }));
  }

  isCloning(projectId: string): boolean {
    return [...this.jobs.values()].some((j) => j.snapshot.projectId === projectId && j.snapshot.state === 'running');
  }

  /** Resolves when the job finishes (tests and shutdown). */
  async wait(jobId: string): Promise<CloneJobSnapshot> {
    const job = this.jobs.get(jobId);
    if (!job) throw new Error(`CLONE_JOB_NOT_FOUND: ${jobId}`);
    return await job.done;
  }

  private trimFinished(): void {
    const finished = [...this.jobs.values()].filter((j) => j.snapshot.state !== 'running');
    for (const job of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED_JOBS))) this.jobs.delete(job.snapshot.jobId);
  }

  private emitProgress(job: RunningJob): void {
    const s = job.snapshot;
    this.options.emit('git.progress', {
      jobId: s.jobId,
      projectId: s.projectId,
      name: s.name,
      state: s.state,
      phase: s.phase,
      percent: s.percent,
      overallPercent: s.overallPercent,
      receivedBytes: s.receivedBytes,
      ...(s.error ? { error: s.error, errorCode: s.errorCode } : {}),
    });
  }

  private async run(job: RunningJob, source: CloneSource, accountRef: string | undefined): Promise<CloneJobSnapshot> {
    const s = job.snapshot;
    const root = resolve(this.options.projects.workspacesRoot());
    const projectDir = join(root, s.projectId);
    const repoDir = join(projectDir, 'repo');
    const maxBytes = Math.max(1, this.options.maxBytes?.() ?? DEFAULT_CLONE_MAX_BYTES);
    const parser = new CloneProgressParser();
    let lastEmit = 0;
    let diskTimer: NodeJS.Timeout | undefined;
    let diskCheckRunning = false;

    const tooLarge = () => {
      if (job.cancelReason) return;
      job.cancelReason = 'too_large';
      job.controller.abort();
    };

    try {
      mkdirSync(projectDir, { recursive: true });
      s.phase = 'connecting';
      this.emitProgress(job);

      diskTimer = setInterval(() => {
        if (diskCheckRunning || !existsSync(repoDir)) return;
        diskCheckRunning = true;
        directorySize(repoDir, 500_000, job.controller.signal)
          .then((size) => { if (size.bytes > maxBytes) tooLarge(); })
          .catch(() => { /* best effort */ })
          .finally(() => { diskCheckRunning = false; });
      }, this.options.diskCheckIntervalMs ?? DISK_CHECK_INTERVAL_MS);
      diskTimer.unref?.();

      const args = ['clone', '--filter=blob:none', '--single-branch', '--no-tags', '--progress'];
      if (s.branch) args.push('--branch', s.branch);
      args.push('--', source.url, 'repo');
      const config: Record<string, string> = {};
      if (this.options.allowFileUrlsForTests && source.url.startsWith('file:')) {
        // Test-only: production keeps protocol.allow=never + https only.
        config['protocol.file.allow'] = 'always';
        config['uploadpack.allowFilter'] = 'true';
      }

      const result = await this.options.runner.run(args, {
        root: projectDir,
        timeoutMs: this.options.timeoutMs ?? DEFAULT_CLONE_TIMEOUT_MS,
        signal: job.controller.signal,
        accountRef,
        config,
        onStderr: (chunk) => {
          for (const event of parser.push(chunk)) {
            s.phase = event.phase;
            s.percent = event.percent;
            s.overallPercent = event.overallPercent;
            s.receivedBytes = event.receivedBytes;
            if (event.receivedBytes > maxBytes) tooLarge();
            const now = Date.now();
            if (now - lastEmit >= PROGRESS_MIN_INTERVAL_MS || event.percent === 100) {
              lastEmit = now;
              this.emitProgress(job);
            }
          }
        },
      });

      if (job.cancelReason === 'too_large') {
        throw new CloneFailure('CLONE_TOO_LARGE', `the repository exceeds the ${formatBytes(maxBytes)} clone limit`);
      }
      if (job.cancelReason === 'cancelled' || result.aborted) throw new CloneFailure('CLONE_CANCELLED', 'clone cancelled');
      if (result.code !== 0) throw new CloneFailure(classifyCloneError(result.stderr, result.timedOut), describeGitFailure('clone', result));

      s.phase = 'finalizing';
      s.overallPercent = Math.max(s.overallPercent, 99);
      this.emitProgress(job);
      // Final check: a fast clone can finish between periodic disk checks.
      if ((await directorySize(repoDir, 1_000_000)).bytes > maxBytes) {
        throw new CloneFailure('CLONE_TOO_LARGE', `the repository exceeds the ${formatBytes(maxBytes)} clone limit`);
      }
      const head = await this.options.runner.run(['symbolic-ref', '--quiet', '--short', 'HEAD'], { root: repoDir, timeoutMs: 15_000 });
      const defaultBranch = head.code === 0 && head.stdout.trim() ? head.stdout.trim() : s.branch;

      const project = this.options.projects.createProject({
        id: s.projectId,
        name: uniqueName(s.name, this.options.projects.listProjects()),
        type: 'git_repo',
        workspaceDir: realpathSync(repoDir),
      });
      s.name = project.name;
      this.options.store.upsertMeta(project.id, {
        remoteUrl: source.url,
        host: source.host,
        accountRef: accountRef ?? null,
        defaultBranch: defaultBranch ?? null,
        clonedAt: Date.now(),
      });

      s.state = 'done';
      s.phase = 'done';
      s.percent = 100;
      s.overallPercent = 100;
      s.finishedAt = Date.now();
      this.emitProgress(job);
      this.options.emit('projects.cloned', {
        ok: true,
        jobId: s.jobId,
        projectId: project.id,
        project: { id: project.id, name: project.name, type: project.type, workspaceDir: project.workspaceDir, createdAt: project.createdAt },
        defaultBranch: defaultBranch ?? null,
      });
      this.options.onLog?.({ level: 'info', msg: 'git.clone.done', projectId: project.id, host: source.host, bytes: s.receivedBytes });
      return { ...s };
    } catch (e) {
      const failure = e instanceof CloneFailure ? e : new CloneFailure('CLONE_FAILED', e instanceof Error ? e.message : String(e));
      removeInside(root, projectDir);
      s.state = failure.code === 'CLONE_CANCELLED' ? 'cancelled' : 'failed';
      s.error = this.options.runner.scrub(failure.message).slice(0, 500);
      s.errorCode = failure.code;
      s.finishedAt = Date.now();
      this.emitProgress(job);
      this.options.emit('projects.cloned', { ok: false, jobId: s.jobId, projectId: s.projectId, reason: s.error, code: s.errorCode });
      this.options.onLog?.({ level: 'warn', msg: 'git.clone.failed', projectId: s.projectId, code: failure.code });
      return { ...s };
    } finally {
      if (diskTimer) clearInterval(diskTimer);
    }
  }
}

class CloneFailure extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

/** Map git's stderr to a stable code the UI can explain. */
export function classifyCloneError(stderr: string, timedOut: boolean): string {
  if (timedOut) return 'CLONE_TIMEOUT';
  if (/Authentication failed|could not read Username|terminal prompts disabled|HTTP Basic: Access denied|403/i.test(stderr)) return 'CLONE_AUTH_FAILED';
  if (/Repository not found|not found|404/i.test(stderr)) return 'CLONE_NOT_FOUND';
  if (/Remote branch .* not found/i.test(stderr)) return 'CLONE_BRANCH_NOT_FOUND';
  if (/Could not resolve host|Failed to connect|Connection timed out|Network is unreachable/i.test(stderr)) return 'CLONE_NETWORK';
  if (/SSL|certificate/i.test(stderr)) return 'CLONE_TLS';
  if (/No space left/i.test(stderr)) return 'CLONE_NO_SPACE';
  return 'CLONE_FAILED';
}

export function uniqueName(base: string, projects: ReadonlyArray<{ name: string }>): string {
  const taken = new Set(projects.map((p) => p.name));
  const name = base || 'repo';
  if (!taken.has(name)) return name;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${name} (${i})`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${name} (${randomUUID().slice(0, 8)})`;
}

/** rm -rf `target`, but only when it is strictly inside `root`. */
export function removeInside(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return false;
  try {
    rmSync(target, { recursive: true, force: true, maxRetries: 3 });
    return true;
  } catch {
    return false;
  }
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(bytes % 1024 ** 3 === 0 ? 0 : 1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(0)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}
