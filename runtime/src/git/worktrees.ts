/**
 * Session worktrees (docs/git-integration-design.md §6, G2.5).
 *
 * A chat session on a `git_repo` project gets its own worktree + branch the first time
 * it runs a mutating file/git tool:
 *
 *   git worktree add -b pa/<agent>/<session8>-<topic> <root>/<projectId>/sessions/<sessionId> <default>
 *
 * Read-only calls of sessions without a worktree use the main checkout. Parallel
 * sessions therefore never edit the same working tree. The mapping lives in the
 * project DB (`session_worktrees`).
 *
 * Lifecycle:
 * - finish(merge): in the main checkout `merge --ff-only`, else `--no-ff`; a conflict is
 *   aborted (`merge --abort`) and the conflicting files are reported. Success removes the
 *   worktree and branch. finish(discard) removes both. push/pr: G3/G4.
 * - cleanup(): `worktree prune`; worktrees idle for 7 days lose their directory but keep
 *   the branch when it has commits (recreated on resume); ones with nothing to keep are
 *   removed together with their branch. Dirty worktrees are never deleted.
 * - Cap: at most 5 live worktrees per project; empty ones are reclaimed first.
 */
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ProjectEntry } from '../projects/manager.js';
import { removeInside } from './clone.js';
import { describeGitFailure, GitCommandError, type GitRunner } from './runner.js';
import { directorySize, type GitStateStore, type WorktreeRecord } from './state.js';

export const DEFAULT_MAX_LIVE_WORKTREES = 5;
export const DEFAULT_WORKTREE_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_REPORTED_FILES = 20;

export type FinishAction = 'merge' | 'push' | 'pr' | 'discard';

export interface FinishResult {
  ok: boolean;
  action: FinishAction;
  sessionId: string;
  branch?: string;
  /** merge: how the branch landed. */
  mergeKind?: 'fast_forward' | 'merge_commit' | 'nothing_to_merge';
  /** merge: resulting tip of the default branch. */
  head?: string;
  /** Number of session commits merged. */
  commits?: number;
  error?: string;
  /** MERGE_CONFLICT: files that conflicted (merge was aborted; nothing changed). */
  conflicts?: string[];
  /** SESSION_UNCOMMITTED_CHANGES / MAIN_CHECKOUT_DIRTY: offending files. */
  files?: string[];
}

/** Result (or plan) of the owner's "clear finished and idle". */
export interface ClearReport {
  /** Branches with nothing to keep: removed with their worktree. */
  removed: { sessionId: string; branch: string }[];
  /** Idle worktrees with commits: folder freed, branch kept. */
  parked: { sessionId: string; branch: string }[];
}

/** Entries walked at most when sizing one worktree folder. */
const WORKTREE_SIZE_MAX_ENTRIES = 50_000;

export interface SessionWorkSummary {
  sessionId: string;
  agentId: string;
  branch: string;
  baseBranch: string;
  status: 'active' | 'parked';
  /** Directory currently present. */
  live: boolean;
  /** Commits on the session branch not in the default branch. */
  ahead: number;
  /** Uncommitted entries in the worktree (0 when parked). */
  dirty: number;
  lastUsedAt: number;
  /** Files that differ from the default branch, committed or not. */
  filesChanged: number;
  /** Bytes the worktree folder takes on disk (0 when parked). */
  sizeBytes: number;
}

export interface CleanupReport {
  pruned: number;
  parked: string[];
  removed: string[];
  keptDirty: string[];
}

export interface ResolveRootInput {
  projectId: string;
  sessionId?: string;
  agentId?: string;
  /** The calling tool can change files or repository state. */
  mutating: boolean;
}

export interface SessionWorktreeManagerOptions {
  runner: GitRunner;
  projects: { getProject(id: string): ProjectEntry | null; listProjects(): ProjectEntry[]; workspacesRoot(): string };
  store: GitStateStore;
  /** Session title for the branch topic (optional). */
  sessionTitle?: (projectId: string, sessionId: string) => string | undefined;
  maxLive?: number;
  idleMs?: number;
  now?: () => number;
  onLog?: (event: { level: 'info' | 'warn'; msg: string; [key: string]: unknown }) => void;
}

export class WorktreeError extends Error {
  constructor(readonly code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'WorktreeError';
  }
}

/** Lowercase `[a-z0-9-]` slug, at most `max` chars, never empty. */
export function slugify(value: string, max: number, fallback: string): string {
  const slug = value.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max).replace(/-+$/, '');
  return slug || fallback;
}

/** `pa/<agent-slug>/<session-short>-<topic>` (without the uniqueness suffix). */
export function sessionBranchName(agentId: string | undefined, sessionId: string, title?: string): string {
  const agent = slugify((agentId ?? '').replace(/^agent-/, ''), 24, 'agent');
  const short = sessionId.replace(/[^A-Za-z0-9]/g, '').slice(0, 8).toLowerCase() || 'session';
  const topic = slugify(title ?? '', 24, 'work');
  return `pa/${agent}/${short}-${topic}`;
}

export class SessionWorktreeManager {
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly maxLive: number;
  private readonly idleMs: number;
  private readonly now: () => number;

  constructor(private readonly options: SessionWorktreeManagerOptions) {
    this.maxLive = options.maxLive ?? DEFAULT_MAX_LIVE_WORKTREES;
    this.idleMs = options.idleMs ?? DEFAULT_WORKTREE_IDLE_MS;
    this.now = options.now ?? Date.now;
  }

  /** Directory a session's worktree lives in. */
  worktreePath(projectId: string, sessionId: string): string {
    return join(resolve(this.options.projects.workspacesRoot()), projectId, 'sessions', sessionId);
  }

  /**
   * Root a tool call of this session should run in. Creates the session worktree on the
   * first mutating call and recreates a parked one (resume). Falls back to the main
   * checkout for non-git projects, calls without a session, read-only calls of sessions
   * without a worktree, and repositories with no commits yet (nothing to branch from).
   */
  async resolveRoot(input: ResolveRootInput): Promise<string> {
    const project = this.options.projects.getProject(input.projectId);
    if (!project) throw new Error(`PROJECT_NOT_FOUND: ${input.projectId}`);
    if (project.type !== 'git_repo' || !input.sessionId || !SESSION_ID.test(input.sessionId)) return project.workspaceDir;
    const sessionId = input.sessionId;
    if (this.options.store.getMeta(project.id)?.localDeletedAt) return project.workspaceDir;

    const existing = this.options.store.getWorktree(project.id, sessionId);
    if (existing?.status === 'active' && existsSync(existing.path)) {
      this.options.store.touchWorktree(project.id, sessionId);
      return existing.path;
    }
    const needsWork = existing?.status === 'active' || existing?.status === 'parked' || input.mutating;
    if (!needsWork) return project.workspaceDir;

    return await this.withLock(project.id, async () => {
      // Re-read under the lock: a concurrent call of the same session may have won.
      const current = this.options.store.getWorktree(project.id, sessionId);
      if (current?.status === 'active' && existsSync(current.path)) {
        this.options.store.touchWorktree(project.id, sessionId);
        return current.path;
      }
      if (current && (current.status === 'active' || current.status === 'parked')) {
        const reattached = await this.reattach(project, current);
        if (reattached) return reattached;
        if (!input.mutating) return project.workspaceDir;
      }
      return (await this.create(project, sessionId, input.agentId)) ?? project.workspaceDir;
    });
  }

  /** End a session's branch: merge into the default branch, discard, or (later) push/PR. */
  async finish(projectId: string, sessionId: string, action: FinishAction): Promise<FinishResult> {
    // push/pr need the remote and GitHub: GitProjectsService.finishSession publishes the
    // branch and then calls retire().
    if (action === 'push' || action === 'pr') return { ok: false, action, sessionId, error: 'USE_PROJECT_SERVICE: push/pr are handled by GitProjectsService.finishSession' };
    if (action !== 'merge' && action !== 'discard') return { ok: false, action, sessionId, error: 'INVALID_ACTION: use merge, push, pr or discard' };
    const project = this.options.projects.getProject(projectId);
    if (!project) return { ok: false, action, sessionId, error: `PROJECT_NOT_FOUND: ${projectId}` };
    return await this.withLock(projectId, async () => {
      const record = this.options.store.getWorktree(projectId, sessionId);
      if (!record || (record.status !== 'active' && record.status !== 'parked')) {
        return { ok: false, action, sessionId, error: 'NO_SESSION_WORKTREE: this session has no unfinished branch' };
      }
      if (action === 'discard') {
        await this.removeWorktreeAndBranch(project, record);
        this.options.store.setWorktreeStatus(projectId, sessionId, 'discarded');
        return { ok: true, action, sessionId, branch: record.branch };
      }
      return await this.merge(project, record);
    });
  }

  /**
   * Retire a session whose branch now lives on the remote (§6: "merged or pushed →
   * remove worktree + delete local branch"). Refuses uncommitted changes. When
   * `expectedTip` is given, the branch must still point at it (nothing new since push).
   */
  async retire(projectId: string, sessionId: string, expectedTip?: string): Promise<void> {
    const project = this.options.projects.getProject(projectId);
    if (!project) throw new Error(`PROJECT_NOT_FOUND: ${projectId}`);
    await this.withLock(projectId, async () => {
      const record = this.options.store.getWorktree(projectId, sessionId);
      if (!record || (record.status !== 'active' && record.status !== 'parked')) return;
      if (existsSync(record.path) && (await this.dirtyFiles(record.path)).length > 0) {
        throw new WorktreeError('SESSION_UNCOMMITTED_CHANGES', 'commit or discard the changes first');
      }
      if (expectedTip) {
        const tip = await this.git(['rev-parse', '--verify', '--quiet', `refs/heads/${record.branch}^{commit}`], project.workspaceDir);
        if (tip.code === 0 && tip.stdout.trim() !== expectedTip) throw new WorktreeError('BRANCH_MOVED', 'the branch has commits that were not pushed');
      }
      await this.removeWorktreeAndBranch(project, record);
      // The schema has no 'pushed' status; 'merged' = landed elsewhere, nothing left locally.
      this.options.store.setWorktreeStatus(projectId, sessionId, 'merged');
      this.options.onLog?.({ level: 'info', msg: 'git.worktree.retired', projectId, sessionId });
    });
  }

  /** Changed paths of a session's live worktree (empty when parked or missing). */
  async sessionDirtyFiles(projectId: string, sessionId: string): Promise<string[]> {
    const record = this.options.store.getWorktree(projectId, sessionId);
    return record && existsSync(record.path) ? await this.dirtyFiles(record.path) : [];
  }

  /** One session's kept branch and how much unmerged work it holds; null when it has none. */
  async sessionWork(projectId: string, sessionId: string): Promise<SessionWorkSummary | null> {
    const project = this.options.projects.getProject(projectId);
    if (!project || project.type !== 'git_repo' || !existsSync(project.workspaceDir)) return null;
    const record = this.options.store.getWorktree(projectId, sessionId);
    if (!record || (record.status !== 'active' && record.status !== 'parked')) return null;
    return await this.summarize(project, record);
  }

  /**
   * Remove a deleted chat's worktree and branch (whatever they hold) and forget the record.
   * No-op for a session without one.
   */
  async dropSession(projectId: string, sessionId: string): Promise<void> {
    const project = this.options.projects.getProject(projectId);
    if (!project) return;
    await this.withLock(projectId, async () => {
      const record = this.options.store.getWorktree(projectId, sessionId);
      if (!record) return;
      if ((record.status === 'active' || record.status === 'parked') && project.type === 'git_repo' && existsSync(project.workspaceDir)) {
        await this.removeWorktreeAndBranch(project, record);
      }
      this.options.store.deleteWorktree(projectId, sessionId);
      this.options.onLog?.({ level: 'info', msg: 'git.worktree.dropped', projectId, sessionId });
    });
  }

  /** Sessions with a kept branch, with how much unmerged work each holds. */
  async sessionsWithWork(projectId: string): Promise<SessionWorkSummary[]> {
    const project = this.options.projects.getProject(projectId);
    if (!project || project.type !== 'git_repo' || !existsSync(project.workspaceDir)) return [];
    const out: SessionWorkSummary[] = [];
    for (const record of this.options.store.listWorktrees(projectId)) out.push(await this.summarize(project, record));
    return out;
  }

  private async summarize(project: ProjectEntry, record: WorktreeRecord): Promise<SessionWorkSummary> {
    const live = existsSync(record.path);
    const branchExists = await this.refExists(project.workspaceDir, `refs/heads/${record.branch}`);
    const ahead = branchExists ? await this.countAhead(project.workspaceDir, record.baseBranch, record.branch) : 0;
    const dirtyPaths = live ? await this.dirtyFiles(record.path) : [];
    const dirty = dirtyPaths.length;
    const changed = new Set(dirtyPaths);
    if (branchExists && ahead > 0) {
      const diff = await this.git(['diff', '--name-only', '-z', `refs/heads/${record.baseBranch}...refs/heads/${record.branch}`], project.workspaceDir);
      if (diff.code === 0) for (const path of diff.stdout.split('\0')) if (path) changed.add(path);
    }
    const sizeBytes = live ? (await directorySize(record.path, WORKTREE_SIZE_MAX_ENTRIES)).bytes : 0;
    return {
      sessionId: record.sessionId,
      agentId: record.agentId,
      branch: record.branch,
      baseBranch: record.baseBranch,
      status: record.status as 'active' | 'parked',
      live,
      ahead,
      dirty,
      lastUsedAt: record.lastUsedAt,
      filesChanged: changed.size,
      sizeBytes,
    };
  }

  /** How many session worktrees may be live in one project at a time. */
  get maxLiveWorktrees(): number {
    return this.maxLive;
  }

  /**
   * The owner's "clear finished and idle": branches with nothing to keep (no
   * commits, no uncommitted files) are removed with their worktree, and worktrees
   * idle for longer than the idle period are parked (their commits stay on the
   * branch). Uncommitted work and busy chats are never touched. With `apply`
   * false nothing changes and the plan is returned.
   */
  async clearFinished(projectId: string, input: { apply: boolean; isBusy?: (sessionId: string) => boolean }): Promise<ClearReport> {
    const report: ClearReport = { removed: [], parked: [] };
    const project = this.options.projects.getProject(projectId);
    if (!project || project.type !== 'git_repo' || !existsSync(join(project.workspaceDir, '.git'))) return report;
    await this.withLock(projectId, async () => {
      const main = project.workspaceDir;
      const now = this.now();
      for (const record of this.options.store.listWorktrees(projectId)) {
        if (record.status !== 'active' && record.status !== 'parked') continue;
        if (input.isBusy?.(record.sessionId)) continue;
        const live = existsSync(record.path);
        if (live && (await this.dirtyFiles(record.path)).length > 0) continue;
        const branchExists = await this.refExists(main, `refs/heads/${record.branch}`);
        const ahead = branchExists ? await this.countAhead(main, record.baseBranch, record.branch) : 0;
        const entry = { sessionId: record.sessionId, branch: record.branch };
        if (ahead === 0) {
          if (input.apply) {
            await this.removeWorktreeAndBranch(project, record);
            this.options.store.setWorktreeStatus(projectId, record.sessionId, 'discarded');
          }
          report.removed.push(entry);
        } else if (live && now - record.lastUsedAt >= this.idleMs) {
          if (input.apply) {
            await this.removeWorktreeDir(project, record);
            this.options.store.setWorktreeStatus(projectId, record.sessionId, 'parked');
          }
          report.parked.push(entry);
        }
      }
      if (input.apply && (report.removed.length > 0 || report.parked.length > 0)) {
        this.options.onLog?.({ level: 'info', msg: 'git.worktrees.cleared', projectId, removed: report.removed.length, parked: report.parked.length });
      }
    });
    return report;
  }

  /**
   * Startup/periodic maintenance for one project or all git projects: prune stale
   * worktree metadata, park idle worktrees with commits, remove empty ones.
   */
  async cleanup(projectId?: string): Promise<CleanupReport> {
    const report: CleanupReport = { pruned: 0, parked: [], removed: [], keptDirty: [] };
    const projects = projectId
      ? [this.options.projects.getProject(projectId)].filter((p): p is ProjectEntry => p !== null)
      : this.options.projects.listProjects();
    for (const project of projects) {
      if (project.type !== 'git_repo' || !existsSync(join(project.workspaceDir, '.git'))) continue;
      try {
        await this.withLock(project.id, () => this.cleanupProject(project, report));
      } catch (e) {
        this.options.onLog?.({ level: 'warn', msg: 'git.worktrees.cleanup_failed', projectId: project.id, error: e instanceof Error ? e.message.slice(0, 200) : String(e) });
      }
    }
    return report;
  }

  /** Forget every worktree of a project whose local copy was deleted. */
  forgetProject(projectId: string): void {
    for (const record of this.options.store.listWorktrees(projectId)) {
      this.options.store.setWorktreeStatus(projectId, record.sessionId, 'discarded');
    }
  }

  // -------------------------------------------------------------------------

  private async cleanupProject(project: ProjectEntry, report: CleanupReport): Promise<void> {
    const main = project.workspaceDir;
    await this.git(['worktree', 'prune'], main);
    report.pruned++;
    const now = this.now();
    for (const record of this.options.store.listWorktrees(project.id)) {
      const live = existsSync(record.path);
      const branchExists = await this.refExists(main, `refs/heads/${record.branch}`);
      if (!branchExists && !live) {
        this.options.store.setWorktreeStatus(project.id, record.sessionId, 'discarded');
        report.removed.push(record.sessionId);
        continue;
      }
      if (record.status === 'active' && !live) {
        this.options.store.setWorktreeStatus(project.id, record.sessionId, 'parked');
        report.parked.push(record.sessionId);
        continue;
      }
      if (record.status !== 'active' || now - record.lastUsedAt < this.idleMs) continue;
      if ((await this.dirtyFiles(record.path)).length > 0) {
        // Uncommitted work is never deleted automatically.
        report.keptDirty.push(record.sessionId);
        continue;
      }
      const ahead = branchExists ? await this.countAhead(main, record.baseBranch, record.branch) : 0;
      if (ahead === 0) {
        await this.removeWorktreeAndBranch(project, record);
        this.options.store.setWorktreeStatus(project.id, record.sessionId, 'discarded');
        report.removed.push(record.sessionId);
      } else {
        await this.removeWorktreeDir(project, record);
        this.options.store.setWorktreeStatus(project.id, record.sessionId, 'parked');
        report.parked.push(record.sessionId);
      }
    }
  }

  private async create(project: ProjectEntry, sessionId: string, agentId: string | undefined): Promise<string | null> {
    const main = project.workspaceDir;
    const base = await this.defaultBranch(project);
    if (!base || !(await this.refExists(main, `refs/heads/${base}`))) {
      // An empty repository has nothing to branch from; the session edits the main checkout.
      this.options.onLog?.({ level: 'info', msg: 'git.worktree.skipped_unborn', projectId: project.id });
      return null;
    }
    await this.enforceCap(project);

    const path = this.worktreePath(project.id, sessionId);
    if (existsSync(path)) {
      // Leftover from an interrupted creation: unregister and remove it.
      await this.git(['worktree', 'remove', '--force', path], main);
      removeInside(join(resolve(this.options.projects.workspacesRoot()), project.id, 'sessions'), path);
      await this.git(['worktree', 'prune'], main);
    }
    mkdirSync(join(resolve(this.options.projects.workspacesRoot()), project.id, 'sessions'), { recursive: true });

    const title = this.options.sessionTitle?.(project.id, sessionId);
    const branch = await this.uniqueBranch(project, sessionBranchName(agentId, sessionId, title));
    await this.gitOk(['worktree', 'add', '--quiet', '-b', branch, path, base], main);
    const baseOid = (await this.gitOk(['rev-parse', '--verify', `${base}^{commit}`], main)).stdout.trim();
    const realPath = realpathSync(path);
    const now = this.now();
    this.options.store.putWorktree({
      sessionId,
      projectId: project.id,
      agentId: agentId ?? 'unknown',
      branch,
      baseBranch: base,
      baseOid,
      path: realPath,
      status: 'active',
      createdAt: now,
      lastUsedAt: now,
    });
    this.options.onLog?.({ level: 'info', msg: 'git.worktree.created', projectId: project.id, sessionId, branch });
    return realPath;
  }

  /** Recreate the directory of a parked (or pruned) session from its kept branch. */
  private async reattach(project: ProjectEntry, record: WorktreeRecord): Promise<string | null> {
    const main = project.workspaceDir;
    await this.git(['worktree', 'prune'], main);
    if (!(await this.refExists(main, `refs/heads/${record.branch}`))) {
      this.options.store.setWorktreeStatus(project.id, record.sessionId, 'discarded');
      return null;
    }
    await this.enforceCap(project, record.sessionId);
    const path = this.worktreePath(project.id, record.sessionId);
    if (existsSync(path)) removeInside(join(resolve(this.options.projects.workspacesRoot()), project.id, 'sessions'), path);
    mkdirSync(join(resolve(this.options.projects.workspacesRoot()), project.id, 'sessions'), { recursive: true });
    await this.gitOk(['worktree', 'add', '--quiet', path, record.branch], main);
    const realPath = realpathSync(path);
    this.options.store.putWorktree({ ...record, path: realPath, status: 'active', lastUsedAt: this.now() });
    this.options.onLog?.({ level: 'info', msg: 'git.worktree.reattached', projectId: project.id, sessionId: record.sessionId });
    return realPath;
  }

  /** Keep live worktrees under the cap, reclaiming empty ones (clean, no commits) first. */
  private async enforceCap(project: ProjectEntry, exceptSessionId?: string): Promise<void> {
    const live = () => this.options.store.listWorktrees(project.id, ['active']).filter((r) => r.sessionId !== exceptSessionId && existsSync(r.path));
    if (live().length < this.maxLive) return;
    // Least recently used first.
    for (const record of [...live()].reverse()) {
      if (live().length < this.maxLive) return;
      if ((await this.dirtyFiles(record.path)).length > 0) continue;
      if ((await this.countAhead(project.workspaceDir, record.baseBranch, record.branch)) > 0) continue;
      await this.removeWorktreeAndBranch(project, record);
      this.options.store.setWorktreeStatus(project.id, record.sessionId, 'discarded');
    }
    if (live().length >= this.maxLive) {
      throw new WorktreeError(
        'WORKTREE_CAP_REACHED',
        `${this.maxLive} sessions already have unfinished work on this project; merge or discard one (project card → sessions) before starting another`,
      );
    }
  }

  private async merge(project: ProjectEntry, record: WorktreeRecord): Promise<FinishResult> {
    const main = project.workspaceDir;
    const base = { ok: false as boolean, action: 'merge' as const, sessionId: record.sessionId, branch: record.branch };
    if (!(await this.refExists(main, `refs/heads/${record.branch}`))) {
      this.options.store.setWorktreeStatus(project.id, record.sessionId, 'discarded');
      return { ...base, error: 'BRANCH_MISSING: the session branch no longer exists' };
    }
    if (existsSync(record.path)) {
      const dirty = await this.dirtyFiles(record.path);
      if (dirty.length > 0) {
        return { ...base, error: 'SESSION_UNCOMMITTED_CHANGES: commit (git_add + git_commit) or discard the changes first', files: dirty.slice(0, MAX_REPORTED_FILES) };
      }
    }
    const head = await this.git(['symbolic-ref', '--quiet', '--short', 'HEAD'], main);
    if (head.stdout.trim() !== record.baseBranch) {
      return { ...base, error: `MAIN_CHECKOUT_NOT_ON_DEFAULT_BRANCH: the project checkout is on '${head.stdout.trim() || 'a detached HEAD'}', expected '${record.baseBranch}'` };
    }
    const mainDirty = await this.dirtyFiles(main, false);
    if (mainDirty.length > 0) {
      return { ...base, error: 'MAIN_CHECKOUT_DIRTY: the project checkout has uncommitted changes', files: mainDirty.slice(0, MAX_REPORTED_FILES) };
    }

    const commits = await this.countAhead(main, record.baseBranch, record.branch);
    if (commits === 0) {
      await this.removeWorktreeAndBranch(project, record);
      this.options.store.setWorktreeStatus(project.id, record.sessionId, 'discarded');
      return { ...base, ok: true, mergeKind: 'nothing_to_merge', commits: 0, head: await this.headOid(main) };
    }

    let mergeKind: 'fast_forward' | 'merge_commit' = 'fast_forward';
    const ff = await this.git(['merge', '--ff-only', '--quiet', record.branch], main);
    if (ff.code !== 0) {
      mergeKind = 'merge_commit';
      const message = `Merge session branch '${record.branch}'`;
      const merge = await this.git(['merge', '--no-ff', '--no-edit', '--quiet', '-m', message, record.branch], main);
      if (merge.code !== 0) {
        const conflicts = (await this.git(['diff', '--name-only', '--diff-filter=U', '-z'], main)).stdout.split('\0').filter(Boolean);
        await this.git(['merge', '--abort'], main);
        if (conflicts.length > 0) {
          return { ...base, error: 'MERGE_CONFLICT: the merge was aborted; nothing changed', conflicts: conflicts.slice(0, MAX_REPORTED_FILES) };
        }
        return { ...base, error: describeGitFailure('merge', merge) };
      }
    }
    const tip = await this.headOid(main);
    await this.removeWorktreeAndBranch(project, record);
    this.options.store.setWorktreeStatus(project.id, record.sessionId, 'merged');
    this.options.onLog?.({ level: 'info', msg: 'git.worktree.merged', projectId: project.id, sessionId: record.sessionId, mergeKind });
    return { ...base, ok: true, mergeKind, commits, head: tip };
  }

  private async removeWorktreeDir(project: ProjectEntry, record: WorktreeRecord): Promise<void> {
    const main = project.workspaceDir;
    if (existsSync(record.path)) {
      const removed = await this.git(['worktree', 'remove', '--force', record.path], main);
      if (removed.code !== 0) removeInside(join(resolve(this.options.projects.workspacesRoot()), project.id, 'sessions'), record.path);
    }
    await this.git(['worktree', 'prune'], main);
  }

  private async removeWorktreeAndBranch(project: ProjectEntry, record: WorktreeRecord): Promise<void> {
    await this.removeWorktreeDir(project, record);
    if (await this.refExists(project.workspaceDir, `refs/heads/${record.branch}`)) {
      await this.gitOk(['branch', '-D', '--', record.branch], project.workspaceDir);
    }
  }

  private async defaultBranch(project: ProjectEntry): Promise<string | null> {
    const meta = this.options.store.getMeta(project.id);
    if (meta?.defaultBranch) return meta.defaultBranch;
    const head = await this.git(['symbolic-ref', '--quiet', '--short', 'HEAD'], project.workspaceDir);
    return head.code === 0 && head.stdout.trim() ? head.stdout.trim() : null;
  }

  private async uniqueBranch(project: ProjectEntry, base: string): Promise<string> {
    for (let i = 1; i < 100; i++) {
      const name = i === 1 ? base : `${base}-${i}`;
      if (!(await this.refExists(project.workspaceDir, `refs/heads/${name}`)) && !this.options.store.branchTaken(project.id, name)) return name;
    }
    throw new WorktreeError('BRANCH_NAME_EXHAUSTED', `no free branch name for ${base}`);
  }

  private async refExists(dir: string, ref: string): Promise<boolean> {
    return (await this.git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], dir)).code === 0;
  }

  private async countAhead(dir: string, base: string, branch: string): Promise<number> {
    const result = await this.git(['rev-list', '--count', `refs/heads/${base}..refs/heads/${branch}`], dir);
    return result.code === 0 ? Number(result.stdout.trim()) || 0 : 0;
  }

  private async headOid(dir: string): Promise<string | undefined> {
    const result = await this.git(['rev-parse', 'HEAD'], dir);
    return result.code === 0 ? result.stdout.trim() : undefined;
  }

  /** Changed paths in a checkout (untracked included unless `untracked` is false). */
  private async dirtyFiles(dir: string, untracked = true): Promise<string[]> {
    if (!existsSync(dir)) return [];
    const result = await this.git(['status', '--porcelain=v1', '-z', `--untracked-files=${untracked ? 'normal' : 'no'}`], dir);
    if (result.code !== 0) return [];
    return result.stdout.split('\0').filter((entry) => entry.length > 3).map((entry) => entry.slice(3));
  }

  private git(args: string[], root: string) {
    return this.options.runner.run(args, { root, timeoutMs: 60_000 });
  }

  private async gitOk(args: string[], root: string) {
    const result = await this.git(args, root);
    if (result.code !== 0) throw new GitCommandError(describeGitFailure(args[0], result), result);
    return result;
  }

  /** Serialise operations that touch one project's repository metadata. */
  private async withLock<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(projectId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(fn);
    const tail = run.catch(() => undefined);
    this.locks.set(projectId, tail);
    try {
      return await run;
    } finally {
      if (this.locks.get(projectId) === tail) this.locks.delete(projectId);
    }
  }
}
