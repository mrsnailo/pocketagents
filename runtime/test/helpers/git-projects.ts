import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectManager } from '../../src/projects/manager.ts';
import {
  CloneJobManager,
  GitProjectsService,
  GitStateStore,
  GithubClient,
  GitRemoteOps,
  SessionWorktreeManager,
  initRepository,
  type GitRunner,
  type SessionWorktreeManagerOptions,
} from '../../src/git/index.js';
import { createTempDb } from './test-utils.ts';
import { createTestGitRunner } from './git.ts';

export interface Frame {
  type: string;
  payload: Record<string, unknown>;
}

/**
 * Projects + git services over a temp data dir, temp workspaces root and host git.
 * Clones accept file:// sources (test-only switch; production is https-only).
 */
export function gitProjectsFixture(opts: {
  maxBytes?: number;
  worktrees?: Partial<SessionWorktreeManagerOptions>;
  githubToken?: () => string | undefined;
  fetchImpl?: typeof fetch;
  activeProjectId?: () => string;
  sessionTitle?: (projectId: string, sessionId: string) => string | undefined;
} = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'pa-gitproj-')));
  const dataDir = join(base, 'data');
  const workspacesRoot = join(base, 'workspaces');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workspacesRoot, { recursive: true });
  const previousDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = dataDir;
  const globalDb = createTempDb('global');
  const git = createTestGitRunner({ workspacesRoot });
  const pm = new ProjectManager(globalDb.db, { workspacesRoot, initRepository: (dir) => initRepository(git.runner, dir) });
  const store = new GitStateStore((id) => pm.openProjectDb(id));
  const frames: Frame[] = [];
  const clones = new CloneJobManager({
    runner: git.runner,
    projects: pm,
    store,
    emit: (type, payload) => frames.push({ type, payload: payload as Record<string, unknown> }),
    maxBytes: () => opts.maxBytes ?? 1024 * 1024 * 1024,
    allowFileUrlsForTests: true,
    diskCheckIntervalMs: 50,
  });
  const worktrees = new SessionWorktreeManager({ runner: git.runner, projects: pm, store, ...opts.worktrees });
  const github = new GithubClient({ token: () => opts.githubToken?.(), fetchImpl: opts.fetchImpl });
  // Test-only: local bare/file remotes stand in for HTTPS hosts.
  const remote = new GitRemoteOps({ runner: git.runner, allowFileRemotesForTests: true });
  const service = new GitProjectsService({
    runner: git.runner,
    projects: pm,
    store,
    clones,
    worktrees,
    github,
    remote,
    sessionTitle: opts.sessionTitle,
    activeProjectId: opts.activeProjectId ?? (() => 'none'),
  });
  return {
    base, dataDir, workspacesRoot, pm, store, clones, worktrees, github, remote, service, frames, globalDb: globalDb.db,
    runner: git.runner,
    cleanup() {
      pm.close();
      globalDb.cleanup();
      git.cleanup();
      if (previousDataDir === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = previousDataDir;
      rmSync(base, { recursive: true, force: true });
    },
  };
}

/** A source repository (outside the workspaces root) with commits on `main` and `feature`. */
export async function createSourceRepo(runner: GitRunner, files: Record<string, string> = { 'README.md': '# hello\n' }): Promise<{ dir: string; url: string; cleanup: () => void }> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pa-gitsrc-')));
  await runner.runOk(['init', '--quiet', '--initial-branch=main'], { root: dir });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  await runner.runOk(['add', '--', '.'], { root: dir });
  await runner.runOk(['commit', '--quiet', '-m', 'initial'], { root: dir });
  await runner.runOk(['branch', 'feature'], { root: dir });
  return { dir, url: `file://${dir}`, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Write a file and commit it in `dir` (owner identity from the runner). */
export async function commitFile(runner: GitRunner, dir: string, name: string, content: string, message = `edit ${name}`): Promise<void> {
  writeFileSync(join(dir, name), content);
  await runner.runOk(['add', '--', name], { root: dir });
  await runner.runOk(['commit', '--quiet', '-m', message], { root: dir });
}

/**
 * A bare repository (the "remote") seeded from a fresh source with `main` + `feature`,
 * plus a helper working clone that plays a collaborator pushing to it.
 */
export async function createBareRemote(runner: GitRunner, files: Record<string, string> = { 'shared.txt': 'line 1\nline 2\nline 3\n' }) {
  const src = await createSourceRepo(runner, files);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pa-gitbare-')));
  const fileCfg = { 'protocol.file.allow': 'always' };
  await runner.runOk(['clone', '--quiet', '--bare', '--', src.url, 'origin.git'], { root: dir, config: fileCfg });
  const bare = join(dir, 'origin.git');
  const url = `file://${bare}`;
  await runner.runOk(['clone', '--quiet', '--', url, 'collab'], { root: dir, config: fileCfg });
  const collab = join(dir, 'collab');
  return {
    dir, bare, url, collab,
    /** Commit in the collaborator clone and push it to the bare remote. */
    async collabCommit(name: string, content: string, branch = 'main') {
      await runner.runOk(['switch', '--quiet', branch], { root: collab }).catch(async () => {
        await runner.runOk(['switch', '--quiet', '-c', branch], { root: collab });
      });
      // Catch up first (the project may have pushed since); a missing branch is fine.
      await runner.run(['pull', '--quiet', '--ff-only', 'origin', branch], { root: collab, config: fileCfg });
      await commitFile(runner, collab, name, content, `collab ${name}`);
      await runner.runOk(['push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`], { root: collab, config: fileCfg });
    },
    async remoteOid(ref: string): Promise<string | null> {
      const r = await runner.run(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { root: bare });
      return r.code === 0 ? r.stdout.trim() : null;
    },
    cleanup() {
      src.cleanup();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
