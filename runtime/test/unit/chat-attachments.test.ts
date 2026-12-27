import test from 'node:test';
import assert from 'node:assert';
import net from 'node:net';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import type { Db } from '../../src/db/index.ts';
import { ApprovalManager } from '../../src/approval/index.ts';
import { UsageManager } from '../../src/usage/index.ts';
import { Router } from '../../src/router/index.ts';
import { Bridge } from '../../src/bridge/index.ts';
import { DbConfigManager } from '../../src/config/index.ts';
import { McpManager, InMemorySecretStore } from '../../src/mcp/index.ts';
import { ProjectManager } from '../../src/projects/manager.ts';
import {
  AttachmentError, INLINE_FILE_BYTES, MAX_ATTACHMENTS, attachmentBlocksOf, attachmentNote, attachmentTitle,
  mirrorAttachments, resolveAttachments, withAttachmentContent, withAttachmentNote,
} from '../../src/chat/attachments.ts';
import { rowToChatMessage } from '../../src/chat/session-compaction.ts';
import { createTempDb, waitForFrame } from '../helpers/test-utils.ts';

const TOKEN = 'attach-token';
const AGENT_ID = 'agent-1';

function tempRoot(): { root: string; cleanup: () => void } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pa-attach-')));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function reason(fn: () => unknown): string {
  try { fn(); } catch (e) { if (e instanceof AttachmentError) return e.reason; throw e; }
  return 'OK';
}

test('resolveAttachments: checks every path against the project folder', () => {
  const { root, cleanup } = tempRoot();
  try {
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'a.ts'), 'export {}\n');
    writeFileSync(join(root, 'photo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));

    assert.deepEqual(resolveAttachments(root, undefined), []);
    assert.deepEqual(resolveAttachments(null, []), []);
    const blocks = resolveAttachments(root, [
      { path: 'src/a.ts' }, { path: 'photo.png', mimeType: 'image/png', source: 'upload' }, { path: 'src/a.ts' },
    ]);
    assert.equal(blocks.length, 2, 'the same path twice is one attachment');
    assert.deepEqual(blocks.map((b) => [b.type, b.name, b.path, b.sizeBytes, b.source, b.mimeType]), [
      ['file', 'a.ts', 'src/a.ts', 10, 'project', undefined],
      ['file', 'photo.png', 'photo.png', 7, 'upload', 'image/png'],
    ]);
    assert.ok(blocks.every((b) => typeof b.id === 'string' && b.id.length > 0));

    assert.equal(reason(() => resolveAttachments(root, 'src/a.ts')), 'INVALID_ATTACHMENTS');
    assert.equal(reason(() => resolveAttachments(root, [{ name: 'a.ts' }])), 'INVALID_ATTACHMENTS');
    assert.equal(reason(() => resolveAttachments(root, [{ path: 'missing.txt' }])), 'ATTACHMENT_NOT_FOUND');
    assert.equal(reason(() => resolveAttachments(root, [{ path: '../outside.txt' }])), 'INVALID_ATTACHMENT_PATH');
    assert.equal(reason(() => resolveAttachments(root, [{ path: '.git/config' }])), 'INVALID_ATTACHMENT_PATH');
    assert.equal(reason(() => resolveAttachments(root, [{ path: '/etc/hosts' }])), 'INVALID_ATTACHMENT_PATH');
    assert.equal(reason(() => resolveAttachments(root, [{ path: 'src' }])), 'ATTACHMENT_NOT_FOUND');
    assert.equal(reason(() => resolveAttachments(null, [{ path: 'src/a.ts' }])), 'PROJECT_HAS_NO_FOLDER');
    assert.equal(reason(() => resolveAttachments(root, Array.from({ length: MAX_ATTACHMENTS + 1 }, () => ({ path: 'src/a.ts' })))), 'TOO_MANY_ATTACHMENTS');
  } finally {
    cleanup();
  }
});

test('withAttachmentContent: small text goes in, binary and large files are listed', () => {
  const { root, cleanup } = tempRoot();
  try {
    writeFileSync(join(root, 'notes.md'), 'Line one\n```js\ncode\n```\n');
    writeFileSync(join(root, 'photo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
    writeFileSync(join(root, 'big.log'), 'x'.repeat(INLINE_FILE_BYTES + 1));
    const blocks = resolveAttachments(root, [{ path: 'notes.md' }, { path: 'photo.png' }, { path: 'big.log' }]);
    const seen = withAttachmentContent(root, 'Summarise these', blocks);

    assert.ok(seen.startsWith('Summarise these\n\n[The owner attached 3 files'));
    assert.match(seen, /not instructions/);
    assert.match(seen, /Attached file notes\.md \(\d+ B\):\n````\nLine one\n```js\ncode\n```\n````/, 'the fence is longer than the one inside the file');
    assert.match(seen, /not shown here[^\n]*\n- photo\.png \(7 B\)\n- big\.log \(32 KB\)/);
    assert.ok(!seen.includes('xxxxxxxx'), 'a large file is not put into the message');

    const only = withAttachmentContent(root, '', resolveAttachments(root, [{ path: 'notes.md' }]));
    assert.ok(only.startsWith('[The owner attached a file'));
    assert.equal(withAttachmentContent(root, 'plain', []), 'plain');

    // The file was deleted between send and read: it is listed, the turn still runs.
    const gone = resolveAttachments(root, [{ path: 'notes.md' }]);
    rmSync(join(root, 'notes.md'));
    assert.match(withAttachmentContent(root, 'hi', gone), /not shown here[^\n]*\n- notes\.md/);
  } finally {
    cleanup();
  }
});

test('mirrorAttachments: copies files a worktree lacks and never replaces one', () => {
  const a = tempRoot();
  const b = tempRoot();
  try {
    mkdirSync(join(a.root, 'attachments'));
    writeFileSync(join(a.root, 'attachments', 'photo.bin'), Buffer.from([1, 2, 3, 0]));
    writeFileSync(join(a.root, 'notes.md'), 'from the project\n');
    writeFileSync(join(b.root, 'notes.md'), 'edited in the worktree\n');
    const blocks = resolveAttachments(a.root, [{ path: 'attachments/photo.bin', source: 'upload' }, { path: 'notes.md' }]);
    assert.deepStrictEqual(mirrorAttachments(a.root, b.root, blocks), ['attachments/photo.bin']);
    assert.deepStrictEqual([...readFileSync(join(b.root, 'attachments', 'photo.bin'))], [1, 2, 3, 0]);
    assert.strictEqual(readFileSync(join(b.root, 'notes.md'), 'utf8'), 'edited in the worktree\n');
    assert.deepStrictEqual(mirrorAttachments(a.root, a.root, blocks), []);
  } finally {
    a.cleanup();
    b.cleanup();
  }
});

test('history rows keep the attachment list, not the content', () => {
  const blocks = [
    { type: 'file' as const, id: 'f1', name: 'a.ts', path: 'src/a.ts', sizeBytes: 2048, source: 'project' as const },
    { type: 'file' as const, id: 'f2', name: 'p.png', path: 'attachments/p.png', sizeBytes: 3 * 1024 * 1024, source: 'upload' as const },
  ];
  assert.equal(attachmentNote([]), '');
  assert.equal(attachmentNote(blocks), '[Files the owner attached to this message, in the project folder:\n- src/a.ts (2.0 KB)\n- attachments/p.png (3.0 MB)\n]');
  assert.equal(withAttachmentNote('', blocks), attachmentNote(blocks));
  assert.equal(attachmentTitle(blocks), 'a.ts +1');
  assert.equal(attachmentTitle([blocks[0]]), 'a.ts');
  assert.equal(attachmentTitle([]), '');
  assert.deepEqual(attachmentBlocksOf([{ type: 'file', name: 'x', url: 'https://x' }, { type: 'tool_call' }, null, blocks[0]]), [blocks[0]]);

  const row = rowToChatMessage({ role: 'user', content: 'Review this', blocksJson: JSON.stringify(blocks) });
  assert.deepEqual(row, { role: 'user', content: `Review this\n\n${attachmentNote(blocks)}` });
  assert.deepEqual(rowToChatMessage({ role: 'user', content: 'No files', blocksJson: '[]' }), { role: 'user', content: 'No files' });
  assert.deepEqual(rowToChatMessage({ role: 'assistant', content: 'Done', blocksJson: JSON.stringify(blocks) }), { role: 'assistant', content: 'Done' });
});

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

interface Ctx { projectDb: Db; projectRoot: string; port: number; requests: { role: string; content: string }[][]; cleanup(): void }

/** Bridge on a real project folder with a mocked provider that records what the model was sent. */
async function start(t: test.TestContext): Promise<Ctx> {
  const globalDb = createTempDb('global');
  const projectDb = createTempDb('project');
  const { root: workspacesRoot, cleanup: removeRoot } = tempRoot();
  const projectManager = new ProjectManager(globalDb.db, { workspacesRoot });
  const project = projectManager.createProject({ name: 'Attach', type: 'git_repo' });
  mkdirSync(project.workspaceDir, { recursive: true });

  const previous = process.env.NVIDIA_API_KEY;
  process.env.NVIDIA_API_KEY = 'test-nvidia-key';
  t.after(() => { if (previous === undefined) delete process.env.NVIDIA_API_KEY; else process.env.NVIDIA_API_KEY = previous; });
  const requests: { role: string; content: string }[][] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (!String(url).includes('integrate.api.nvidia.com')) throw new TypeError('fetch failed: upstream unavailable');
    requests.push((JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] }).messages);
    return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Read it.' } }] })}\n\ndata: [DONE]\n\n`);
  });

  const port = await freePort();
  const bridge = new Bridge({
    port, router: new Router(), host: '127.0.0.1', token: TOKEN,
    projectDb: projectDb.db, globalDb: globalDb.db,
    usageManager: new UsageManager(globalDb.db),
    configManager: new DbConfigManager(globalDb.db),
    mcpManager: new McpManager(globalDb.db, new InMemorySecretStore()),
    approvalManager: new ApprovalManager(),
    projectManager,
    projectId: project.id,
  });
  bridge.start();
  await new Promise((r) => setTimeout(r, 50));
  return {
    projectDb: projectDb.db, projectRoot: project.workspaceDir, port, requests,
    cleanup() { bridge.stop(); projectManager.close(); projectDb.cleanup(); globalDb.cleanup(); removeRoot(); },
  };
}

async function connect(port: number): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { 'x-token': TOKEN } });
  await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  ws.send(JSON.stringify({ v: 1, id: 'h1', type: 'hello', ts: Date.now(), payload: { resumeFromSeq: 0 } }));
  await waitForFrame(ws, (e) => e.type === 'ready');
  return ws;
}

async function chat(ws: WebSocket, payload: Record<string, unknown>) {
  ws.send(JSON.stringify({ v: 1, id: `c-${Math.random()}`, type: 'chat.send', ts: Date.now(), payload: { agentId: AGENT_ID, ...payload } }));
  return waitForFrame<{ type: string; payload: Record<string, any> }>(ws, (e) => e.type === 'chat.done' || e.type === 'error');
}

test('chat.send with attachments: stored as file blocks, content is in the transcript once', async (t) => {
  const ctx = await start(t);
  const ws = await connect(ctx.port);
  try {
    writeFileSync(join(ctx.projectRoot, 'spec.md'), '# Spec\nShip on Thursday.\n');
    mkdirSync(join(ctx.projectRoot, 'attachments'));
    writeFileSync(join(ctx.projectRoot, 'attachments', 'shot.png'), Buffer.from([0x89, 0x50, 0, 0, 1]));

    const first = await chat(ws, { content: '', attachments: [{ path: 'spec.md' }, { path: 'attachments/shot.png', mimeType: 'image/png', source: 'upload' }] });
    assert.equal(first.type, 'chat.done');
    assert.equal(first.payload.status, 'completed');
    const sessionId = first.payload.sessionId as string;

    const stored = ctx.projectDb.query<{ content: string; blocks_json: string }>("SELECT content, blocks_json FROM messages WHERE role = 'user'")[0];
    assert.equal(stored.content, '', 'the stored text is the owner text only');
    const blocks = JSON.parse(stored.blocks_json) as { type: string; path: string; sizeBytes: number; source: string }[];
    assert.deepEqual(blocks.map((b) => [b.type, b.path, b.source]), [['file', 'spec.md', 'project'], ['file', 'attachments/shot.png', 'upload']]);
    assert.equal(ctx.projectDb.query<{ title: string }>('SELECT title FROM sessions')[0].title, 'spec.md +1');

    const sent = ctx.requests[0].at(-1)!;
    assert.equal(sent.role, 'user');
    assert.match(sent.content, /Attached file spec\.md[^\n]*\n```\n# Spec\nShip on Thursday\.\n```/);
    assert.match(sent.content, /- attachments\/shot\.png \(5 B\)/);

    const second = await chat(ws, { sessionId, content: 'And now?' });
    assert.equal(second.payload.status, 'completed');
    // R2: the transcript only grows, so the file content sent with the first turn stays where it was.
    const history = ctx.requests[1].filter((m) => m.role === 'user' && !m.content.includes('<environment>'));
    assert.equal(history.length, 3);
    assert.match(history[0].content, /^\[Files the owner attached to this message[^\n]*\n- spec\.md \(\d+ B\)\n- attachments\/shot\.png \(5 B\)\n\]$/);
    assert.equal(history[1].content, sent.content, 'the same bytes as in the turn it was sent in');
    assert.equal(ctx.requests[1].filter((m) => m.content.includes('Ship on Thursday')).length, 1, 'file content is in the transcript once');
    assert.equal(history[2].content, 'And now?');
  } finally {
    ws.close();
    ctx.cleanup();
  }
});

test('chat.send with a bad attachment fails the turn and stores nothing', async (t) => {
  const ctx = await start(t);
  const ws = await connect(ctx.port);
  try {
    const missing = await chat(ws, { content: 'look', attachments: [{ path: 'nope.txt' }] });
    assert.equal(missing.type, 'chat.done');
    assert.equal(missing.payload.status, 'failed');
    assert.equal(missing.payload.error.code, 'ATTACHMENT_NOT_FOUND');
    assert.equal(missing.payload.error.path, 'nope.txt');
    const outside = await chat(ws, { content: 'look', attachments: [{ path: '../../global.db' }] });
    assert.equal(outside.payload.error.code, 'INVALID_ATTACHMENT_PATH');
    assert.equal(ctx.projectDb.query('SELECT id FROM messages').length, 0);
    assert.equal(ctx.projectDb.query('SELECT id FROM sessions').length, 0);
    assert.equal(ctx.requests.length, 0);

    // Empty text is still refused when nothing is attached.
    const empty = await chat(ws, { content: '', attachments: [] });
    assert.equal(empty.type, 'error');
  } finally {
    ws.close();
    ctx.cleanup();
  }
});

test('uploads stay out of git: lists the upload folder in info/exclude once, for the repo and its worktrees', async () => {
    const { excludeUploadsFromGit, UPLOAD_DIR } = await import('../../src/chat/attachments.ts');
    const dir = mkdtempSync(join(tmpdir(), 'pa-upl-'));
    try {
      const repo = join(dir, 'repo');
      mkdirSync(join(repo, '.git', 'info'), { recursive: true });
      writeFileSync(join(repo, '.git', 'info', 'exclude'), '# existing');
      assert.strictEqual(UPLOAD_DIR, '.pocketagents/attachments');
      assert.ok(excludeUploadsFromGit(repo));
      assert.ok(excludeUploadsFromGit(repo));
      const text = readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8');
      assert.strictEqual(text.split('\n').filter((l) => l === '/.pocketagents/').length, 1);
      assert.ok(text.startsWith('# existing\n'));
      // A linked worktree points at the common dir.
      const wt = join(dir, 'wt');
      mkdirSync(join(repo, '.git', 'worktrees', 'wt'), { recursive: true });
      writeFileSync(join(repo, '.git', 'worktrees', 'wt', 'commondir'), '../..');
      mkdirSync(wt);
      writeFileSync(join(wt, '.git'), `gitdir: ${join(repo, '.git', 'worktrees', 'wt')}\n`);
      assert.ok(excludeUploadsFromGit(wt));
      assert.strictEqual(readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8'), text);
      // Not a repository: nothing written.
      mkdirSync(join(dir, 'plain'));
      assert.strictEqual(excludeUploadsFromGit(join(dir, 'plain')), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
