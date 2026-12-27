import { randomUUID } from 'crypto';
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { ProjectFileError } from './files.js';
import { Db } from '../db/index.ts';
import { findMigrationsDir } from '../db/migrations-dir.ts';

export type ProjectType = 'git_repo' | 'single_file' | 'notes_only';

export interface ProjectEntry {
  id: string;
  name: string;
  type: ProjectType;
  workspaceDir: string;
  contextPath?: string;
  createdAt: number;
}

export interface CreateProjectInput {
  /** Pre-allocated id (clone jobs pick the id before the workspace exists). */
  id?: string;
  name: string;
  type: ProjectType;
  /** Local directory path bound to the project (git_repo / single_file). Optional; a
   *  per-project sandbox directory is derived when omitted. */
  workspaceDir?: string;
  /** Path to the single context document bound to a `single_file` project. */
  contextPath?: string;
  /** git_repo only: make an empty first commit after `git init` (New empty repo). */
  initialCommit?: boolean;
}

interface ProjectRow {
  id: string;
  name: string;
  type: string;
  workspace_dir: string;
  context_path?: string;
  created_at: number;
}

/**
 * ProjectManager owns the global `projects` registry and the per-project SQLite
 * databases that hold isolated sessions, messages, notes, and tasks.
 *
 * All workspace resolution is per-run and per-project: no process-wide
 * `process.chdir()` is ever invoked. The active project's `workspaceDir` is
 * resolved dynamically for each tool execution.
 */
export interface ProjectManagerOptions {
  /** Root of per-project workspaces (`<root>/<projectId>/repo`). Defaults to
   *  WORKSPACE_ROOT, else `<DATA_DIR>/workspaces`. */
  workspacesRoot?: string;
  /** Initialise a git repository in a directory (wired to the git runner). */
  initRepository?: (dir: string) => Promise<unknown>;
  /** Create an empty first commit in a freshly initialised repository. */
  createInitialCommit?: (dir: string) => Promise<unknown>;
  /** Stage everything in the repository and commit it; returns the new HEAD. */
  commitAll?: (dir: string, message: string) => Promise<string>;
  /** App data directory (project databases live in `<dataDir>/projects`). Defaults to DATA_DIR. */
  dataDir?: string;
}

/** A project whose workspace was moved off the app data directory. */
export interface WorkspaceMigration {
  projectId: string;
  from: string;
  to: string;
}

export class ProjectManager {
  private db: Db;
  /** Lazily opened per-project databases, keyed by project id. */
  private projectDbs = new Map<string, Db>();

  constructor(
    globalDb: Db,
    private readonly options: ProjectManagerOptions = {},
  ) {
    this.db = globalDb;
  }

  /** Root under which generated project workspaces live. */
  workspacesRoot(): string {
    if (this.options.workspacesRoot) return resolve(this.options.workspacesRoot);
    if (process.env.WORKSPACE_ROOT) return resolve(process.env.WORKSPACE_ROOT);
    return resolve(join(this.dataDir(), 'workspaces'));
  }

  /** Generated workspace for a project: `<root>/<id>/repo` (or `/notes` for notes_only). */
  workspaceDirFor(projectId: string, type: ProjectType): string {
    return join(this.workspacesRoot(), projectId, type === 'notes_only' ? 'notes' : 'repo');
  }

  /** List every registered project, newest first. */
  listProjects(): ProjectEntry[] {
    const rows = this.db.query<ProjectRow>(
      'SELECT id, name, type, workspace_dir, context_path, created_at FROM projects ORDER BY created_at DESC',
    );
    return rows.map(toProjectEntry);
  }

  /** Return the project for `projectId`, or null when it does not exist. */
  getProject(projectId: string): ProjectEntry | null {
    const rows = this.db.query<ProjectRow>(
      'SELECT id, name, type, workspace_dir, context_path, created_at FROM projects WHERE id = ?',
      projectId,
    );
    return rows.length > 0 ? toProjectEntry(rows[0]) : null;
  }

  /** Binds the context document of a `single_file` project (a path inside its workspace). */
  setContextPath(projectId: string, contextPath: string): void {
    this.db.run('UPDATE projects SET context_path = ? WHERE id = ?', contextPath, projectId);
  }

  /**
   * Finishes a file import (`pa project import`). `git_repo`: every file in the workspace
   * becomes one commit on the default branch, so agents see it through the git tools.
   * `single_file`: binds [contextPath] as the project's document.
   */
  async finishImport(projectId: string, opts: { message?: string; contextPath?: string }): Promise<{ commit?: string }> {
    const project = this.getProject(projectId);
    if (!project) throw new Error('PROJECT_NOT_FOUND');
    if (project.type === 'single_file') {
      if (!opts.contextPath) throw new Error('CONTEXT_PATH_REQUIRED');
      this.setContextPath(projectId, opts.contextPath);
      return {};
    }
    if (project.type === 'git_repo') {
      if (!this.options.commitAll) throw new Error('GIT_NOT_CONFIGURED');
      const message = (opts.message ?? '').trim().slice(0, 200) || 'Import files';
      return { commit: await this.options.commitAll(project.workspaceDir, message) };
    }
    return {};
  }

  /**
   * Removes a project whose import never finished (cancelled or failed part-way): its record,
   * its database and its workspace. Refused once the import was finished (a commit, or a bound
   * document) or the project has a message, so it can never delete work.
   */
  removeUnfinishedImport(projectId: string): void {
    const project = this.getProject(projectId);
    if (!project) throw new ProjectFileError('PROJECT_NOT_FOUND', 'no such project');
    if (project.type !== 'git_repo' && project.type !== 'single_file') {
      throw new ProjectFileError('PROJECT_TYPE_RESTRICTED', `${project.type} projects are not imported`);
    }
    const home = join(realOrResolved(this.workspacesRoot()), project.id);
    const rel = relative(home, realOrResolved(project.workspaceDir));
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
      throw new ProjectFileError('PROJECT_OUTSIDE_WORKSPACES', 'this project\'s folder is not in the projects area');
    }
    const finished = project.type === 'single_file' ? Boolean(project.contextPath) : hasBranchRef(join(project.workspaceDir, '.git'));
    if (finished) throw new ProjectFileError('IMPORT_FINISHED', 'this import was finished; the project is kept');
    const messages = this.openProjectDb(project.id).query<{ n: number }>('SELECT COUNT(*) AS n FROM messages')[0]?.n ?? 0;
    if (messages > 0) throw new ProjectFileError('PROJECT_HAS_CHATS', 'this project has chats; it is kept');
    this.closeProjectDb(project.id);
    rmSync(home, { recursive: true, force: true });
    for (const suffix of ['', '-wal', '-shm']) rmSync(join(this.projectDbDir(), `${project.id}.db${suffix}`), { force: true });
    this.db.run('DELETE FROM projects WHERE id = ?', project.id);
  }

  /** Create a project record and initialize its isolated project database.
   *  The per-project SQLite database is opened lazily on first use; no eager
   *  disk write happens at creation time. Project names must be unique. */
  createProject(input: CreateProjectInput): ProjectEntry {
    const existing = this.db.query<{ id: string }>(
      'SELECT id FROM projects WHERE name = ?',
      input.name,
    );
    if (existing.length > 0) {
      throw new Error(`DUPLICATE_PROJECT_NAME: ${input.name}`);
    }
    if (input.id !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(input.id)) {
      throw new Error('INVALID_PROJECT_ID');
    }
    if (input.id !== undefined && this.getProject(input.id)) throw new Error(`DUPLICATE_PROJECT_ID: ${input.id}`);
    const id = input.id ?? randomUUID();
    const now = Date.now();
    let resolvedDir: string;
    if (input.workspaceDir) {
      // Caller-provided override: store as-is (already resolved to absolute).
      resolvedDir = resolve(input.workspaceDir);
    } else {
      // Generated directory: provision it and resolve symlinks so the stored
      // root matches what realpathSync-based sandbox checks see (e.g. macOS
      // /tmp -> /private/tmp), preventing false TOOLHOST_CWD_OUTSIDE_WORKSPACE
      // rejections on the first subprocess.
      const dir = this.workspaceDirFor(id, input.type);
      mkdirSync(dir, { recursive: true });
      resolvedDir = realpathSync(dir);
    }
    this.db.run(
      'INSERT INTO projects (id, name, type, workspace_dir, context_path, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      id,
      input.name,
      input.type,
      resolvedDir,
      input.contextPath ?? null,
      now,
    );
    return { id, name: input.name, type: input.type, workspaceDir: resolvedDir, contextPath: input.contextPath, createdAt: now };
  }

  /**
   * Create a project and, for `git_repo`, initialise its repository (G0: `git init`).
   * The record is kept when initialisation fails; the error is reported instead so
   * the owner can retry without losing the project.
   */
  async createProjectWithRepository(input: CreateProjectInput): Promise<ProjectEntry & { repoError?: string }> {
    const project = this.createProject(input);
    let repoError = await this.ensureRepository(project);
    if (!repoError && input.initialCommit && project.type === 'git_repo' && this.options.createInitialCommit) {
      try {
        await this.options.createInitialCommit(project.workspaceDir);
      } catch (e) {
        repoError = e instanceof Error ? e.message : String(e);
      }
    }
    return repoError ? { ...project, repoError } : project;
  }

  /** `git init` a git_repo project's workspace when it has no repository yet.
   *  Returns an error message on failure, undefined otherwise. */
  async ensureRepository(project: ProjectEntry): Promise<string | undefined> {
    if (project.type !== 'git_repo' || !this.options.initRepository) return undefined;
    try {
      await this.options.initRepository(project.workspaceDir);
      return undefined;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  /**
   * Move projects whose workspace is the app data directory (or an ancestor of it,
   * i.e. a directory containing the databases) to their own generated workspace.
   * Only the stored path changes: nothing is moved or deleted on disk. Idempotent.
   */
  migrateLegacyWorkspaces(dataDir: string = this.dataDir()): WorkspaceMigration[] {
    if (dataDir === ':memory:') return [];
    const dataReal = realOrResolved(dataDir);
    const migrations: WorkspaceMigration[] = [];
    for (const project of this.listProjects()) {
      const current = realOrResolved(project.workspaceDir);
      if (!isSameOrAncestor(current, dataReal)) continue;
      const dir = this.workspaceDirFor(project.id, project.type);
      mkdirSync(dir, { recursive: true });
      const to = realpathSync(dir);
      this.db.run('UPDATE projects SET workspace_dir = ? WHERE id = ?', to, project.id);
      migrations.push({ projectId: project.id, from: project.workspaceDir, to });
    }
    return migrations;
  }

  /** Resolve the active workspace root for `projectId`. Throws when the project
   *  does not exist. The returned path is used as the per-run cwd for tool
   *  execution (never via process.chdir()). */
  resolveWorkspace(projectId: string): string {
    const project = this.getProject(projectId);
    if (!project) throw new Error(`PROJECT_NOT_FOUND: ${projectId}`);
    return project.workspaceDir;
  }

  /** Directory holding the per-project databases (`<id>.db`). */
  projectDbDir(): string {
    return join(this.dataDir(), 'projects');
  }

  /** Open (creating if necessary) the isolated SQLite database for `projectId`. */
  openProjectDb(projectId: string): Db {
    let db = this.projectDbs.get(projectId);
    if (!db) {
      const dir = this.projectDbDir();
      mkdirSync(dir, { recursive: true });
      const path = join(dir, `${projectId}.db`);
      db = new Db({ path, migrationsDir: findMigrationsDir('project') });
      this.projectDbs.set(projectId, db);
    }
    return db;
  }

  close() {
    for (const db of this.projectDbs.values()) {
      try {
        db.close();
      } catch {
        /* best effort */
      }
    }
    this.projectDbs.clear();
  }

  /** Close and evict the isolated database for a single project, releasing its
   *  SQLite file handle. Safe to call when the database is not open. */
  closeProjectDb(projectId: string): void {
    const db = this.projectDbs.get(projectId);
    if (!db) return;
    try {
      db.close();
    } catch {
      /* best effort */
    }
    this.projectDbs.delete(projectId);
  }

  private dataDir(): string {
    return this.options.dataDir ?? process.env.DATA_DIR ?? './data';
  }
}

/** True when the repository at `gitDir` has at least one branch with a commit. */
function hasBranchRef(gitDir: string): boolean {
  if (existsSync(join(gitDir, 'packed-refs'))) return true;
  const walk = (dir: string): boolean => {
    try {
      return readdirSync(dir, { withFileTypes: true }).some((e) => (e.isDirectory() ? walk(join(dir, e.name)) : true));
    } catch {
      return false;
    }
  };
  return walk(join(gitDir, 'refs', 'heads'));
}

function realOrResolved(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/** True when `candidate` is `target` or one of its ancestors. */
function isSameOrAncestor(candidate: string, target: string): boolean {
  const rel = relative(candidate, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function toProjectEntry(row: ProjectRow): ProjectEntry {
  return {
    id: row.id,
    name: row.name,
    type: row.type as ProjectType,
    workspaceDir: row.workspace_dir,
    contextPath: row.context_path ?? undefined,
    createdAt: row.created_at,
  };
}
