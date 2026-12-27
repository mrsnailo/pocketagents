/**
 * Git project state (docs/git-integration-design.md §5, §6).
 *
 * - GitStateStore: per-project DB rows for remote metadata (`git_project`) and session
 *   worktrees (`session_worktrees`). Never stores credentials.
 * - readRepoStatus: branch, upstream ahead/behind and dirty counts from local refs only
 *   (no network: ahead/behind reflect the last fetch).
 * - directorySize: bounded, asynchronous storage accounting for project cards.
 */
import { lstat, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Db } from '../db/index.js';
import { parsePorcelainV2 } from '../tools/git/index.js';
import type { GitRunner } from './runner.js';

export interface GitProjectMeta {
  projectId: string;
  remoteUrl: string | null;
  host: string | null;
  accountRef: string | null;
  defaultBranch: string | null;
  clonedAt: number | null;
  localDeletedAt: number | null;
  updatedAt: number;
}

export type WorktreeStatus = 'active' | 'parked' | 'merged' | 'discarded';

export interface WorktreeRecord {
  sessionId: string;
  projectId: string;
  agentId: string;
  branch: string;
  baseBranch: string;
  baseOid: string;
  path: string;
  status: WorktreeStatus;
  createdAt: number;
  lastUsedAt: number;
  finishedAt: number | null;
}

interface MetaRow {
  project_id: string;
  remote_url: string | null;
  host: string | null;
  account_ref: string | null;
  default_branch: string | null;
  cloned_at: number | null;
  local_deleted_at: number | null;
  updated_at: number;
}

interface WorktreeRow {
  session_id: string;
  project_id: string;
  agent_id: string;
  branch: string;
  base_branch: string;
  base_oid: string;
  path: string;
  status: WorktreeStatus;
  created_at: number;
  last_used_at: number;
  finished_at: number | null;
}

const toMeta = (r: MetaRow): GitProjectMeta => ({
  projectId: r.project_id,
  remoteUrl: r.remote_url,
  host: r.host,
  accountRef: r.account_ref,
  defaultBranch: r.default_branch,
  clonedAt: r.cloned_at,
  localDeletedAt: r.local_deleted_at,
  updatedAt: r.updated_at,
});

const toWorktree = (r: WorktreeRow): WorktreeRecord => ({
  sessionId: r.session_id,
  projectId: r.project_id,
  agentId: r.agent_id,
  branch: r.branch,
  baseBranch: r.base_branch,
  baseOid: r.base_oid,
  path: r.path,
  status: r.status,
  createdAt: r.created_at,
  lastUsedAt: r.last_used_at,
  finishedAt: r.finished_at,
});

/** Persistence for git metadata and session worktrees in each project's own database. */
export class GitStateStore {
  constructor(
    private readonly openProjectDb: (projectId: string) => Db,
    private readonly now: () => number = Date.now,
  ) {}

  getMeta(projectId: string): GitProjectMeta | null {
    const rows = this.openProjectDb(projectId).query<MetaRow>('SELECT * FROM git_project WHERE project_id = ?', projectId);
    return rows[0] ? toMeta(rows[0]) : null;
  }

  /** Insert or merge metadata fields (undefined fields keep their stored value). */
  upsertMeta(projectId: string, patch: Partial<Omit<GitProjectMeta, 'projectId' | 'updatedAt'>>): GitProjectMeta {
    const current = this.getMeta(projectId);
    const next = {
      remoteUrl: patch.remoteUrl !== undefined ? patch.remoteUrl : current?.remoteUrl ?? null,
      host: patch.host !== undefined ? patch.host : current?.host ?? null,
      accountRef: patch.accountRef !== undefined ? patch.accountRef : current?.accountRef ?? null,
      defaultBranch: patch.defaultBranch !== undefined ? patch.defaultBranch : current?.defaultBranch ?? null,
      clonedAt: patch.clonedAt !== undefined ? patch.clonedAt : current?.clonedAt ?? null,
      localDeletedAt: patch.localDeletedAt !== undefined ? patch.localDeletedAt : current?.localDeletedAt ?? null,
    };
    const updatedAt = this.now();
    this.openProjectDb(projectId).run(
      `INSERT INTO git_project (project_id, remote_url, host, account_ref, default_branch, cloned_at, local_deleted_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET remote_url = excluded.remote_url, host = excluded.host,
         account_ref = excluded.account_ref, default_branch = excluded.default_branch, cloned_at = excluded.cloned_at,
         local_deleted_at = excluded.local_deleted_at, updated_at = excluded.updated_at`,
      projectId, next.remoteUrl, next.host, next.accountRef, next.defaultBranch, next.clonedAt, next.localDeletedAt, updatedAt,
    );
    return { projectId, ...next, updatedAt };
  }

  getWorktree(projectId: string, sessionId: string): WorktreeRecord | null {
    const rows = this.openProjectDb(projectId).query<WorktreeRow>(
      'SELECT * FROM session_worktrees WHERE session_id = ? AND project_id = ?', sessionId, projectId,
    );
    return rows[0] ? toWorktree(rows[0]) : null;
  }

  listWorktrees(projectId: string, statuses: readonly WorktreeStatus[] = ['active', 'parked']): WorktreeRecord[] {
    if (statuses.length === 0) return [];
    const marks = statuses.map(() => '?').join(', ');
    return this.openProjectDb(projectId)
      .query<WorktreeRow>(
        `SELECT * FROM session_worktrees WHERE project_id = ? AND status IN (${marks}) ORDER BY last_used_at DESC`,
        projectId, ...statuses,
      )
      .map(toWorktree);
  }

  /** Branch names of every record (any status) so new names never collide with history. */
  branchTaken(projectId: string, branch: string): boolean {
    return this.openProjectDb(projectId)
      .query<{ n: number }>("SELECT COUNT(*) AS n FROM session_worktrees WHERE project_id = ? AND branch = ? AND status IN ('active','parked')", projectId, branch)[0].n > 0;
  }

  /** Create or replace the record for a session (a finished session may start over). */
  putWorktree(record: Omit<WorktreeRecord, 'finishedAt'>): WorktreeRecord {
    this.openProjectDb(record.projectId).run(
      `INSERT INTO session_worktrees (session_id, project_id, agent_id, branch, base_branch, base_oid, path, status, created_at, last_used_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT(session_id) DO UPDATE SET project_id = excluded.project_id, agent_id = excluded.agent_id, branch = excluded.branch,
         base_branch = excluded.base_branch, base_oid = excluded.base_oid, path = excluded.path, status = excluded.status,
         created_at = excluded.created_at, last_used_at = excluded.last_used_at, finished_at = NULL`,
      record.sessionId, record.projectId, record.agentId, record.branch, record.baseBranch, record.baseOid, record.path,
      record.status, record.createdAt, record.lastUsedAt,
    );
    return { ...record, finishedAt: null };
  }

  setWorktreeStatus(projectId: string, sessionId: string, status: WorktreeStatus): void {
    const terminal = status === 'merged' || status === 'discarded';
    this.openProjectDb(projectId).run(
      'UPDATE session_worktrees SET status = ?, finished_at = ? WHERE session_id = ? AND project_id = ?',
      status, terminal ? this.now() : null, sessionId, projectId,
    );
  }

  /** Forget a session's record entirely (its chat was deleted; branch and folder already removed). */
  deleteWorktree(projectId: string, sessionId: string): void {
    this.openProjectDb(projectId).run('DELETE FROM session_worktrees WHERE session_id = ? AND project_id = ?', sessionId, projectId);
  }

  touchWorktree(projectId: string, sessionId: string): void {
    this.openProjectDb(projectId).run(
      'UPDATE session_worktrees SET last_used_at = ? WHERE session_id = ? AND project_id = ?', this.now(), sessionId, projectId,
    );
  }
}

export interface RepoStatus {
  branch: string | null;
  detached: boolean;
  unborn: boolean;
  upstream: string | null;
  /** Commits ahead of / behind the upstream as of the last fetch; null without upstream. */
  ahead: number | null;
  behind: number | null;
  dirty: { staged: number; modified: number; untracked: number; conflicted: number; total: number };
  truncated: boolean;
}

/** Status of one checkout from local refs only (never contacts the remote). */
export async function readRepoStatus(runner: GitRunner, dir: string, signal?: AbortSignal): Promise<RepoStatus> {
  const result = await runner.runOk(
    ['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=normal'],
    { root: dir, signal, timeoutMs: 30_000 },
  );
  const parsed = parsePorcelainV2(result.stdout);
  const dirty = { staged: 0, modified: 0, untracked: 0, conflicted: 0, total: parsed.entries.length };
  for (const e of parsed.entries) {
    if (e.conflicted) dirty.conflicted++;
    else if (e.untracked) dirty.untracked++;
    else {
      if (e.staged) dirty.staged++;
      if (e.modified || (e.deleted && e.worktree === 'D')) dirty.modified++;
    }
  }
  return {
    branch: parsed.branch,
    detached: parsed.branch === null,
    unborn: parsed.unborn,
    upstream: parsed.upstream ?? null,
    ahead: parsed.ahead ?? null,
    behind: parsed.behind ?? null,
    dirty,
    truncated: result.truncated,
  };
}

/** Time of the last fetch (FETCH_HEAD mtime), or null when the repo was never fetched. */
export async function lastFetchAt(repoDir: string): Promise<number | null> {
  try {
    return (await stat(join(repoDir, '.git', 'FETCH_HEAD'))).mtimeMs;
  } catch {
    return null;
  }
}

export interface DirectorySize {
  bytes: number;
  /** The walk stopped at the entry cap; `bytes` is a lower bound. */
  partial: boolean;
}

/**
 * Apparent size of a directory tree (symlinks not followed). Asynchronous so a large
 * repository never blocks the event loop; bounded by `maxEntries`.
 */
export async function directorySize(dir: string, maxEntries = 250_000, signal?: AbortSignal): Promise<DirectorySize> {
  let bytes = 0;
  let seen = 0;
  const stack = [dir];
  while (stack.length > 0) {
    if (signal?.aborted) return { bytes, partial: true };
    const current = stack.pop()!;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (++seen > maxEntries) return { bytes, partial: true };
      const path = join(current, entry.name);
      if (entry.isDirectory()) stack.push(path);
      else if (entry.isFile()) {
        try {
          bytes += (await lstat(path)).size;
        } catch {
          /* vanished mid-walk */
        }
      }
    }
  }
  return { bytes, partial: false };
}
