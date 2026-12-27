import test from 'node:test';
import assert from 'node:assert';
import { WebSocket } from 'ws';
import net from 'node:net';
import type { Db } from '../../src/db/index.ts';
import { ApprovalManager } from '../../src/approval/index.ts';
import { UsageManager } from '../../src/usage/index.ts';
import { Router } from '../../src/router/index.ts';
import { Bridge } from '../../src/bridge/index.ts';
import { DbConfigManager } from '../../src/config/index.ts';
import { McpManager, InMemorySecretStore } from '../../src/mcp/index.ts';
import { provisionalTitle, cleanModelTitle, titleRequest } from '../../src/chat/session-title.ts';
import { createTempDb, waitForFrame } from '../helpers/test-utils.ts';

const TOKEN = 'title-test-token';
const AGENT_ID = 'agent-1';
const PROJECT_ID = 'proj-title';

test('provisionalTitle: a short name cut from the first message', () => {
  assert.equal(provisionalTitle('fix the login bug'), 'Fix the login bug');
  assert.equal(provisionalTitle('  Hi there,   can you review   my PR?  '), 'Can you review my PR?');
  assert.equal(provisionalTitle('hello'), 'Hello');
  assert.equal(provisionalTitle('## Plan\n\nsecond line'), 'Plan');
  assert.equal(provisionalTitle('```js\nconst a = 1;\n```\nwhy does **this** fail?'), 'Why does this fail?');
  assert.equal(provisionalTitle('read https://example.com/docs and [the guide](https://x.y/z)'), 'Read example.com/docs and the guide');
  assert.equal(provisionalTitle('Summarise the quarterly report. Then email it to the team.'), 'Summarise the quarterly report');
  const long = provisionalTitle('please refactor the authentication middleware so that tokens are refreshed before they expire');
  assert.ok(long.length <= 49, long);
  assert.ok(long.endsWith('…'));
  assert.ok(!long.includes('  '));
  assert.equal(long, 'Please refactor the authentication middleware so…');
  assert.equal(provisionalTitle('   \n  '), '');
  assert.equal(provisionalTitle('```\ncode only\n```'), '');
});

test('cleanModelTitle: one clean line, or null', () => {
  assert.equal(cleanModelTitle('Sourdough Starter Feeding'), 'Sourdough Starter Feeding');
  assert.equal(cleanModelTitle('Title: "Sourdough starter feeding."\n\nHope that helps!'), 'Sourdough starter feeding');
  assert.equal(cleanModelTitle('<think>the user asks about bread</think>\n**Bread Baking Basics**'), 'Bread Baking Basics');
  assert.equal(cleanModelTitle('“Corrección de errores de inicio”'), 'Corrección de errores de inicio');
  assert.equal(cleanModelTitle(''), null);
  assert.equal(cleanModelTitle('"..."'), null);
  assert.equal(cleanModelTitle('<think>never finished'), null);
  const long = cleanModelTitle('word '.repeat(40));
  assert.ok(long !== null && long.length <= 61 && long.endsWith('…'));
});

test('titleRequest: bounded input, title-only instruction', () => {
  const request = titleRequest('q'.repeat(5000), 'a'.repeat(5000));
  assert.equal(request.length, 2);
  assert.equal(request[0].role, 'system');
  assert.match(request[0].content, /title only/);
  assert.ok(request[1].content.length < 2500);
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

interface Ctx { projectDb: Db; globalDb: Db; port: number; cleanup(): void }

async function startBridge(sessionTitles: boolean): Promise<Ctx> {
  const projectDb = createTempDb('project');
  const globalDb = createTempDb('global');
  const port = await freePort();
  const bridge = new Bridge({
    port, router: new Router(), host: '127.0.0.1', token: TOKEN,
    projectDb: projectDb.db, globalDb: globalDb.db,
    usageManager: new UsageManager(globalDb.db),
    configManager: new DbConfigManager(globalDb.db),
    mcpManager: new McpManager(globalDb.db, new InMemorySecretStore()),
    approvalManager: new ApprovalManager(),
    projectId: PROJECT_ID,
    sessionTitles,
  });
  bridge.start();
  await new Promise((r) => setTimeout(r, 50));
  return { projectDb: projectDb.db, globalDb: globalDb.db, port, cleanup() { bridge.stop(); projectDb.cleanup(); globalDb.cleanup(); } };
}

async function connect(port: number): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { 'x-token': TOKEN } });
  await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  ws.send(JSON.stringify({ v: 1, id: 'h1', type: 'hello', ts: Date.now(), payload: { resumeFromSeq: 0 } }));
  await waitForFrame(ws, (e) => e.type === 'ready');
  return ws;
}

function sse(text: string): Response {
  return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`);
}

interface ModelMock { titleCalls: number; chatCalls: number; release: () => void }

/** Mocked provider: only NVIDIA answers. Chat turns get `answer`; a naming request gets `title` (after `release()` when gated). */
function mockModel(t: test.TestContext, options: { title: string | Error; gated?: boolean }): ModelMock {
  const previous = process.env.NVIDIA_API_KEY;
  process.env.NVIDIA_API_KEY = 'test-nvidia-key';
  t.after(() => { if (previous === undefined) delete process.env.NVIDIA_API_KEY; else process.env.NVIDIA_API_KEY = previous; });
  let open: () => void = () => {};
  const gate = options.gated ? new Promise<void>((resolve) => { open = resolve; }) : Promise.resolve();
  const state: ModelMock = { titleCalls: 0, chatCalls: 0, release: () => open() };
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (!String(url).includes('integrate.api.nvidia.com')) throw new TypeError('fetch failed: upstream unavailable');
    const body = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] };
    if (body.messages[0]?.content.startsWith('You name chats')) {
      state.titleCalls += 1;
      await gate;
      if (options.title instanceof Error) throw options.title;
      return sse(options.title);
    }
    state.chatCalls += 1;
    return sse('Feed it equal parts flour and water every day.');
  });
  return state;
}

function sessionRow(db: Db): { id: string; title: string; title_source: string | null } {
  return db.query<{ id: string; title: string; title_source: string | null }>('SELECT id, title, title_source FROM sessions')[0];
}

async function sendChat(ws: WebSocket, content: string, sessionId?: string): Promise<void> {
  ws.send(JSON.stringify({ v: 1, id: `c-${Math.random()}`, type: 'chat.send', ts: Date.now(), payload: { agentId: AGENT_ID, content, ...(sessionId ? { sessionId } : {}) } }));
  const done = await waitForFrame(ws, (e) => e.type === 'chat.done' || e.type === 'error');
  assert.equal(done.type, 'chat.done');
  assert.equal(done.payload.status, 'completed');
}

test('Bridge: a new chat is named from its first message, then by the model after the first answer', async (t) => {
  const model = mockModel(t, { title: 'Title: "Sourdough Starter Feeding."', gated: true });
  const ctx = await startBridge(true);
  try {
    const ws = await connect(ctx.port);
    const renamed = waitForFrame(ws, (e) => e.type === 'sessions.changed');
    await sendChat(ws, 'hi, how often should I feed my sourdough starter?');
    const before = sessionRow(ctx.projectDb);
    assert.equal(before.title, 'How often should I feed my sourdough starter?');
    assert.equal(before.title_source, 'auto');

    model.release();
    const frame = await renamed;
    assert.deepEqual(frame.payload, { projectId: PROJECT_ID, sessionIds: [before.id], change: 'renamed' });
    const after = sessionRow(ctx.projectDb);
    assert.equal(after.title, 'Sourdough Starter Feeding');
    assert.equal(after.title_source, 'model');
    assert.equal(model.titleCalls, 1);
    assert.equal(ctx.globalDb.query("SELECT 1 FROM usage_events WHERE purpose = 'summary'").length, 1);

    // Named once: later turns do not ask again.
    await sendChat(ws, 'and how warm should the kitchen be?', before.id);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(model.titleCalls, 1);
    assert.equal(sessionRow(ctx.projectDb).title, 'Sourdough Starter Feeding');
  } finally {
    ctx.cleanup();
  }
});

test('Bridge: a name the owner typed while the model was thinking is kept', async (t) => {
  const model = mockModel(t, { title: 'Sourdough Starter Feeding', gated: true });
  const ctx = await startBridge(true);
  try {
    const ws = await connect(ctx.port);
    await sendChat(ws, 'how often should I feed my sourdough starter?');
    const row = sessionRow(ctx.projectDb);
    for (let i = 0; i < 50 && model.titleCalls === 0; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(model.titleCalls, 1);
    ctx.projectDb.run("UPDATE sessions SET title = 'Bread notes', title_source = 'manual' WHERE id = ?", row.id);
    model.release();
    await new Promise((r) => setTimeout(r, 150));
    assert.deepEqual({ ...sessionRow(ctx.projectDb) }, { id: row.id, title: 'Bread notes', title_source: 'manual' });

    await sendChat(ws, 'thanks', row.id);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(model.titleCalls, 1);
  } finally {
    ctx.cleanup();
  }
});

test('Bridge: when the model cannot name the chat the first-message name stays, after at most two tries', async (t) => {
  const model = mockModel(t, { title: new TypeError('fetch failed') });
  const ctx = await startBridge(true);
  try {
    const ws = await connect(ctx.port);
    await sendChat(ws, 'plan a trip to Lisbon');
    const row = sessionRow(ctx.projectDb);
    for (const text of ['second', 'third', 'fourth']) await sendChat(ws, text, row.id);
    await new Promise((r) => setTimeout(r, 150));
    const after = sessionRow(ctx.projectDb);
    assert.equal(after.title, 'Plan a trip to Lisbon');
    assert.equal(after.title_source, 'auto');
    assert.ok(model.titleCalls >= 1);
    const attempts = ctx.globalDb.query("SELECT 1 FROM usage_events WHERE purpose = 'summary'").length;
    assert.ok(attempts <= 2, `asked ${attempts} times`);
  } finally {
    ctx.cleanup();
  }
});

test('Bridge: naming by the model is off unless enabled', async (t) => {
  const model = mockModel(t, { title: 'Should Not Be Used' });
  const ctx = await startBridge(false);
  try {
    const ws = await connect(ctx.port);
    await sendChat(ws, 'plan a trip to Lisbon');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(model.titleCalls, 0);
    const row = sessionRow(ctx.projectDb);
    assert.equal(row.title, 'Plan a trip to Lisbon');
    assert.equal(row.title_source, 'auto');
  } finally {
    ctx.cleanup();
  }
});
