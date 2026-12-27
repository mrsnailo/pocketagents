import test from 'node:test';
import assert from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectManager } from '../../src/projects/manager.ts';
import { initRepository } from '../../src/git/index.js';
import { createTempDb } from '../helpers/test-utils.ts';
import { createTestGitRunner } from '../helpers/git.ts';

function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'pa-projects-ws-')));
  const dataDir = join(base, 'files', 'data');
  const workspacesRoot = join(base, 'files', 'workspaces');
  mkdirSync(dataDir, { recursive: true });
  const globalDb = createTempDb('global');
  const git = createTestGitRunner({ workspacesRoot });
  const pm = new ProjectManager(globalDb.db, { workspacesRoot, initRepository: (dir) => initRepository(git.runner, dir) });
  return {
    base, dataDir, workspacesRoot, pm, git, db: globalDb.db,
    cleanup() {
      pm.close();
      globalDb.cleanup();
      git.cleanup();
      rmSync(base, { recursive: true, force: true });
    },
  };
}

test('projects: generated workspaces live at <root>/<projectId>/repo', () => {
  const f = fixture();
  try {
    const repo = f.pm.createProject({ name: 'Repo', type: 'git_repo' });
    const notes = f.pm.createProject({ name: 'Notes', type: 'notes_only' });
    assert.strictEqual(repo.workspaceDir, join(f.workspacesRoot, repo.id, 'repo'));
    assert.strictEqual(notes.workspaceDir, join(f.workspacesRoot, notes.id, 'notes'));
    assert.ok(existsSync(repo.workspaceDir));
  } finally {
    f.cleanup();
  }
});

test('projects: creating a git_repo project runs git init (main branch); others do not', async () => {
  const f = fixture();
  try {
    const repo = await f.pm.createProjectWithRepository({ name: 'Repo', type: 'git_repo' });
    assert.strictEqual(repo.repoError, undefined);
    assert.ok(existsSync(join(repo.workspaceDir, '.git')));
    const head = await f.git.runner.runOk(['symbolic-ref', 'HEAD'], { root: repo.workspaceDir });
    assert.strictEqual(head.stdout.trim(), 'refs/heads/main');

    const notes = await f.pm.createProjectWithRepository({ name: 'Notes', type: 'notes_only' });
    assert.strictEqual(existsSync(join(notes.workspaceDir, '.git')), false);
  } finally {
    f.cleanup();
  }
});

test('projects: an existing repository is not re-initialised', async () => {
  const f = fixture();
  try {
    const dir = join(f.base, 'existing');
    mkdirSync(dir);
    await initRepository(f.git.runner, dir);
    writeFileSync(join(dir, 'keep.txt'), 'keep');
    await f.git.runner.runOk(['add', '--', 'keep.txt'], { root: dir });
    await f.git.runner.runOk(['commit', '-q', '-m', 'keep'], { root: dir });
    const project = await f.pm.createProjectWithRepository({ name: 'Existing', type: 'git_repo', workspaceDir: dir });
    assert.strictEqual(project.workspaceDir, dir);
    const log = await f.git.runner.runOk(['log', '--format=%s'], { root: dir });
    assert.strictEqual(log.stdout.trim(), 'keep');
    assert.deepStrictEqual((await initRepository(f.git.runner, dir)).created, false);
  } finally {
    f.cleanup();
  }
});

test('projects: git init failure keeps the project and reports the error', async () => {
  const globalDb = createTempDb('global');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pa-projects-fail-')));
  try {
    const pm = new ProjectManager(globalDb.db, { workspacesRoot: root, initRepository: async () => { throw new Error('GIT_UNAVAILABLE: ENOENT'); } });
    const project = await pm.createProjectWithRepository({ name: 'Repo', type: 'git_repo' });
    assert.match(project.repoError ?? '', /GIT_UNAVAILABLE/);
    assert.ok(pm.getProject(project.id));
  } finally {
    globalDb.cleanup();
    rmSync(root, { recursive: true, force: true });
  }
});

test('projects: migration repoints a project whose workspace is the data dir, without touching files', async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.dataDir, 'global.db'), 'db bytes');
    writeFileSync(join(f.dataDir, 'agent-note.md'), 'owner file');
    const legacy = f.pm.createProject({ name: 'Default', type: 'git_repo', workspaceDir: f.dataDir });
    // Ancestor of the data dir (e.g. filesDir) is also unsafe as a workspace.
    const ancestor = f.pm.createProject({ name: 'Files', type: 'git_repo', workspaceDir: join(f.base, 'files') });
    const ownDir = join(f.dataDir, 'workspaces', 'projects', 'abc');
    mkdirSync(ownDir, { recursive: true });
    const nested = f.pm.createProject({ name: 'Nested', type: 'git_repo', workspaceDir: ownDir });
    const other = f.pm.createProject({ name: 'Other', type: 'single_file', workspaceDir: join(f.base, 'elsewhere') });

    const migrations = f.pm.migrateLegacyWorkspaces(f.dataDir);
    assert.deepStrictEqual(migrations.map((m) => m.projectId).sort(), [legacy.id, ancestor.id].sort());
    const moved = f.pm.getProject(legacy.id)!;
    assert.strictEqual(moved.workspaceDir, join(f.workspacesRoot, legacy.id, 'repo'));
    assert.deepStrictEqual(readdirSync(moved.workspaceDir), []);
    assert.strictEqual(f.pm.getProject(nested.id)!.workspaceDir, ownDir, 'own sub-directories are left alone');
    assert.strictEqual(f.pm.getProject(other.id)!.workspaceDir, join(f.base, 'elsewhere'));

    // Nothing in the data dir was moved or deleted.
    assert.deepStrictEqual(readdirSync(f.dataDir).sort(), ['agent-note.md', 'global.db', 'workspaces']);

    // Idempotent, and the new workspace can be initialised.
    assert.deepStrictEqual(f.pm.migrateLegacyWorkspaces(f.dataDir), []);
    assert.strictEqual(await f.pm.ensureRepository(moved), undefined);
    assert.ok(existsSync(join(moved.workspaceDir, '.git')));
  } finally {
    f.cleanup();
  }
});

test('projects: in-memory data dir never migrates', () => {
  const f = fixture();
  try {
    f.pm.createProject({ name: 'X', type: 'git_repo', workspaceDir: f.dataDir });
    assert.deepStrictEqual(f.pm.migrateLegacyWorkspaces(':memory:'), []);
  } finally {
    f.cleanup();
  }
});
