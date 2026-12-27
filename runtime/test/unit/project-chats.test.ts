import test from 'node:test';
import assert from 'node:assert';
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WebSocket } from 'ws';
import { ProjectManager } from '../../src/projects/manager.ts';
import { ChatsService } from '../../src/projects/chats.ts';
import { commitAll, initRepository } from '../../src/git/index.js';
import { createTempDb, createTestBridge, waitForFrame } from '../helpers/test-utils.ts';
import { createTestGitRunner } from '../helpers/git.ts';
import { commitFile, createSourceRepo, gitProjectsFixture } from '../helpers/git-projects.ts';

function tempRoot(): { root: string; cleanup: () => void } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pa-chats-')));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

type Fixture = ReturnType<typeof gitProjectsFixture>;

function addSession(f: { pm: ProjectManager }, projectId: string, id: string, opts: { title?: string; agentId?: string; messages?: number; at?: number } = {}) {
  const db = f.pm.openProjectDb(projectId);
  const at = opts.at ?? Date.now();
  db.run('INSERT INTO sessions (id, project_id, agent_id, title, started_at, last_message_at) VALUES (?, ?, ?, ?, ?, ?)', id, projectId, opts.agentId ?? 'agent-coder', opts.title ?? '', at, at);
  for (let i = 0; i < (opts.messages ?? 0); i++) {
    db.run("INSERT INTO messages (id, session_id, role, content, ts, seq) VALUES (?, ?, ?, ?, ?, ?)", `${id}-m${i}`, id, i % 2 ? 'assistant' : 'user', `message ${i}`, at + i, i);
  }
}

function service(f: Fixture, busy = new Set<string>()) {
  const events: Array<{ type: string; payload: any }> = [];
  const chats = new ChatsService({
    projects: f.pm,
    activeProjectId: () => 'default',
    isBusy: (id) => busy.has(id),
    sessionWork: (projectId, sessionId) => f.worktrees.sessionWork(projectId, sessionId),
    dropWork: (projectId, sessionId) => f.worktrees.dropSession(projectId, sessionId),
  });
  chats.setBroadcast((type, payload) => events.push({ type, payload }));
  return { chats, events };
}

async function clonedProject(f: Fixture) {
  const src = await createSourceRepo(f.runner, { 'shared.txt': 'one\n' });
  const done = await f.clones.wait(f.clones.start({ url: src.url, name: `p-${Math.random().toString(36).slice(2, 8)}` }).jobId);
  assert.strictEqual(done.state, 'done', done.error ?? '');
  const project = f.pm.getProject(done.projectId)!;
  return { projectId: project.id, main: project.workspaceDir, src };
}

test('chats: rename and archive/unarchive validate input and broadcast the change', async () => {
  const f = gitProjectsFixture();
  try {
    const project = f.pm.createProject({ name: 'Notes', type: 'notes_only' });
    addSession(f, project.id, 's1', { title: 'Old', messages: 2 });
    const { chats, events } = service(f);

    assert.equal((await chats.handle('sessions.rename', { sessionId: 's1', title: '   ' })).reason, 'TITLE_REQUIRED');
    assert.equal((await chats.handle('sessions.rename', { sessionId: 'nope', title: 'x' })).reason, 'SESSION_NOT_FOUND');
    // Found in a project other than the active one without naming it.
    const renamed = await chats.handle('sessions.rename', { sessionId: 's1', title: '  Fix   login  bug ' });
    assert.deepEqual(renamed, { ok: true, projectId: project.id, sessionId: 's1', title: 'Fix login bug' });
    // A typed name is marked so automatic naming never replaces it.
    assert.equal(f.pm.openProjectDb(project.id).query<{ title_source: string }>("SELECT title_source FROM sessions WHERE id = 's1'")[0].title_source, 'manual');
    const long = await chats.handle('sessions.rename', { projectId: project.id, sessionId: 's1', title: 'x'.repeat(500) });
    assert.equal(String(long.title).length, 120);

    const archived = await chats.handle('sessions.archive', { projectId: project.id, sessionId: 's1' });
    assert.equal(archived.archived, true);
    const db = f.pm.openProjectDb(project.id);
    assert.ok(db.query<{ archived_at: number | null }>('SELECT archived_at FROM sessions WHERE id = ?', 's1')[0].archived_at);
    await chats.handle('sessions.archive', { projectId: project.id, sessionId: 's1', archived: false });
    assert.equal(db.query<{ archived_at: number | null }>('SELECT archived_at FROM sessions WHERE id = ?', 's1')[0].archived_at, null);
    assert.deepEqual(events.map((e) => e.payload.change), ['renamed', 'renamed', 'archived', 'unarchived']);
  } finally {
    f.cleanup();
  }
});

test('chats: delete names what is lost, removes the transcript, worktree and branch, and skips busy chats', async () => {
  const f = gitProjectsFixture();
  const { projectId, main, src } = await clonedProject(f);
  try {
    addSession(f, projectId, 'sess-work', { title: 'Fix login', messages: 4 });
    addSession(f, projectId, 'sess-plain', { messages: 1 });
    addSession(f, projectId, 'sess-busy', { messages: 2 });
    f.pm.openProjectDb(projectId).run(
      "INSERT INTO session_compactions (id, session_id, summary, covers_through_seq, trigger, created_at) VALUES (?, ?, ?, ?, 'manual', ?)", 'c1', 'sess-work', 'sum', 1, Date.now(),
    );
    const wt = await f.worktrees.resolveRoot({ projectId, sessionId: 'sess-work', agentId: 'agent-coder', mutating: true });
    await commitFile(f.runner, wt, 'shared.txt', 'two\n');
    await commitFile(f.runner, wt, 'new.txt', 'new\n');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(wt, 'scratch.txt'), 'uncommitted');
    const branch = f.store.getWorktree(projectId, 'sess-work')!.branch;

    const { chats, events } = service(f, new Set(['sess-busy']));
    const preview = await chats.handle('sessions.deletePreview', { projectId, sessionIds: ['sess-work', 'sess-plain', 'sess-busy'] });
    assert.equal(preview.ok, true);
    const work = (preview.sessions as any[]).find((s) => s.sessionId === 'sess-work');
    assert.equal(work.messages, 4);
    assert.equal(work.title, 'Fix login');
    assert.deepEqual({ branch: work.work.branch, ahead: work.work.ahead, dirty: work.work.dirty }, { branch, ahead: 2, dirty: 1 });
    assert.equal((preview.sessions as any[]).find((s) => s.sessionId === 'sess-plain').work, null);
    assert.deepEqual(preview.totals, { sessions: 3, messages: 7, branches: 1, commits: 2, uncommitted: 1, busy: 1 });

    assert.equal((await chats.handle('sessions.delete', { projectId, sessionIds: ['sess-work'] })).reason, 'CONFIRMATION_REQUIRED');
    const result = await chats.handle('sessions.delete', { projectId, sessionIds: ['sess-work', 'sess-plain', 'sess-busy', 'ghost'], confirm: true });
    assert.equal(result.ok, false);
    assert.deepEqual([...(result.deleted as string[])].sort(), ['sess-plain', 'sess-work']);
    assert.deepEqual(result.failed, [{ sessionId: 'ghost', reason: 'SESSION_NOT_FOUND' }, { sessionId: 'sess-busy', reason: 'SESSION_BUSY' }]);

    const db = f.pm.openProjectDb(projectId);
    assert.equal(db.query('SELECT id FROM sessions WHERE id IN (?, ?)', 'sess-work', 'sess-plain').length, 0);
    assert.equal(db.query("SELECT id FROM messages WHERE session_id IN ('sess-work', 'sess-plain')").length, 0);
    assert.equal(db.query("SELECT id FROM session_compactions WHERE session_id = 'sess-work'").length, 0);
    assert.equal(db.query("SELECT 1 FROM session_worktrees WHERE session_id = 'sess-work'").length, 0);
    assert.equal(db.query("SELECT id FROM messages WHERE session_id = 'sess-busy'").length, 2, 'busy chat kept');
    assert.ok(!existsSync(wt), 'worktree folder removed');
    const ref = await f.runner.run(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { root: main });
    assert.notEqual(ref.code, 0, 'branch deleted');
    assert.deepEqual(events.at(-1), { type: 'sessions.changed', payload: { projectId, sessionIds: result.deleted, change: 'deleted' } });
  } finally {
    src.cleanup();
    f.cleanup();
  }
});

test('chats: "older than" previews only chats whose last activity is before the cutoff', async () => {
  const f = gitProjectsFixture();
  try {
    const project = f.pm.createProject({ name: 'Notes', type: 'notes_only' });
    const day = 86_400_000;
    const now = Date.now();
    addSession(f, project.id, 'old', { at: now - 40 * day, messages: 3 });
    addSession(f, project.id, 'older', { at: now - 90 * day });
    addSession(f, project.id, 'recent', { at: now - 2 * day, messages: 1 });
    // A chat started long ago but active yesterday is not "old".
    addSession(f, project.id, 'revived', { at: now - 60 * day });
    f.pm.openProjectDb(project.id).run("INSERT INTO messages (id, session_id, role, content, ts, seq) VALUES ('r1', 'revived', 'user', 'hi', ?, 0)", now - day);
    const { chats } = service(f);
    const preview = await chats.handle('sessions.deletePreview', { projectId: project.id, olderThan: now - 30 * day });
    assert.deepEqual((preview.sessions as any[]).map((s) => s.sessionId), ['old', 'older']);
    assert.equal((preview.totals as any).messages, 3);
    assert.equal((await chats.handle('sessions.deletePreview', { projectId: project.id })).reason, 'SELECTION_REQUIRED');
  } finally {
    f.cleanup();
  }
});

async function send(ws: WebSocket, type: string, payload: Record<string, unknown>, reply = type) {
  ws.send(JSON.stringify({ v: 1, id: `${type}-${Math.random()}`, type, ts: Date.now(), payload }));
  return (await waitForFrame<{ payload: Record<string, any> }>(ws, (e) => e.type === reply)).payload;
}

test('Bridge: file browser lists modified times and deletes one confirmed file (pruning empty folders)', async () => {
  const globalDb = createTempDb('global');
  const { root: workspacesRoot, cleanup } = tempRoot();
  const git = createTestGitRunner({ workspacesRoot });
  const projectManager = new ProjectManager(globalDb.db, {
    workspacesRoot,
    initRepository: (dir) => initRepository(git.runner, dir),
    commitAll: (dir, message) => commitAll(git.runner, dir, message),
  });
  const bridge = await createTestBridge({ globalDb: globalDb.db, projectManager });
  const ws = await bridge.connect();
  try {
    const created = await send(ws, 'projects.create', { name: 'Files', type: 'git_repo' }, 'projects.created');
    const projectId = created.project.id as string;
    for (const path of ['docs/deep/note.md', 'keep.txt']) {
      await send(ws, 'projects.files.put', { projectId, path, offset: 0, data: Buffer.from('x').toString('base64') });
    }
    const listed = await send(ws, 'projects.files.list', { projectId });
    const note = listed.files.find((f: { path: string }) => f.path === 'docs/deep/note.md');
    const root = projectManager.getProject(projectId)!.workspaceDir;
    assert.equal(note.mtime, Math.floor(statSync(join(root, 'docs/deep/note.md')).mtimeMs));

    assert.equal((await send(ws, 'projects.files.delete', { projectId, path: 'keep.txt' })).reason, 'CONFIRMATION_REQUIRED');
    assert.equal((await send(ws, 'projects.files.delete', { projectId, path: '../outside', confirm: true })).reason, 'INVALID_PATH');
    assert.equal((await send(ws, 'projects.files.delete', { projectId, path: 'docs', confirm: true })).reason, 'NOT_A_FILE');
    assert.equal((await send(ws, 'projects.files.delete', { projectId, path: 'missing.txt', confirm: true })).reason, 'NOT_FOUND');
    const deleted = await send(ws, 'projects.files.delete', { projectId, path: 'docs/deep/note.md', confirm: true });
    assert.equal(deleted.ok, true);
    assert.ok(!existsSync(join(root, 'docs')), 'empty folders pruned');
    assert.ok(existsSync(join(root, 'keep.txt')));

    const notes = await send(ws, 'projects.create', { name: 'N', type: 'notes_only' }, 'projects.created');
    assert.equal((await send(ws, 'projects.files.delete', { projectId: notes.project.id, path: 'a', confirm: true })).reason, 'PROJECT_TYPE_RESTRICTED');
  } finally {
    bridge.stop();
    git.cleanup();
    globalDb.cleanup();
    cleanup();
  }
});

test('Bridge: sessions.list counts messages and lists archived chats on request', async () => {
  const globalDb = createTempDb('global');
  const { root: workspacesRoot, cleanup } = tempRoot();
  const projectManager = new ProjectManager(globalDb.db, { workspacesRoot });
  const bridge = await createTestBridge({ globalDb: globalDb.db, projectManager });
  const ws = await bridge.connect();
  try {
    const created = await send(ws, 'projects.create', { name: 'Chats', type: 'notes_only' }, 'projects.created');
    const projectId = created.project.id as string;
    addSession({ pm: projectManager }, projectId, 'live', { messages: 3 });
    addSession({ pm: projectManager }, projectId, 'gone', { messages: 1 });
    projectManager.openProjectDb(projectId).run('UPDATE sessions SET archived_at = ? WHERE id = ?', Date.now(), 'gone');
    const active = await send(ws, 'sessions.list', { projectId }, 'sessions.listed');
    assert.deepEqual(active.sessions.map((s: any) => [s.id, s.messageCount, s.archivedAt]), [['live', 3, null]]);
    const archived = await send(ws, 'sessions.list', { projectId, archived: true }, 'sessions.listed');
    assert.equal(archived.archived, true);
    assert.deepEqual(archived.sessions.map((s: any) => s.id), ['gone']);
    assert.ok(archived.sessions[0].archivedAt > 0);
  } finally {
    bridge.stop();
    globalDb.cleanup();
    cleanup();
  }
});
