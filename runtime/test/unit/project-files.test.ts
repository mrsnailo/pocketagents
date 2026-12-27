import test from 'node:test';
import assert from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WebSocket } from 'ws';
import { ProjectManager } from '../../src/projects/manager.ts';
import { FILE_CHUNK_BYTES, listProjectFiles, putFileChunk, readFileChunk, resolveProjectPath } from '../../src/projects/files.ts';
import { commitAll, initRepository, GitRemoteOps, GitStateStore, setProjectRemote } from '../../src/git/index.js';
import { createTempDb, createTestBridge, waitForFrame } from '../helpers/test-utils.ts';
import { createTestGitRunner } from '../helpers/git.ts';

function tempRoot(): { root: string; cleanup: () => void } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pa-files-')));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('project paths cannot leave the workspace, touch .git or follow symlinks', () => {
  const { root, cleanup } = tempRoot();
  try {
    mkdirSync(join(root, '.git'));
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'pa-outside-')));
    symlinkSync(outside, join(root, 'link'));
    for (const bad of ['', '/etc/passwd', '../x', 'a/../../x', 'a//b', './a', '.git/config', 'sub/.GIT/x', 'C:/x', 'a\\b', 'link/secret', 'x\0y']) {
      assert.throws(() => resolveProjectPath(root, bad), /path|\.git|symbolic/i, bad);
    }
    assert.throws(() => putFileChunk(root, 'link/escape.txt', 0, Buffer.from('x')), /symbolic/);
    assert.equal(resolveProjectPath(root, 'docs/spec.md'), join(root, 'docs', 'spec.md'));
    rmSync(outside, { recursive: true, force: true });
  } finally {
    cleanup();
  }
});

test('chunked put/get round-trips binary data and refuses gaps and oversized chunks', () => {
  const { root, cleanup } = tempRoot();
  try {
    const data = Buffer.alloc(FILE_CHUNK_BYTES + 1234);
    for (let i = 0; i < data.length; i++) data[i] = (i * 31) & 0xff;
    putFileChunk(root, 'bin/blob.dat', 0, data.subarray(0, FILE_CHUNK_BYTES));
    assert.throws(() => putFileChunk(root, 'bin/blob.dat', FILE_CHUNK_BYTES + 1, Buffer.from('x')), /OFFSET|bytes/);
    assert.equal(putFileChunk(root, 'bin/blob.dat', FILE_CHUNK_BYTES, data.subarray(FILE_CHUNK_BYTES)).size, data.length);
    assert.throws(() => putFileChunk(root, 'big', 0, Buffer.alloc(FILE_CHUNK_BYTES + 1)), /at most/);
    assert.throws(() => putFileChunk(root, 'later', 10, Buffer.from('x')), /offset 0/);

    const first = readFileChunk(root, 'bin/blob.dat', 0, FILE_CHUNK_BYTES);
    const rest = readFileChunk(root, 'bin/blob.dat', FILE_CHUNK_BYTES, FILE_CHUNK_BYTES);
    assert.equal(first.eof, false);
    assert.equal(rest.eof, true);
    assert.ok(Buffer.concat([first.data, rest.data]).equals(data));
    assert.throws(() => readFileChunk(root, 'missing.txt', 0, 10), /no such file/);
  } finally {
    cleanup();
  }
});

test('listing skips .git and symlinks and is sorted', () => {
  const { root, cleanup } = tempRoot();
  try {
    mkdirSync(join(root, '.git'));
    writeFileSync(join(root, '.git', 'HEAD'), 'ref');
    mkdirSync(join(root, 'b'));
    writeFileSync(join(root, 'b', 'two.md'), '22');
    writeFileSync(join(root, 'a.txt'), '1');
    symlinkSync(join(root, 'a.txt'), join(root, 'alias.txt'));
    assert.deepEqual(listProjectFiles(root).files, [{ path: 'a.txt', size: 1 }, { path: 'b/two.md', size: 2 }]);
  } finally {
    cleanup();
  }
});

async function send(ws: WebSocket, type: string, payload: Record<string, unknown>, reply = type) {
  ws.send(JSON.stringify({ v: 1, id: `${type}-${Math.random()}`, type, ts: Date.now(), payload }));
  return (await waitForFrame<{ payload: Record<string, any> }>(ws, (e) => e.type === reply)).payload;
}

test('Bridge: import a folder into a git_repo project, commit it, export it again', async () => {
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
    const created = await send(ws, 'projects.create', { name: 'Imported', type: 'git_repo' }, 'projects.created');
    const projectId = created.project.id as string;
    const put = await send(ws, 'projects.files.put', { projectId, path: 'docs/readme.md', offset: 0, data: Buffer.from('# Hi\n').toString('base64') });
    assert.equal(put.ok, true);
    await send(ws, 'projects.files.put', { projectId, path: 'src/a.ts', offset: 0, data: Buffer.from('export {}\n').toString('base64') });
    const bad = await send(ws, 'projects.files.put', { projectId, path: '../../escape', offset: 0, data: '' });
    assert.equal(bad.ok, false);
    assert.equal(bad.reason, 'INVALID_PATH');

    const finished = await send(ws, 'projects.import.finish', { projectId, message: 'Import from laptop' }, 'projects.import.finished');
    assert.equal(finished.ok, true);
    assert.match(String(finished.commit), /^[0-9a-f]{40}$/);
    const log = await git.runner.runOk(['log', '--format=%s', '--name-only'], { root: projectManager.getProject(projectId)!.workspaceDir });
    assert.match(log.stdout, /Import from laptop/);
    assert.match(log.stdout, /docs\/readme\.md/);

    const listed = await send(ws, 'projects.files.list', { projectId });
    assert.deepEqual(listed.files.map((f: { path: string }) => f.path), ['docs/readme.md', 'src/a.ts']);
    const got = await send(ws, 'projects.files.get', { projectId, path: 'docs/readme.md', offset: 0 });
    assert.equal(Buffer.from(got.data, 'base64').toString(), '# Hi\n');
    assert.equal(got.eof, true);
  } finally {
    bridge.stop();
    globalDb.cleanup();
    cleanup();
  }
});

test('Bridge: an import carrying the source folder\'s origin sets it on the project (and its git metadata)', async () => {
  const globalDb = createTempDb('global');
  const { root: workspacesRoot, cleanup } = tempRoot();
  const previousDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = workspacesRoot;
  const git = createTestGitRunner({ workspacesRoot });
  const projectManager = new ProjectManager(globalDb.db, {
    workspacesRoot,
    initRepository: (dir) => initRepository(git.runner, dir),
    commitAll: (dir, message) => commitAll(git.runner, dir, message),
  });
  const store = new GitStateStore((id) => projectManager.openProjectDb(id));
  const remote = new GitRemoteOps({ runner: git.runner });
  const bridge = await createTestBridge({
    globalDb: globalDb.db,
    projectManager,
    setProjectRemote: (id, name, url) => setProjectRemote({ remote, store, projects: projectManager }, id, name, url),
  });
  const ws = await bridge.connect();
  try {
    const created = await send(ws, 'projects.create', { name: 'flavorindex-v2', type: 'git_repo' }, 'projects.created');
    const projectId = created.project.id as string;
    await send(ws, 'projects.files.put', { projectId, path: 'README.md', offset: 0, data: Buffer.from('# Flavor\n').toString('base64') });
    const finished = await send(ws, 'projects.import.finish', { projectId, message: 'Import flavorindex-v2', remoteUrl: 'https://github.com/octo/flavorindex-v2.git' }, 'projects.import.finished');
    assert.equal(finished.ok, true);
    assert.deepEqual(finished.remote, { name: 'origin', url: 'https://github.com/octo/flavorindex-v2.git', host: 'github.com' });
    const root = projectManager.getProject(projectId)!.workspaceDir;
    assert.equal((await git.runner.runOk(['remote', 'get-url', 'origin'], { root })).stdout.trim(), 'https://github.com/octo/flavorindex-v2.git');
    const meta = store.getMeta(projectId)!;
    assert.equal(meta.host, 'github.com');
    assert.equal(meta.remoteUrl, 'https://github.com/octo/flavorindex-v2.git');
    assert.equal(meta.defaultBranch, (await git.runner.runOk(['symbolic-ref', '--short', 'HEAD'], { root })).stdout.trim());

    // A URL with credentials is never stored; the import itself still succeeds.
    const other = (await send(ws, 'projects.create', { name: 'other', type: 'git_repo' }, 'projects.created')).project.id as string;
    await send(ws, 'projects.files.put', { projectId: other, path: 'a.md', offset: 0, data: Buffer.from('a\n').toString('base64') });
    const refused = await send(ws, 'projects.import.finish', { projectId: other, remoteUrl: 'https://u:ghp_secret123@github.com/o/r.git' }, 'projects.import.finished');
    assert.equal(refused.ok, true);
    assert.match(String(refused.remoteError), /GIT_URL_USERINFO_REJECTED/);
    assert.ok(!JSON.stringify(refused).includes('ghp_secret123'));
    const none = await git.runner.run(['remote'], { root: projectManager.getProject(other)!.workspaceDir });
    assert.equal(none.stdout.trim(), '');
  } finally {
    bridge.stop();
    projectManager.close();
    globalDb.cleanup();
    git.cleanup();
    if (previousDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = previousDataDir;
    cleanup();
  }
});

test('Bridge: a single_file project injects its document into the prompt context', async () => {
  const globalDb = createTempDb('global');
  const { root: workspacesRoot, cleanup } = tempRoot();
  const projectManager = new ProjectManager(globalDb.db, { workspacesRoot });
  const bridge = await createTestBridge({ globalDb: globalDb.db, projectManager });
  const ws = await bridge.connect();
  try {
    const created = await send(ws, 'projects.create', { name: 'Spec', type: 'single_file' }, 'projects.created');
    const projectId = created.project.id as string;
    await send(ws, 'projects.files.put', { projectId, path: 'spec.md', offset: 0, data: Buffer.from('Ship <fast> & "safe".').toString('base64') });
    const missing = await send(ws, 'projects.import.finish', { projectId, contextPath: 'other.md' }, 'projects.import.finished');
    assert.equal(missing.reason, 'NOT_FOUND');
    const done = await send(ws, 'projects.import.finish', { projectId, contextPath: 'spec.md' }, 'projects.import.finished');
    assert.equal(done.ok, true);
    assert.equal(projectManager.getProject(projectId)!.contextPath, 'spec.md');
    await send(ws, 'projects.switch', { projectId }, 'projects.switched');
    const context = (bridge.bridge as any).projectContextMessage().content as string;
    assert.match(context, /<project_document path="spec\.md">/);
    assert.match(context, /Ship &lt;fast&gt; &amp; &quot;safe&quot;\./);
    assert.equal(readFileSync(join(projectManager.getProject(projectId)!.workspaceDir, 'spec.md'), 'utf8'), 'Ship <fast> & "safe".');
  } finally {
    bridge.stop();
    globalDb.cleanup();
    cleanup();
  }
});

test('Bridge: an unfinished import can be aborted, removing the project; a finished one cannot', async () => {
  const globalDb = createTempDb('global');
  const { root: workspacesRoot, cleanup } = tempRoot();
  const { root: dataDir, cleanup: cleanupData } = tempRoot();
  const git = createTestGitRunner({ workspacesRoot });
  const projectManager = new ProjectManager(globalDb.db, {
    workspacesRoot,
    dataDir,
    initRepository: (dir) => initRepository(git.runner, dir),
    commitAll: (dir, message) => commitAll(git.runner, dir, message),
  });
  const bridge = await createTestBridge({ globalDb: globalDb.db, projectManager });
  const ws = await bridge.connect();
  const abort = (payload: Record<string, unknown>) => send(ws, 'projects.import.abort', payload, 'projects.import.aborted');
  try {
    const created = await send(ws, 'projects.create', { name: 'Half', type: 'git_repo' }, 'projects.created');
    const projectId = created.project.id as string;
    await send(ws, 'projects.files.put', { projectId, path: 'a.txt', offset: 0, data: Buffer.from('a').toString('base64') });
    const home = join(workspacesRoot, projectId);
    assert.equal(existsSync(join(home, 'repo', 'a.txt')), true);

    assert.equal((await abort({ projectId })).reason, 'CONFIRMATION_REQUIRED');
    assert.equal((await abort({ projectId: 'nope', confirm: true })).reason, 'PROJECT_NOT_FOUND');
    assert.equal(projectManager.getProject(projectId)?.name, 'Half');

    const aborted = await abort({ projectId, confirm: true });
    assert.deepEqual({ ok: aborted.ok, projectId: aborted.projectId }, { ok: true, projectId });
    assert.equal(projectManager.getProject(projectId), null);
    assert.equal(existsSync(home), false);
    assert.equal(existsSync(join(dataDir, 'projects', `${projectId}.db`)), false);
    // The name is free again.
    const again = await send(ws, 'projects.create', { name: 'Half', type: 'git_repo' }, 'projects.created');
    assert.equal(again.ok, true);

    // Finished: one commit exists, so the project is kept.
    const doneId = again.project.id as string;
    await send(ws, 'projects.files.put', { projectId: doneId, path: 'a.txt', offset: 0, data: Buffer.from('a').toString('base64') });
    await send(ws, 'projects.import.finish', { projectId: doneId, message: 'Import' }, 'projects.import.finished');
    assert.equal((await abort({ projectId: doneId, confirm: true })).reason, 'IMPORT_FINISHED');
    assert.equal(existsSync(join(workspacesRoot, doneId, 'repo', 'a.txt')), true);

    // A project with a message is kept even without a commit.
    const chatty = await send(ws, 'projects.create', { name: 'Chatty', type: 'git_repo' }, 'projects.created');
    const chattyId = chatty.project.id as string;
    const pdb = projectManager.openProjectDb(chattyId);
    pdb.run('INSERT INTO sessions (id, project_id, agent_id, started_at) VALUES (?, ?, ?, ?)', 's1', chattyId, 'dev', 1);
    pdb.run('INSERT INTO messages (id, session_id, role, content, ts, seq) VALUES (?, ?, ?, ?, ?, ?)', 'm1', 's1', 'user', 'hi', 1, 1);
    assert.equal((await abort({ projectId: chattyId, confirm: true })).reason, 'PROJECT_HAS_CHATS');

    const notes = await send(ws, 'projects.create', { name: 'Notes', type: 'notes_only' }, 'projects.created');
    assert.equal((await abort({ projectId: notes.project.id, confirm: true })).reason, 'PROJECT_TYPE_RESTRICTED');
  } finally {
    bridge.stop();
    projectManager.close();
    globalDb.cleanup();
    cleanup();
    cleanupData();
  }
});

test('Bridge: notes_only projects take no files', async () => {
  const globalDb = createTempDb('global');
  const { root: workspacesRoot, cleanup } = tempRoot();
  const projectManager = new ProjectManager(globalDb.db, { workspacesRoot });
  const bridge = await createTestBridge({ globalDb: globalDb.db, projectManager });
  const ws = await bridge.connect();
  try {
    const created = await send(ws, 'projects.create', { name: 'Notes', type: 'notes_only' }, 'projects.created');
    const put = await send(ws, 'projects.files.put', { projectId: created.project.id, path: 'a.txt', offset: 0, data: '' });
    assert.equal(put.reason, 'PROJECT_TYPE_RESTRICTED');
    const unknown = await send(ws, 'projects.files.list', { projectId: 'nope' });
    assert.equal(unknown.reason, 'PROJECT_NOT_FOUND');
  } finally {
    bridge.stop();
    globalDb.cleanup();
    cleanup();
  }
});

test('hard-linked files are refused, listing pages, and transfers stay inside the projects folder', async () => {
  const { root, cleanup } = tempRoot();
  try {
    const { linkSync } = await import('node:fs');
    writeFileSync(join(root, 'real.db'), 'secret');
    linkSync(join(root, 'real.db'), join(root, 'alias.db'));
    assert.throws(() => readFileChunk(root, 'alias.db', 0, 10), /plain file/);
    assert.throws(() => putFileChunk(root, 'alias.db', 0, Buffer.from('x')), /plain file/);
    for (let i = 0; i < 1200; i++) writeFileSync(join(root, `f${String(i).padStart(4, '0')}.txt`), '');
    const { listProjectFilesPage } = await import('../../src/projects/files.ts');
    const first = listProjectFilesPage(root, 0);
    assert.equal(first.files.length, 500);
    assert.equal(first.nextCursor, 500);
    const last = listProjectFilesPage(root, 1000);
    assert.equal(last.nextCursor, null);
    assert.equal(last.total, 1202);
  } finally {
    cleanup();
  }
  const globalDb = createTempDb('global');
  const ws1 = tempRoot();
  const elsewhere = tempRoot();
  const projectManager = new ProjectManager(globalDb.db, { workspacesRoot: ws1.root });
  const bridge = await createTestBridge({ globalDb: globalDb.db, projectManager });
  const ws = await bridge.connect();
  try {
    // A project recorded with a custom folder (as C1-era projects.create allowed) is refused.
    const legacy = projectManager.createProject({ name: 'Legacy', type: 'git_repo', workspaceDir: elsewhere.root });
    const r = await send(ws, 'projects.files.list', { projectId: legacy.id });
    assert.equal(r.reason, 'PROJECT_OUTSIDE_WORKSPACES');
  } finally {
    bridge.stop();
    globalDb.cleanup();
    ws1.cleanup();
    elsewhere.cleanup();
  }
});

test('a put never empties a hard-linked file before refusing it', async () => {
  const { root, cleanup } = tempRoot();
  try {
    const { linkSync } = await import('node:fs');
    writeFileSync(join(root, 'app.db'), 'precious');
    linkSync(join(root, 'app.db'), join(root, 'linked.db'));
    assert.throws(() => putFileChunk(root, 'linked.db', 0, Buffer.from('x')), /plain file/);
    assert.equal(readFileSync(join(root, 'app.db'), 'utf8'), 'precious');
  } finally {
    cleanup();
  }
});

test('file limits match shared/protocol/import-rules.json', async () => {
  const { readFileSync } = await import('node:fs');
  const limits = await import('../../src/projects/files.ts');
  const shared = JSON.parse(readFileSync(new URL('../../../shared/protocol/import-rules.json', import.meta.url), 'utf8')) as {
    chunkBytes: number; maxFileBytes: number; maxFiles: number;
  };
  assert.equal(limits.FILE_CHUNK_BYTES, shared.chunkBytes);
  assert.equal(limits.MAX_FILE_BYTES, shared.maxFileBytes);
  assert.equal(limits.MAX_LIST_ENTRIES, shared.maxFiles);
});
