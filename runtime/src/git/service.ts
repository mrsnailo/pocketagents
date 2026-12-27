/**
 * App-facing git project frames (docs/git-integration-design.md §8, G2/G2.5).
 *
 *   projects.clone {url | github{owner,repo}, branch?, accountRef?, name?} → {ok, jobId, projectId}
 *   projects.clone.cancel {jobId | projectId}                            → {ok}
 *   projects.clone.list {}                                               → {jobs}
 *   projects.gitState {projectId}                                        → {ok, state}
 *   projects.deleteLocal {projectId, confirm: true}                      → {ok}
 *   github.repos.list {query}                                            → {ok, repos | reason}
 *   git.session.finish {sessionId, action, projectId?}                   → FinishResult (+ pr for action pr)
 *   projects.pull {projectId}                                            → {ok, result: PullResult}
 *   projects.push.preview {projectId}                                    → {ok, plan: PushPlan}
 *   projects.push {projectId, headOid}                                   → {ok, pushed, remote, branch}
 *   projects.diff {projectId, sessionId?}                                → {ok, label, files, untracked, …}
 *   projects.diff.file {projectId, sessionId?, path, oldPath?, untracked?} → {ok, patch, binary, truncated}
 *
 * Owner-initiated pull/push need no approval (the owner is acting); the app confirms a
 * push with its commit list first (preview → push of exactly the previewed tip).
 *
 * Broadcasts (from the clone job): git.progress, projects.cloned.
 * The bridge delegates these frame types here so its own changes stay minimal.
 */
import { existsSync, realpathSync } from 'node:fs';
import { diffFile, diffSummary, untrackedFilePatch, untrackedFiles, type DiffSpec } from './diff.js';
import { GitRemoteError, type GitRemoteOps } from './remote.js';
import { githubRepoFromRemote } from './github.js';
import { WorktreeError } from './worktrees.js';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { BridgeFrameExtension } from '../bridge/extensions.js';
import type { ProjectEntry, ProjectManager } from '../projects/manager.js';
import { CloneInputError, removeInside, type CloneJobManager } from './clone.js';
import type { GithubClient } from './github.js';
import type { GitRunner } from './runner.js';
import { directorySize, lastFetchAt, readRepoStatus, type GitStateStore, type RepoStatus } from './state.js';
import type { FinishAction, SessionWorkSummary, SessionWorktreeManager } from './worktrees.js';

export const GIT_FRAME_TYPES: ReadonlySet<string> = new Set([
  'projects.clone',
  'projects.clone.cancel',
  'projects.clone.list',
  'projects.gitState',
  'projects.deleteLocal',
  'github.repos.list',
  'git.session.finish',
  'projects.pull',
  'projects.push.preview',
  'projects.push',
  'projects.diff',
  'projects.diff.file',
  'projects.worktrees.clear',
]);

export interface ProjectGitState {
  projectId: string;
  type: ProjectEntry['type'];
  isRepo: boolean;
  /** The local copy was deleted (or is missing); the project record and history remain. */
  localMissing: boolean;
  cloning: boolean;
  remoteUrl: string | null;
  host: string | null;
  accountRef: string | null;
  defaultBranch: string | null;
  status: RepoStatus | null;
  lastFetchAt: number | null;
  sessions: SessionWorkSummary[];
  /** Sessions whose branch holds commits or uncommitted changes not in the default branch. */
  unmergedSessions: number;
  /** Session worktrees with a folder on disk, and how many a project may have at once. */
  liveWorktrees: number;
  maxLiveWorktrees: number;
  storageBytes: number | null;
  storagePartial: boolean;
  error?: string;
}

export interface GitProjectsServiceOptions {
  runner: GitRunner;
  projects: ProjectManager;
  store: GitStateStore;
  clones: CloneJobManager;
  worktrees: SessionWorktreeManager;
  github: GithubClient;
  /** Fetch/pull/push (G3). */
  remote: GitRemoteOps;
  /** Session title (PR title for `git.session.finish` action pr). */
  sessionTitle?: (projectId: string, sessionId: string) => string | undefined;
  /** Currently active project (deleteLocal refuses it). */
  activeProjectId: () => string;
  /** Project a chat session belongs to, when known. */
  sessionProject?: (sessionId: string) => string | undefined;
}

export interface FrameReply {
  type: string;
  payload: Record<string, unknown>;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class GitProjectsService {
  private readonly sessionProjects = new Map<string, string>();

  private sessionBusy: (sessionId: string) => boolean = () => false;

  constructor(private readonly options: GitProjectsServiceOptions) {}

  /** Tell the service which chats have a turn running (their worktrees are never cleared). */
  setSessionBusy(isBusy: (sessionId: string) => boolean): void {
    this.sessionBusy = isBusy;
  }

  /** Bridge routing: this service owns GIT_FRAME_TYPES and replies to the sender. */
  readonly extension: BridgeFrameExtension = {
    handleFrame: async (conn, type, payload) => {
      if (!this.handles(type)) return false;
      const reply = await this.handle(type, payload);
      conn.send(reply.type, reply.payload);
      return true;
    },
  };

  /**
   * Project that owns a chat session (sessions live in their project's database and
   * never move, so the answer is cached). Undefined when no project has it.
   */
  projectOfSession(sessionId: string): string | undefined {
    const cached = this.sessionProjects.get(sessionId);
    if (cached) return cached;
    for (const project of this.options.projects.listProjects()) {
      try {
        const found = this.options.projects.openProjectDb(project.id)
          .query<{ id: string }>('SELECT id FROM sessions WHERE id = ? LIMIT 1', sessionId);
        if (found.length > 0) {
          this.sessionProjects.set(sessionId, project.id);
          return project.id;
        }
      } catch {
        /* unreadable project db: skip */
      }
    }
    return undefined;
  }

  handles(type: string): boolean {
    return GIT_FRAME_TYPES.has(type);
  }

  /** Handle one inbound frame; the reply uses the request's type. */
  async handle(type: string, rawPayload: unknown): Promise<FrameReply> {
    const p = (rawPayload && typeof rawPayload === 'object' ? rawPayload : {}) as Record<string, unknown>;
    const reply = (payload: Record<string, unknown>): FrameReply => ({ type, payload });
    try {
      switch (type) {
        case 'projects.clone': {
          const job = this.options.clones.start({ url: p.url, github: p.github, branch: p.branch, accountRef: p.accountRef, name: p.name });
          return reply({ ok: true, jobId: job.jobId, projectId: job.projectId, name: job.name, job });
        }
        case 'projects.clone.cancel': {
          const id = typeof p.jobId === 'string' ? p.jobId : typeof p.projectId === 'string' ? p.projectId : '';
          return reply({ ok: this.options.clones.cancel(id), ...(id ? { id } : { reason: 'jobId is required' }) });
        }
        case 'projects.clone.list':
          return reply({ ok: true, jobs: this.options.clones.list() });
        case 'projects.gitState': {
          const projectId = typeof p.projectId === 'string' ? p.projectId : this.options.activeProjectId();
          return reply({ ok: true, projectId, state: await this.gitState(projectId) });
        }
        case 'projects.deleteLocal': {
          const projectId = typeof p.projectId === 'string' ? p.projectId : '';
          await this.deleteLocal(projectId, p.confirm === true);
          return reply({ ok: true, projectId });
        }
        case 'github.repos.list':
          return reply({ ...(await this.options.github.listRepos(typeof p.query === 'string' ? p.query : '')) });
        case 'git.session.finish': {
          const sessionId = typeof p.sessionId === 'string' ? p.sessionId : '';
          if (!sessionId) return reply({ ok: false, error: 'sessionId is required' });
          const projectId = typeof p.projectId === 'string' ? p.projectId
            : this.options.sessionProject?.(sessionId) ?? this.projectOfSession(sessionId) ?? this.options.activeProjectId();
          const action = (typeof p.action === 'string' ? p.action : '') as FinishAction;
          const result = action === 'push' || action === 'pr'
            ? await this.publishSession(projectId, sessionId, action)
            : await this.options.worktrees.finish(projectId, sessionId, action);
          return reply({ ...result, projectId });
        }
        case 'projects.pull': {
          const projectId = this.projectIdArg(p);
          return reply({ ok: true, projectId, result: await this.pull(projectId) });
        }
        case 'projects.push.preview': {
          const projectId = this.projectIdArg(p);
          const { main, meta } = this.repoProject(projectId);
          const plan = await this.options.remote.pushPlan(main, { defaultBranch: meta?.defaultBranch ?? null });
          return reply({ ok: true, projectId, plan });
        }
        case 'projects.push': {
          const projectId = this.projectIdArg(p);
          const headOid = typeof p.headOid === 'string' ? p.headOid : '';
          if (!headOid) return reply({ ok: false, projectId, reason: 'headOid is required (preview first)' });
          const { main, meta } = this.repoProject(projectId);
          const plan = await this.options.remote.pushPlan(main, { defaultBranch: meta?.defaultBranch ?? null });
          if (plan.headOid !== headOid) return reply({ ok: false, projectId, code: 'PUSH_CONTEXT_CHANGED', reason: 'PUSH_CONTEXT_CHANGED: the branch moved since the preview; review it again' });
          if (plan.remoteOid === plan.headOid) return reply({ ok: true, projectId, pushed: 0, remote: plan.remote, branch: plan.branch, upToDate: true });
          const pushed = await this.options.remote.push(main, { branch: plan.branch, headOid }, { remote: plan.remote, accountRef: meta?.accountRef ?? undefined });
          return reply({ ok: true, projectId, pushed: plan.commitCount, remote: pushed.remote, branch: pushed.branch, oid: pushed.oid });
        }
        case 'projects.diff': {
          const projectId = this.projectIdArg(p);
          const sessionId = typeof p.sessionId === 'string' && p.sessionId ? p.sessionId : undefined;
          return reply({ ok: true, projectId, ...(sessionId ? { sessionId } : {}), ...(await this.changes(projectId, sessionId)) });
        }
        case 'projects.diff.file': {
          const projectId = this.projectIdArg(p);
          const sessionId = typeof p.sessionId === 'string' && p.sessionId ? p.sessionId : undefined;
          const path = typeof p.path === 'string' ? p.path : '';
          const target = await this.diffTarget(projectId, sessionId);
          const patch = p.untracked === true && target.includeUntracked
            ? await untrackedFilePatch(target.root, path)
            : await diffFile(this.options.runner, target.root, target.spec, path, { oldPath: typeof p.oldPath === 'string' ? p.oldPath : undefined });
          return reply({ ok: true, projectId, ...(sessionId ? { sessionId } : {}), ...patch });
        }
        case 'projects.worktrees.clear': {
          // Without `confirm: true` this is a preview: the plan comes back and nothing changes.
          const projectId = this.projectIdArg(p);
          this.repoProject(projectId);
          const apply = p.confirm === true;
          const report = await this.options.worktrees.clearFinished(projectId, { apply, isBusy: this.sessionBusy });
          return reply({ ok: true, projectId, applied: apply, removed: report.removed, parked: report.parked });
        }
        default:
          return reply({ ok: false, reason: `UNKNOWN_FRAME: ${type}` });
      }
    } catch (e) {
      const code = e instanceof CloneInputError || e instanceof GitRemoteError || e instanceof WorktreeError ? e.code : undefined;
      return reply({ ok: false, reason: errorText(e), ...(code ? { code } : {}) });
    }
  }

  private projectIdArg(p: Record<string, unknown>): string {
    return typeof p.projectId === 'string' && p.projectId ? p.projectId : this.options.activeProjectId();
  }

  /** A git project with a local checkout, or throw. */
  private repoProject(projectId: string): { project: ProjectEntry; main: string; meta: ReturnType<GitStateStore['getMeta']> } {
    const project = this.options.projects.getProject(projectId);
    if (!project) throw new Error(`PROJECT_NOT_FOUND: ${projectId}`);
    if (project.type !== 'git_repo') throw new Error('NOT_A_GIT_PROJECT: this project has no repository');
    const meta = this.options.store.getMeta(projectId);
    if (meta?.localDeletedAt || !existsSync(join(project.workspaceDir, '.git'))) throw new Error('LOCAL_COPY_MISSING: the local copy was deleted');
    return { project, main: project.workspaceDir, meta };
  }

  /** Owner Pull: fetch + fast-forward the project checkout (never merges or rebases). */
  async pull(projectId: string) {
    const { main, meta } = this.repoProject(projectId);
    const base = meta?.defaultBranch;
    return await this.options.remote.pullFastForward(main, { accountRef: meta?.accountRef ?? undefined, ...(base ? { fallbackTarget: `origin/${base}` } : {}) });
  }

  /**
   * Owner finish with push/pr: push the session branch (exact tip, never forced), open a
   * pull request for `pr` (GitHub only), then retire the worktree + local branch. A
   * failed PR keeps the branch so it can be retried.
   */
  async publishSession(projectId: string, sessionId: string, action: 'push' | 'pr'): Promise<Record<string, unknown>> {
    const base = { ok: false, action, sessionId };
    const { main, meta } = this.repoProject(projectId);
    const record = this.options.store.getWorktree(projectId, sessionId);
    if (!record || (record.status !== 'active' && record.status !== 'parked')) {
      return { ...base, error: 'NO_SESSION_WORKTREE: this session has no unfinished branch' };
    }
    const dirty = await this.options.worktrees.sessionDirtyFiles(projectId, sessionId);
    if (dirty.length > 0) return { ...base, branch: record.branch, error: 'SESSION_UNCOMMITTED_CHANGES: commit or discard the changes first', files: dirty.slice(0, 20) };
    const repo = action === 'pr' ? githubRepoFromRemote(meta?.remoteUrl) : null;
    if (action === 'pr' && !repo) {
      return { ...base, branch: record.branch, error: `GITHUB_UNSUPPORTED_HOST: pull requests are only supported for github.com repositories${meta?.host ? ` (this project is on ${meta.host})` : ''}` };
    }
    const accountRef = meta?.accountRef ?? undefined;
    const plan = await this.options.remote.pushPlan(main, { branch: record.branch, defaultBranch: meta?.defaultBranch ?? record.baseBranch, accountRef });
    if (plan.commitCount === 0 && plan.remoteOid !== plan.headOid) {
      return { ...base, branch: record.branch, error: `NOTHING_TO_PUSH: '${record.branch}' has no commits beyond ${plan.baseRef ?? record.baseBranch}` };
    }
    if (plan.remoteOid !== plan.headOid) {
      await this.options.remote.push(main, { branch: plan.branch, headOid: plan.headOid }, { remote: plan.remote, accountRef });
    }
    let pr: { number: number; url: string } | undefined;
    if (repo) {
      const title = (this.options.sessionTitle?.(projectId, sessionId) ?? '').trim() || plan.commits[0]?.subject || record.branch;
      const body = [`Commits from PocketAgents session branch \`${record.branch}\`:`, '', ...plan.commits.map((c) => `- ${c.subject}`)].join('\n');
      const ghRef = accountRef ?? 'git:github.com';
      try {
        const created = await this.options.github.createPullRequest({ repo, head: record.branch, base: record.baseBranch, title: title.slice(0, 256), body, accountRef: ghRef });
        pr = { number: created.number, url: created.url };
      } catch (e) {
        const message = errorText(e);
        // Re-finishing after a previous attempt: reuse the open PR from this branch.
        const existing = /already exists/i.test(message)
          ? (await this.options.github.listPullRequests({ repo, state: 'open', head: record.branch, limit: 1, accountRef: ghRef }).catch(() => []))[0]
          : undefined;
        if (!existing) return { ...base, branch: record.branch, pushed: true, error: message };
        pr = { number: existing.number, url: existing.url };
      }
    }
    await this.options.worktrees.retire(projectId, sessionId, plan.headOid);
    return { ok: true, action, sessionId, branch: record.branch, commits: plan.commitCount, pushed: true, remote: plan.remote, ...(pr ? { pr } : {}) };
  }

  /** What the Changes view diffs: the project checkout, or one session's branch. */
  private async diffTarget(projectId: string, sessionId?: string): Promise<{ root: string; spec: DiffSpec; label: string; includeUntracked: boolean }> {
    const { main, meta } = this.repoProject(projectId);
    const runner = this.options.runner;
    if (sessionId) {
      const record = this.options.store.getWorktree(projectId, sessionId);
      if (!record || (record.status !== 'active' && record.status !== 'parked')) throw new Error('NO_SESSION_WORKTREE: this session has no branch');
      if (record.status === 'active' && existsSync(record.path)) {
        const fork = await runner.run(['merge-base', `refs/heads/${record.baseBranch}`, 'HEAD'], { root: record.path, timeoutMs: 15_000 });
        const against = fork.code === 0 && fork.stdout.trim() ? fork.stdout.trim() : record.baseOid;
        return { root: record.path, spec: { kind: 'worktree', against }, label: `${record.branch} vs ${record.baseBranch}`, includeUntracked: true };
      }
      return { root: main, spec: { kind: 'range', from: `refs/heads/${record.baseBranch}`, to: `refs/heads/${record.branch}` }, label: `${record.branch} vs ${record.baseBranch}`, includeUntracked: false };
    }
    const head = await runner.run(['rev-parse', '--verify', '--quiet', 'HEAD'], { root: main, timeoutMs: 15_000 });
    const branch = await runner.run(['symbolic-ref', '--quiet', '--short', 'HEAD'], { root: main, timeoutMs: 15_000 });
    const name = branch.code === 0 ? branch.stdout.trim() : meta?.defaultBranch ?? 'HEAD';
    return {
      root: main,
      spec: head.code === 0 ? { kind: 'worktree', against: 'HEAD' } : { kind: 'staged' },
      label: `Uncommitted changes on ${name}`,
      includeUntracked: true,
    };
  }

  /** Changed files (with counts) for the Changes view. */
  async changes(projectId: string, sessionId?: string) {
    const target = await this.diffTarget(projectId, sessionId);
    const summary = await diffSummary(this.options.runner, target.root, target.spec);
    const untracked = target.includeUntracked ? await untrackedFiles(this.options.runner, target.root) : { paths: [], truncated: false };
    return {
      label: target.label,
      files: summary.files,
      additions: summary.additions,
      deletions: summary.deletions,
      untracked: untracked.paths,
      truncated: summary.truncated || untracked.truncated,
    };
  }

  /** Branch, ahead/behind (last fetch), dirty counts, unmerged sessions and storage. */
  async gitState(projectId: string): Promise<ProjectGitState> {
    const project = this.options.projects.getProject(projectId);
    if (!project) throw new Error(`PROJECT_NOT_FOUND: ${projectId}`);
    const meta = project.type === 'git_repo' ? this.options.store.getMeta(projectId) : null;
    const isRepo = project.type === 'git_repo' && existsSync(join(project.workspaceDir, '.git'));
    const state: ProjectGitState = {
      projectId,
      type: project.type,
      isRepo,
      localMissing: Boolean(meta?.localDeletedAt) || !existsSync(project.workspaceDir),
      cloning: this.options.clones.isCloning(projectId),
      remoteUrl: meta?.remoteUrl ?? null,
      host: meta?.host ?? null,
      accountRef: meta?.accountRef ?? null,
      defaultBranch: meta?.defaultBranch ?? null,
      status: null,
      lastFetchAt: null,
      sessions: [],
      unmergedSessions: 0,
      liveWorktrees: 0,
      maxLiveWorktrees: this.options.worktrees.maxLiveWorktrees,
      storageBytes: null,
      storagePartial: false,
    };
    if (state.localMissing) return state;
    const managedDir = this.managedProjectDir(project);
    const size = await directorySize(managedDir ?? project.workspaceDir);
    state.storageBytes = size.bytes;
    state.storagePartial = size.partial;
    if (!isRepo) return state;
    try {
      state.status = await readRepoStatus(this.options.runner, project.workspaceDir);
      state.defaultBranch ??= state.status.branch;
      state.lastFetchAt = (await lastFetchAt(project.workspaceDir)) ?? meta?.clonedAt ?? null;
      state.sessions = await this.options.worktrees.sessionsWithWork(projectId);
      state.unmergedSessions = state.sessions.filter((s) => s.ahead > 0 || s.dirty > 0).length;
      state.liveWorktrees = state.sessions.filter((s) => s.live).length;
    } catch (e) {
      state.error = errorText(e).slice(0, 300);
    }
    return state;
  }

  /**
   * Remove a project's local files (main checkout + session worktrees). The project
   * record, chats and notes remain. The UI asks first; `confirm` must be true.
   */
  async deleteLocal(projectId: string, confirm: boolean): Promise<void> {
    if (!confirm) throw new Error('CONFIRMATION_REQUIRED: deleting the local copy cannot be undone');
    const project = this.options.projects.getProject(projectId);
    if (!project) throw new Error(`PROJECT_NOT_FOUND: ${projectId}`);
    if (projectId === this.options.activeProjectId()) throw new Error('PROJECT_ACTIVE: switch to another project first');
    const dir = this.managedProjectDir(project);
    if (!dir) throw new Error('WORKSPACE_NOT_MANAGED: this project uses a folder PocketAgents did not create');
    this.options.clones.cancel(projectId);
    if (!removeInside(dirname(dir), dir)) throw new Error('DELETE_FAILED: could not remove the local copy');
    this.options.worktrees.forgetProject(projectId);
    if (project.type === 'git_repo') this.options.store.upsertMeta(projectId, { localDeletedAt: Date.now() });
  }

  /** `<root>/<projectId>` when the project's workspace lives inside it; null otherwise. */
  private managedProjectDir(project: ProjectEntry): string | null {
    const root = resolve(this.options.projects.workspacesRoot());
    const dir = join(root, project.id);
    const rel = relative(dir, resolve(project.workspaceDir));
    if (rel.startsWith('..') || isAbsolute(rel)) {
      // Stored paths are realpaths; the root may be a symlink (e.g. macOS /var → /private/var).
      try {
        const realRoot = realpathSync(root);
        const realRel = relative(join(realRoot, project.id), resolve(project.workspaceDir));
        if (!realRel.startsWith('..') && !isAbsolute(realRel)) return join(realRoot, project.id);
      } catch {
        /* root missing */
      }
      return null;
    }
    return dir;
  }
}
