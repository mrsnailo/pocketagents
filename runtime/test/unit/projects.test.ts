import test from 'node:test';
import assert from 'node:assert';
import { WebSocket } from 'ws';
import net from 'node:net';
import type { Db } from '../../src/db/index.ts';
import { ProjectManager, type ProjectEntry } from '../../src/projects/manager.ts';
import { SandboxToolHost } from '../../adapters/toolhost/index.ts';
import { createTempDb, createTestBridge, waitForFrame } from '../helpers/test-utils.ts';

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

test('ProjectManager: creates projects of all three types', async () => {
  const globalDb = createTempDb('global');
  try {
    const pm = new ProjectManager(globalDb.db);

    const git = pm.createProject({ name: 'Acme Repo', type: 'git_repo', workspaceDir: '/tmp/pa/acme' });
    const file = pm.createProject({
      name: 'Proposal',
      type: 'single_file',
      workspaceDir: '/tmp/pa/proposal',
      contextPath: '/tmp/pa/proposal/spec.md',
    });
    const notes = pm.createProject({ name: 'Scratchpad', type: 'notes_only' });

    assert.equal(git.type, 'git_repo');
    assert.equal(git.workspaceDir, '/tmp/pa/acme');
    assert.equal(git.name, 'Acme Repo');
    assert.equal(file.type, 'single_file');
    assert.equal(notes.type, 'notes_only');
    assert.ok(notes.workspaceDir.includes('notes'), `expected notes workspace, got ${notes.workspaceDir}`);

    // Newest first ordering: all three are present regardless of position
    // (createdAt can tie when projects are created in rapid succession).
    const list = pm.listProjects();
    assert.equal(list.length, 3);
    const ids = new Set(list.map((r) => r.id));
    assert.ok(ids.has(git.id));
    assert.ok(ids.has(file.id));
    assert.ok(ids.has(notes.id));

    const got = pm.getProject(git.id);
    assert.ok(got);
    assert.equal(got!.name, 'Acme Repo');
    assert.equal(got!.type, 'git_repo');
    assert.equal(pm.getProject('does-not-exist'), null);
  } finally {
    globalDb.cleanup();
  }
});

test('ProjectManager: resolveWorkspace returns the sandbox path and rejects unknown ids', async () => {
  const globalDb = createTempDb('global');
  try {
    const pm = new ProjectManager(globalDb.db);
    const project = pm.createProject({ name: 'Sandbox', type: 'git_repo', workspaceDir: '/tmp/pa/sandbox' });
    assert.equal(pm.resolveWorkspace(project.id), '/tmp/pa/sandbox');
    assert.throws(() => pm.resolveWorkspace('unknown-project'), /PROJECT_NOT_FOUND/);
  } finally {
    globalDb.cleanup();
  }
});

test('Bridge: projects.list and projects.create frames round-trip', async () => {
  const globalDb = createTempDb('global');
  const projectManager = new ProjectManager(globalDb.db);
  const bridge = await createTestBridge({ globalDb: globalDb.db, projectManager });
  const ws = await bridge.connect();
  try {
    ws.send(JSON.stringify({ v: 1, id: 'lst-1', type: 'projects.list', ts: Date.now(), payload: {} }));
    const listed = await waitForFrame<{ payload: { projects: ProjectEntry[] } }>(
      ws,
      (e) => e.type === 'projects.list',
    );
    assert.equal(listed.payload.projects.length, 0);

    ws.send(
      JSON.stringify({
        v: 1,
        id: 'cr-1',
        type: 'projects.create',
        ts: Date.now(),
        payload: { name: 'New Project', type: 'notes_only' },
      }),
    );
    const created = await waitForFrame<{ payload: { ok: boolean; project: ProjectEntry } }>(
      ws,
      (e) => e.type === 'projects.created',
    );
    assert.equal(created.payload.ok, true);
    assert.equal(created.payload.project.name, 'New Project');
    assert.equal(created.payload.project.type, 'notes_only');
    const projectId = created.payload.project.id;

    ws.send(JSON.stringify({ v: 1, id: 'lst-2', type: 'projects.list', ts: Date.now(), payload: {} }));
    const listed2 = await waitForFrame<{ payload: { projects: ProjectEntry[] } }>(
      ws,
      (e) => e.type === 'projects.list',
    );
    assert.equal(listed2.payload.projects.length, 1);
    assert.equal(listed2.payload.projects[0].id, projectId);
    assert.equal(listed2.payload.projects[0].type, 'notes_only');

    // Creating a git_repo persists a workspace_dir that resolveWorkspace can read.
    ws.send(
      JSON.stringify({
        v: 1,
        id: 'cr-2',
        type: 'projects.create',
        ts: Date.now(),
        payload: { name: 'Repo', type: 'git_repo', workspaceDir: '/tmp/pa/repo' },
      }),
    );
    const created2 = await waitForFrame<{ payload: { project: ProjectEntry } }>(
      ws,
      (e) => e.type === 'projects.created',
    );
    assert.equal(created2.payload.project.workspaceDir, '/tmp/pa/repo');
  } finally {
    ws.close();
    bridge.stop();
    globalDb.cleanup();
  }
});

test('ToolHost: directory traversal outside the project workspace fails closed', async () => {
  const globalDb = createTempDb('global');
  try {
    const pm = new ProjectManager(globalDb.db);
    const project = pm.createProject({ name: 'Sandbox', type: 'git_repo', workspaceDir: '/tmp/pa-sandbox-proj' });
    const root = pm.resolveWorkspace(project.id);
    const host = new SandboxToolHost({ workspaceRoot: root });

    // A cwd inside the workspace is accepted.
    const inside = await host.exec({ command: 'echo', args: ['inside'], cwd: '.' });
    for await (const _ of host.output(inside.streamId)) {
      // drain
    }

    // Directory traversal and absolute escapes are rejected.
    for (const cwd of ['../outside', 'subdir/../../outside', '/tmp/outside']) {
      let threw = false;
      try {
        await host.exec({ command: 'echo', args: ['x'], cwd });
      } catch (e) {
        threw = true;
        assert.equal((e as Error).message, 'TOOLHOST_CWD_OUTSIDE_WORKSPACE');
      }
      assert.ok(threw, `cwd ${cwd} should have been rejected`);
    }
  } finally {
    globalDb.cleanup();
  }
});

test('ProjectManager: rejects duplicate project names', async () => {
  const globalDb = createTempDb('global');
  try {
    const pm = new ProjectManager(globalDb.db);
    pm.createProject({ name: 'Unique', type: 'git_repo', workspaceDir: '/tmp/pa/unique' });
    assert.throws(() => pm.createProject({ name: 'Unique', type: 'notes_only' }), /DUPLICATE_PROJECT_NAME/);
  } finally {
    globalDb.cleanup();
  }
});
