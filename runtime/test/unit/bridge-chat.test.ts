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
import { resolveApiKey } from '../../src/router/keys.ts';
import { McpManager, InMemorySecretStore } from '../../src/mcp/index.ts';
import { createTempDb, waitForFrame } from '../helpers/test-utils.ts';

const TOKEN = 'chat-test-token';
const AGENT_ID = 'agent-1';
const PROJECT_ID = 'proj-chat';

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

interface ChatBridgeCtx {
  bridge: Bridge;
  projectDb: Db;
  globalDb: Db;
  port: number;
  cleanup(): void;
}

async function startChatBridge(router?: Router): Promise<ChatBridgeCtx> {
  const projectDb = createTempDb('project');
  const globalDb = createTempDb('global');
  const approvalManager = new ApprovalManager();
  const usageManager = new UsageManager(globalDb.db);
  const port = await freePort();
  const bridge = new Bridge({
    port,
    router,
    host: '127.0.0.1',
    token: TOKEN,
    projectDb: projectDb.db,
    globalDb: globalDb.db,
    usageManager,
    configManager: new DbConfigManager(globalDb.db),
    mcpManager: new McpManager(globalDb.db, new InMemorySecretStore()),
    approvalManager,
    projectId: PROJECT_ID,
  });
  bridge.start();
  await new Promise((r) => setTimeout(r, 50));
  return {
    bridge,
    projectDb: projectDb.db,
    globalDb: globalDb.db,
    port,
    cleanup() {
      bridge.stop();
      projectDb.cleanup();
      globalDb.cleanup();
    },
  };
}

async function connectClient(port: number, token = TOKEN): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { 'x-token': token } });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  return ws;
}

async function hello(ws: WebSocket): Promise<void> {
  ws.send(JSON.stringify({ v: 1, id: 'h1', type: 'hello', ts: Date.now(), payload: { resumeFromSeq: 0 } }));
  await waitForFrame(ws, (e) => e.type === 'ready');
}

test('unit: chat.send streams chat.delta chunks and terminates with chat.done', async () => {
  const ctx = await startChatBridge();
  try {
    const ws = await connectClient(ctx.port);
    const received: any[] = [];
    ws.on('message', (data) => {
      try { received.push(JSON.parse(data.toString())); } catch { /* ignore */ }
    });
    await hello(ws);

    const content = 'The quick brown fox jumps over the lazy dog.';
    ws.send(
      JSON.stringify({
        v: 1,
        id: 'send-1',
        type: 'chat.send',
        ts: Date.now(),
        payload: { agentId: AGENT_ID, content },
      }),
    );

    const done = await waitForFrame(ws, (e) => e.type === 'chat.done');
    assert.equal(done.type, 'chat.done');
    assert.equal(done.payload.status, 'completed');
    assert.ok(typeof done.payload.messageId === 'string' && done.payload.messageId.length > 0);
    assert.deepEqual(done.payload.usage, {
      promptTokens: Math.ceil(content.length / 4),
      completionTokens: Math.ceil(content.length / 4),
      costUsd: 0,
      estimated: true,
    });

    const deltas = received.filter((e) => e.type === 'chat.delta');
    assert.ok(deltas.length > 1, `expected multiple chat.delta frames, got ${deltas.length}`);
    const lastDelta = deltas[deltas.length - 1];
    assert.equal(lastDelta.payload.done, true);
    const streamed = deltas.map((e) => e.payload.delta).join('');
    assert.equal(streamed, content);

    // Durable persistence: user + assistant messages in the project database.
    const messages = ctx.projectDb.query<{ role: string; content: string }>(
      'SELECT role, content FROM messages ORDER BY seq',
    );
    assert.equal(messages.length, 2);
    assert.equal(messages[0].role, 'user');
    assert.equal(messages[0].content, content);
    assert.equal(messages[1].role, 'assistant');
    assert.equal(messages[1].content, content);

    // Usage row committed with purpose 'chat' in the global database.
    const usageRows = ctx.globalDb.query<{ purpose: string }>(
      "SELECT purpose FROM usage WHERE purpose = 'chat'",
    );
    assert.equal(usageRows.length, 1);
    assert.equal(usageRows[0].purpose, 'chat');
  } finally {
    ctx.cleanup();
  }
});

test('unit: chat.resync returns durable message history from SQLite', async () => {
  const ctx = await startChatBridge();
  try {
    const sessionId = 'sess-resync-1';
    const now = Date.now();
    ctx.projectDb.run(
      'INSERT INTO sessions (id, project_id, agent_id, title, started_at, last_message_at) VALUES (?, ?, ?, ?, ?, ?)',
      sessionId,
      PROJECT_ID,
      AGENT_ID,
      'resync session',
      now,
      now,
    );
    ctx.projectDb.run(
      'INSERT INTO messages (id, session_id, role, content, blocks_json, tokens, ts, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      'msg-user-1', sessionId, 'user', 'find leads', '[]', 0, now, 1,
    );
    ctx.projectDb.run(
      'INSERT INTO messages (id, session_id, role, content, blocks_json, tokens, ts, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      'msg-assistant-1', sessionId, 'assistant', 'searching...', '[]', 0, now, 2,
    );

    const ws = await connectClient(ctx.port);
    await hello(ws);
    ws.send(
      JSON.stringify({
        v: 1,
        id: 'resync-1',
        type: 'chat.resync',
        ts: Date.now(),
        payload: { sessionId },
      }),
    );
    const history = await waitForFrame(ws, (e) => e.type === 'chat.history');
    assert.equal(history.type, 'chat.history');
    assert.equal(history.payload.sessionId, sessionId);
    assert.equal(history.payload.messages.length, 2);
    assert.deepEqual(history.payload.messages[0], {
      id: 'msg-user-1',
      role: 'user',
      content: 'find leads',
      blocksJson: '[]',
      ts: now,
    });
    assert.deepEqual(history.payload.messages[1], {
      id: 'msg-assistant-1',
      role: 'assistant',
      content: 'searching...',
      blocksJson: '[]',
      ts: now,
    });
  } finally {
    ctx.cleanup();
  }
});

test('unit: chat.resync on unknown session returns empty history and creates nothing', async () => {
  const ctx = await startChatBridge();
  try {
    const ws = await connectClient(ctx.port);
    await hello(ws);
    const received: any[] = [];
    ws.on('message', (data) => {
      try { received.push(JSON.parse(data.toString())); } catch { /* ignore */ }
    });
    ws.send(
      JSON.stringify({
        v: 1,
        id: 'resync-new',
        type: 'chat.resync',
        ts: Date.now(),
        payload: { sessionId: 'sess-brand-new' },
      }),
    );
    await new Promise((r) => setTimeout(r, 150));

    const types = received.map((e) => e.type);
    assert.ok(!types.includes('chat.created'), `resync must not create a session: ${JSON.stringify(types)}`);
    const history = received.find((e) => e.type === 'chat.history');
    assert.equal(history!.payload.sessionId, 'sess-brand-new');
    assert.equal(history!.payload.messages.length, 0);

    // No session row was written as a side effect.
    const rows = ctx.projectDb.query<{ id: string }>('SELECT id FROM sessions WHERE id = ?', 'sess-brand-new');
    assert.equal(rows.length, 0);
  } finally {
    ctx.cleanup();
  }
});

test('unit: chat.send with missing agentId or content returns 1004', async () => {
  const ctx = await startChatBridge();
  try {
    const ws = await connectClient(ctx.port);
    await hello(ws);

    ws.send(
      JSON.stringify({
        v: 1,
        id: 'send-bad-1',
        type: 'chat.send',
        ts: Date.now(),
        payload: { content: 'no agent' },
      }),
    );
    const err1 = await waitForFrame(ws, (e) => e.type === 'error' && e.payload.code === 1004);
    assert.equal(err1.payload.code, 1004);

    ws.send(
      JSON.stringify({
        v: 1,
        id: 'send-bad-2',
        type: 'chat.send',
        ts: Date.now(),
        payload: { agentId: AGENT_ID, content: '' },
      }),
    );
    const err2 = await waitForFrame(ws, (e) => e.type === 'error' && e.payload.code === 1004);
    assert.equal(err2.payload.code, 1004);
  } finally {
    ctx.cleanup();
  }
});

test('unit: out-of-band approval.request and approval.decide resolution', async (t) => {
  const ctx = await startChatBridge();
  try {
    const ws = await connectClient(ctx.port);
    await hello(ws);

    // requestApproval converts the absolute deadline to a TTL; keep both
    // wall-clock reads deterministic while retaining the exact deadline check.
    const now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const expiresAt = now + 1000 * 60 * 30;
    const approval = ctx.bridge.requestApproval({
      approvalId: 'app-chat-1',
      taskId: 'task-chat-1',
      runId: 'run-chat-1',
      kind: 'tool_call',
      toolName: 'web_search',
      summary: 'Search Acme Corp leads',
      payload: { query: 'acme' },
      expiresAt,
      policy: 'wake_and_ask',
      notify: true,
    });
    assert.equal(approval.approvalId, 'app-chat-1');
    assert.equal(approval.status, 'pending');

    // The bridge must broadcast an out-of-band approval.request to clients.
    const request = await waitForFrame(ws, (e) => e.type === 'approval.request');
    assert.equal(request.type, 'approval.request');
    assert.equal(request.payload.approvalId, 'app-chat-1');
    assert.equal(request.payload.summary, 'Search Acme Corp leads');
    assert.equal(request.payload.expiresAt, expiresAt);

    // The UI transmits approval.decide; the bridge resolves it durably and acks.
    ws.send(
      JSON.stringify({
        v: 1,
        id: 'decide-1',
        type: 'approval.decide',
        ts: Date.now(),
        payload: { approvalId: 'app-chat-1', decision: 'approve', eventId: 'ev-chat-1' },
      }),
    );
    const decided = await waitForFrame(ws, (e) => e.type === 'approval.decided');
    assert.equal(decided.type, 'approval.decided');
    assert.equal(decided.payload.approvalId, 'app-chat-1');
    assert.equal(decided.payload.status, 'approved');

    // A duplicate decision is an idempotent discard (already resolved).
    ws.send(
      JSON.stringify({
        v: 1,
        id: 'decide-2',
        type: 'approval.decide',
        ts: Date.now(),
        payload: { approvalId: 'app-chat-1', decision: 'reject', eventId: 'ev-chat-2' },
      }),
    );
    const decidedAgain = await waitForFrame(ws, (e) => e.type === 'approval.decided');
    assert.equal(decidedAgain.payload.status, 'approved');
  } finally {
    ctx.cleanup();
  }
});

for (const failure of ['fetch', 'reader', 'all'] as const) {
  test(`unit: chat transport ${failure} failures trip circuits and fall back`, async (t) => {
    const keys = ['GEMINI_API_KEY', 'GROQ_API_KEY', 'OPENROUTER_API_KEY'];
    const previous = keys.map((key) => process.env[key]);
    keys.forEach((key) => { process.env[key] = 'test-only-key'; });
    t.after(() => keys.forEach((key, i) => {
      if (previous[i] === undefined) delete process.env[key];
      else process.env[key] = previous[i];
    }));
    const calls: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      calls.push(url);
      if (calls.length === 1 || failure === 'all') {
        if (failure === 'reader') {
          return new Response(new ReadableStream({
            pull(controller) { controller.error(new Error('connection reset')); },
          }));
        }
        throw new TypeError('fetch failed: DNS/TLS/reset');
      }
      return new Response('data: {"choices":[{"delta":{"content":"fallback answer"}}]}\n\ndata: [DONE]\n\n');
    });
    const routerDb = createTempDb("global");
    const router = new Router({ db: routerDb.db, maxFailures: 1 });
    const ctx = await startChatBridge(router);
    try {
      const ws = await connectClient(ctx.port);
      await hello(ws);
      const donePromise = waitForFrame(ws, (e) => e.type === 'chat.done' || e.type === 'error');
      ws.send(JSON.stringify({ v: 1, id: 'transport', type: 'chat.send', ts: Date.now(),
        payload: { agentId: AGENT_ID, content: 'local answer' } }));
      const done = await donePromise;
      assert.equal(done.type, 'chat.done');
      assert.equal(done.payload.status, failure === 'all' ? 'failed' : 'completed');
      if (failure === 'all') {
        assert.equal(done.payload.error.code, 'MODEL_UNAVAILABLE');
        // The owner is told which provider failed and why, not only that nothing answered.
        assert.match(done.payload.error.message, /^No model answered \(opencode: Provider network failure; .*nvidia: no API key saved/);
      }
      // Model-group chain: opencode -> kilo -> gemini -> nvidia -> groq -> openrouter.
      // opencode/kilo/openrouter free-tier candidates (attempted without a key);
      // nvidia is skipped without a key (no HTTP attempt). Only the first
      // candidate fails, so kilo serves the answer; 'all' makes every call
      // fail -> explicit failure (5 fetch calls: opencode, kilo, gemini, groq, openrouter).
      const expectedCalls = failure === 'all' ? 5 : 2;
      assert.equal(calls.length, expectedCalls);
      assert.ok(calls[0].includes('opencode'));
      if (expectedCalls === 2) {
        assert.ok(calls[1].includes('kilo'));
      }
      // maxFailures: 1 -> the first failure trips the opencode circuit in both
      // failure modes; gemini stays healthy in fetch/reader (kilo serves).
      assert.equal(
        router.isHealthy('api_provider', 'opencode', 'nemotron-3.5-lightning-free'),
        false,
      );
      const rows = ctx.projectDb.query<{ content: string }>("SELECT content FROM messages WHERE role = 'assistant'");
      if (failure === 'all') assert.equal(rows.length, 0, 'never present the user message as an assistant answer');
      else assert.equal(rows[0].content, 'fallback answer');
      ws.close();
    } finally {
      ctx.cleanup();
      router.close();
      routerDb.cleanup();
    }
  });
}

test('unit: chat.send streams through model group using nvidia when only an nvidia key exists', async (t) => {
  const previous = process.env.NVIDIA_API_KEY;
  process.env.NVIDIA_API_KEY = 'test-nvidia-key';
  t.after(() => {
    if (previous === undefined) delete process.env.NVIDIA_API_KEY;
    else process.env.NVIDIA_API_KEY = previous;
  });
  const calls: { url: string; auth: string; model: string }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string };
    const auth = new Headers(init?.headers).get('Authorization') ?? '';
    calls.push({ url, auth, model: body.model });
    if (!url.includes('integrate.api.nvidia.com')) {
      throw new TypeError('fetch failed: upstream free tier unavailable');
    }
    return new Response('data: {"choices":[{"delta":{"content":"nvidia answer"}}]}\n\ndata: [DONE]\n\n');
  });
  const ctx = await startChatBridge(new Router());
  try {
    const ws = await connectClient(ctx.port);
    await hello(ws);
    ws.send(JSON.stringify({ v: 1, id: 'nvidia-1', type: 'chat.send', ts: Date.now(),
      payload: { agentId: AGENT_ID, content: 'real question' } }));
    const done = await waitForFrame(ws, (e) => e.type === 'chat.done' || e.type === 'error');
    assert.equal(done.type, 'chat.done');
    assert.equal(done.payload.status, 'completed');
    assert.equal(done.payload.degraded, false);

    // opencode and kilo free candidates were attempted and failed upstream;
    // gemini had no key (skipped without an HTTP attempt); nvidia streamed.
    assert.equal(calls.length, 3);
    assert.ok(calls[0].url.includes('opencode'));
    assert.ok(calls[1].url.includes('kilo'));
    assert.ok(calls[2].url.includes('integrate.api.nvidia.com'));
    assert.equal(calls[2].model, 'nvidia/nemotron-3.5-lightning-30b-a3b');
    assert.equal(calls[2].auth, 'Bearer test-nvidia-key');

    const rows = ctx.projectDb.query<{ content: string }>("SELECT content FROM messages WHERE role = 'assistant'");
    assert.equal(rows[0].content, 'nvidia answer');

    // Usage recorded against the provider that actually served the turn.
    const usageRows = ctx.globalDb.query<{ provider: string; model: string }>(
      "SELECT provider, model FROM usage WHERE purpose = 'chat'",
    );
    assert.equal(usageRows.length, 1);
    assert.equal(usageRows[0].provider, 'nvidia');
    assert.equal(usageRows[0].model, 'nvidia/nemotron-3.5-lightning-30b-a3b');
  } finally {
    ctx.cleanup();
  }
});

test('unit: explicit model_group route on chat.send selects the reasoning preset', async (t) => {
  const previous = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-gemini-key';
  t.after(() => {
    if (previous === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previous;
  });
  const bodies: { model: string }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string };
    bodies.push(body);
    if (!url.includes('generativelanguage')) {
      throw new TypeError('fetch failed: upstream free tier unavailable');
    }
    return new Response('data: {"choices":[{"delta":{"content":"reasoned answer"}}]}\n\ndata: [DONE]\n\n');
  });
  const ctx = await startChatBridge(new Router());
  try {
    const ws = await connectClient(ctx.port);
    await hello(ws);
    ws.send(JSON.stringify({ v: 1, id: 'route-1', type: 'chat.send', ts: Date.now(),
      payload: { agentId: AGENT_ID, content: 'think hard',
        route: { kind: 'model_group', group: '@reasoning' } } }));
    const done = await waitForFrame(ws, (e) => e.type === 'chat.done' || e.type === 'error');
    assert.equal(done.type, 'chat.done');
    assert.equal(done.payload.status, 'completed');

    // opencode/kilo free candidates fail upstream; @reasoning gemini preset.
    assert.ok(bodies.some((b) => b.model === 'gemini-pro-latest'));
    assert.ok(!bodies.some((b) => b.model === 'gemini-flash-latest'));
    const rows = ctx.projectDb.query<{ content: string }>("SELECT content FROM messages WHERE role = 'assistant'");
    assert.equal(rows[0].content, 'reasoned answer');
  } finally {
    ctx.cleanup();
  }
});

test('unit: agent modelGroup selects the canonical tier despite a legacy provider model override', async (t) => {
  const previous = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-gemini-key';
  t.after(() => {
    if (previous === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previous;
  });
  const bodies: { model: string }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string };
    bodies.push(body);
    if (!url.includes('generativelanguage')) {
      throw new TypeError('fetch failed: upstream free tier unavailable');
    }
    return new Response('data: {"choices":[{"delta":{"content":"mixed answer"}}]}\n\ndata: [DONE]\n\n');
  });
  const ctx = await startChatBridge(new Router());
  // Agent selects Pro; old arbitrary provider model overrides are retained but ignored.
  ctx.globalDb.run(
    'INSERT OR IGNORE INTO projects (id, name, workspace_dir, created_at) VALUES (?, ?, \'\', ?)',
    PROJECT_ID,
    'chat-test-project',
    Date.now(),
  );
  ctx.globalDb.run(
    "INSERT OR REPLACE INTO agents (id, project_id, name, description, instructions, config_json, approval_mode, enabled, created_at, updated_at) VALUES (?, ?, ?, '', '', ?, 'ask_first', 1, ?, ?)",
    AGENT_ID,
    PROJECT_ID,
    'Configured Agent',
    JSON.stringify({ modelGroup: '@reasoning' }),
    Date.now(),
    Date.now(),
  );
  ctx.globalDb.run(
    'INSERT OR REPLACE INTO app_config (key, value_json, updated_at) VALUES (?, ?, ?)',
    'provider.gemini.model',
    JSON.stringify({ model: 'gemini-1.5-pro-latest' }),
    Date.now(),
  );
  try {
    const ws = await connectClient(ctx.port);
    await hello(ws);
    ws.send(JSON.stringify({ v: 1, id: 'route-2', type: 'chat.send', ts: Date.now(),
      payload: { agentId: AGENT_ID, content: 'steer me' } }));
    const done = await waitForFrame(ws, (e) => e.type === 'chat.done' || e.type === 'error');
    assert.equal(done.type, 'chat.done');
    assert.equal(done.payload.status, 'completed');
    assert.ok(bodies.some((b) => b.model === 'gemini-pro-latest'));
    assert.ok(bodies.every((b) => b.model !== 'gemini-1.5-pro-latest'));
    const rows = ctx.projectDb.query<{ content: string }>("SELECT content FROM messages WHERE role = 'assistant'");
    assert.equal(rows[0].content, 'mixed answer');
  } finally {
    ctx.cleanup();
  }
});

test('unit: keys.status exposes canonical defaults and ignores legacy arbitrary model IDs', async () => {
  const ctx = await startChatBridge();
  try {
    const ws = await connectClient(ctx.port);
    await hello(ws);
    for (const value of [{ model: 'custom-model' }, 'custom-model', null, {}]) {
      ctx.globalDb.run(
        'INSERT OR REPLACE INTO app_config (key, value_json, updated_at) VALUES (?, ?, ?)',
        'provider.nvidia.model', JSON.stringify(value), Date.now(),
      );
      const reply = waitForFrame(ws, e => e.type === 'keys.status');
      ws.send(JSON.stringify({ v: 1, id: 'status-model', type: 'keys.status', ts: Date.now(), payload: {} }));
      const frame = await reply;
      const provider = frame.payload.providers.find((p: { provider: string }) => p.provider === 'nvidia');
      assert.equal(provider.model, null);
      assert.equal(provider.defaultModel, 'nvidia/nemotron-3.5-lightning-30b-a3b');
    }
  } finally {
    ctx.cleanup();
  }
});

test('unit: chat.done reports the usage and cost the provider sent after the answer', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(
    'data: {"choices":[{"delta":{"content":"four"}}]}\n\n'
    + 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'
    + 'data: {"choices":[],"usage":{"prompt_tokens":812,"completion_tokens":3,"total_tokens":815,"cost":0.00021}}\n\n'
    + 'data: [DONE]\n\n'));
  const ctx = await startChatBridge(new Router());
  try {
    const ws = await connectClient(ctx.port);
    await hello(ws);
    const reply = waitForFrame(ws, e => e.type === 'chat.done');
    ws.send(JSON.stringify({ v: 1, id: 'real-usage', type: 'chat.send', ts: Date.now(), payload: { agentId: AGENT_ID, content: '2+2?' } }));
    const frame = await reply;
    assert.equal(frame.payload.status, 'completed');
    assert.deepEqual(frame.payload.usage, { promptTokens: 812, completionTokens: 3, costUsd: 0.00021, estimated: false });
  } finally {
    ctx.cleanup();
  }
});

test('unit: a second send to a chat that is still answering is refused and stores nothing', async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    await gate;
    return new Response('data: {"choices":[{"delta":{"content":"first answer"}}]}\n\ndata: [DONE]\n\n');
  });
  const ctx = await startChatBridge(new Router());
  try {
    const ws = await connectClient(ctx.port);
    await hello(ws);
    const send = (id: string, content: string, extra: Record<string, unknown> = {}) => ws.send(JSON.stringify({
      v: 1, id, type: 'chat.send', ts: Date.now(), payload: { agentId: AGENT_ID, sessionId: 'busy-chat', content, ...extra } }));
    const userRows = () => ctx.projectDb.query<{ content: string }>("SELECT content FROM messages WHERE session_id = 'busy-chat' AND role = 'user' ORDER BY seq").map((r) => r.content);

    send('first', 'first question');
    await waitForFrame(ws, (e) => e.type === 'chat.created');
    const refused = waitForFrame(ws, (e) => e.type === 'chat.done');
    send('second', 'second question');
    const frame = await refused;
    assert.equal(frame.payload.status, 'failed');
    assert.equal(frame.payload.sessionId, 'busy-chat');
    assert.equal(frame.payload.error.code, 'TURN_IN_PROGRESS');
    assert.equal(frame.payload.error.active, true);
    assert.match(frame.payload.error.message, /still working on your previous message/);
    assert.deepEqual(userRows(), ['first question'], 'the refused message is not stored');

    const refusedContinue = waitForFrame(ws, (e) => e.type === 'chat.done');
    send('third', '', { continue: true });
    assert.equal((await refusedContinue).payload.error.code, 'TURN_IN_PROGRESS');

    const finished = waitForFrame(ws, (e) => e.type === 'chat.done' && e.payload.status === 'completed');
    release();
    await finished;
    assert.equal(fetch.mock.callCount(), 1, 'only the first turn reached a model');

    // The chat is free again once the turn ends.
    const next = waitForFrame(ws, (e) => e.type === 'chat.done' && e.payload.status === 'completed');
    send('fourth', 'second question');
    await next;
    assert.deepEqual(userRows(), ['first question', 'second question']);
  } finally {
    release();
    ctx.cleanup();
  }
});

test('unit: a failed partial provider stream is persisted but reported failed without fallback', async (t) => {
  let reads = 0;
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    pull(controller) {
      if (reads++ === 0) controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial answer"}}]}\n\n'));
      else controller.error(new TypeError('upstream disconnected'));
    },
  })));
  const router = new Router();
  const ctx = await startChatBridge(router);
  try {
    const ws = await connectClient(ctx.port);
    await hello(ws);
    const reply = waitForFrame(ws, e => e.type === 'chat.done');
    ws.send(JSON.stringify({ v: 1, id: 'partial-stream', type: 'chat.send', ts: Date.now(), payload: { agentId: AGENT_ID, content: 'question' } }));
    const frame = await reply;
    assert.equal(frame.payload.status, 'failed');
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(ctx.projectDb.query<{ content: string }>("SELECT content FROM messages WHERE role = 'assistant'")[0].content, 'partial answer');
    // One dropped stream counts against the route; it takes repeated failures to pause it.
    assert.equal(router.getCircuitState('api_provider', 'opencode', 'nemotron-3.5-lightning-free').failCount, 1);
    assert.equal(router.isHealthy('api_provider', 'opencode', 'nemotron-3.5-lightning-free'), true);
  } finally {
    ctx.cleanup();
  }
});

test('unit: chat retains Groq as a keyed fallback when earlier gateways fail', async (t) => {
  const previous = process.env.GROQ_API_KEY;
  process.env.GROQ_API_KEY = 'test-groq-key';
  t.after(() => {
    if (previous === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = previous;
  });
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (!url.includes('api.groq.com')) return new Response('', { status: 503 });
    return new Response('data: {"choices":[{"delta":{"content":"groq answer"}}]}\n\ndata: [DONE]\n\n');
  });
  const ctx = await startChatBridge(new Router());
  try {
    const ws = await connectClient(ctx.port);
    await hello(ws);
    const reply = waitForFrame(ws, e => e.type === 'chat.done');
    ws.send(JSON.stringify({ v: 1, id: 'groq-fallback', type: 'chat.send', ts: Date.now(), payload: { agentId: AGENT_ID, content: 'question' } }));
    assert.equal((await reply).payload.degraded, false);
    const usage = ctx.globalDb.query<{ provider: string }>("SELECT provider FROM usage WHERE purpose = 'chat'");
    assert.equal(usage[0].provider, 'groq');
  } finally {
    ctx.cleanup();
  }
});

test('unit: key validation accepts a thinking model that spends its budget on reasoning', async (t) => {
  t.mock.method(globalThis, 'fetch', async () =>
    new Response('data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n'));
  const ctx = await startChatBridge();
  try {
    const ws = await connectClient(ctx.port);
    await hello(ws);
    const reply = waitForFrame(ws, e => e.type === 'keys.tested');
    ws.send(JSON.stringify({ v: 1, id: 'key-think', type: 'keys.test', ts: Date.now(), payload: { provider: 'gemini', apiKey: 'test-key' } }));
    assert.equal((await reply).payload.ok, true);
  } finally {
    ctx.cleanup();
  }
});

test('unit: key validation caps the provider output budget', async (t) => {
  let maxTokens: unknown;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    maxTokens = JSON.parse(String(init?.body)).max_tokens;
    return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
  });
  const ctx = await startChatBridge();
  try {
    const ws = await connectClient(ctx.port);
    await hello(ws);
    const reply = waitForFrame(ws, e => e.type === 'keys.tested');
    ws.send(JSON.stringify({ v: 1, id: 'key-probe', type: 'keys.test', ts: Date.now(), payload: { provider: 'nvidia', apiKey: 'test-key' } }));
    assert.equal((await reply).payload.ok, true);
    assert.equal(maxTokens, 256);
  } finally {
    ctx.cleanup();
  }
});

test('unit: saving corrected credentials immediately clears the failed provider circuit', async () => {
  const router = new Router();
  const ctx = await startChatBridge(router);
  try {
    router.recordFailure('api_provider', 'opencode', 'nemotron-3.5-lightning-free', true);
    const ws = await connectClient(ctx.port);
    await hello(ws);
    const reply = waitForFrame(ws, e => e.type === 'secrets.set');
    ws.send(JSON.stringify({ v: 1, id: 'save-key', type: 'secrets.set', ts: Date.now(), payload: { name: 'opencode_api_key', value: 'test-key' } }));
    assert.equal((await reply).payload.ok, true);
    assert.equal(router.isHealthy('api_provider', 'opencode', 'nemotron-3.5-lightning-free'), true);
  } finally {
    ctx.cleanup();
  }
});

test('unit: every built-in agent uses its saved tier and persona, with isolated session history', async t => {
  const { seedBuiltInAgents } = await import('../../src/agents/defaults.ts');
  const bodies: { model: string; messages: { role: string; content: string }[] }[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return new Response('data: {"choices":[{"delta":{"content":"real provider response"}}]}\n\ndata: [DONE]\n\n');
  });
  const router = new Router();
  const ctx = await startChatBridge(router);
  ctx.globalDb.run("INSERT INTO projects (id, name, workspace_dir, created_at) VALUES (?, 'Agent project', '', 1)", PROJECT_ID);
  seedBuiltInAgents(ctx.globalDb, PROJECT_ID);
  try {
    const ws = await connectClient(ctx.port);
    await hello(ws);
    const saved = waitForFrame(ws, e => e.type === 'agents.updated');
    ws.send(JSON.stringify({ v: 1, id: 'save-pro', type: 'agents.update', ts: Date.now(), payload: {
      agentId: 'agent-lead-gen', configJson: JSON.stringify({ modelGroup: 'Pro', avatar: 'keep-me' }),
    } }));
    assert.equal((await saved).payload.ok, true);
    assert.deepEqual(JSON.parse(ctx.globalDb.query<{ config_json: string }>("SELECT config_json FROM agents WHERE id = 'agent-lead-gen'")[0].config_json),
      { modelGroup: '@reasoning', avatar: 'keep-me' });
    for (const agent of ['agent-lead-gen', 'agent-research', 'agent-reviewer']) {
      const done = waitForFrame(ws, e => e.type === 'chat.done');
      ws.send(JSON.stringify({ v: 1, id: agent, type: 'chat.send', ts: Date.now(), payload: {
        agentId: agent, sessionId: `session-${agent}`, content: `Request for ${agent}`,
      } }));
      const completed = await done;
      assert.equal(completed.payload.status, 'completed');
      assert.equal(completed.payload.degraded, false);
      const body = bodies.at(-1)!;
      assert.equal(body.model, 'deepseek-v4.1-flash-free'); // All select Pro after lead's saved update.
      const instructions = ctx.globalDb.query<{ instructions: string }>('SELECT instructions FROM agents WHERE id = ?', agent)[0].instructions;
      assert.ok(body.messages.some(m => m.role === 'system' && m.content === instructions));
      assert.deepEqual(body.messages.filter(m => m.role === 'user' && !m.content.startsWith('[Runtime note]')).map(m => m.content), [`Request for ${agent}`]);
    }
    const fastDone = waitForFrame(ws, e => e.type === 'chat.done');
    ws.send(JSON.stringify({ v: 1, id: 'explicit-fast', type: 'chat.send', ts: Date.now(), payload: {
      agentId: 'agent-reviewer', sessionId: 'session-agent-reviewer', content: 'Now Fast', route: { kind: 'model_group', group: 'Fast' },
    } }));
    assert.equal((await fastDone).payload.status, 'completed');
    assert.equal(bodies.at(-1)!.model, 'nemotron-3.5-lightning-free');
  } finally { ctx.cleanup(); router.close(); }
});

test('unit: agents.update saves a trimmed description and rejects an overlong one', async () => {
  const { seedBuiltInAgents } = await import('../../src/agents/defaults.ts');
  const ctx = await startChatBridge();
  ctx.globalDb.run("INSERT INTO projects (id, name, workspace_dir, created_at) VALUES (?, 'Agent project', '', 1)", PROJECT_ID);
  seedBuiltInAgents(ctx.globalDb, PROJECT_ID);
  const description = () => ctx.globalDb.query<{ description: string }>("SELECT description FROM agents WHERE id = 'agent-lead-gen'")[0].description;
  try {
    const ws = await connectClient(ctx.port);
    await hello(ws);
    const saved = waitForFrame(ws, e => e.type === 'agents.updated');
    ws.send(JSON.stringify({ v: 1, id: 'desc', type: 'agents.update', ts: Date.now(), payload: { agentId: 'agent-lead-gen', description: '  Finds leads  ' } }));
    assert.equal((await saved).payload.ok, true);
    assert.equal(description(), 'Finds leads');
    const rejected = waitForFrame(ws, e => e.type === 'agents.updated');
    ws.send(JSON.stringify({ v: 1, id: 'desc-long', type: 'agents.update', ts: Date.now(), payload: { agentId: 'agent-lead-gen', description: 'x'.repeat(301) } }));
    assert.equal((await rejected).payload.reason, 'DESCRIPTION_TOO_LONG');
    assert.equal(description(), 'Finds leads');
  } finally { ctx.cleanup(); }
});

test('unit: invalid agent config and unknown agent updates fail without overwriting saved configuration', async () => {
  const ctx = await startChatBridge();
  ctx.globalDb.run("INSERT INTO projects (id, name, workspace_dir, created_at) VALUES (?, 'Agent project', '', 1)", PROJECT_ID);
  ctx.globalDb.run("INSERT INTO agents (id, project_id, name, instructions, config_json, created_at, updated_at) VALUES (?, ?, 'Agent', 'Persona', '{\"modelGroup\":\"@fast\"}', 1, 1)", AGENT_ID, PROJECT_ID);
  try {
    const ws = await connectClient(ctx.port); await hello(ws);
    for (const configJson of ['invalid', '[]', '{"modelGroup":"@unknown"}']) {
      const updated = waitForFrame(ws, e => e.type === 'agents.updated');
      ws.send(JSON.stringify({ v: 1, id: 'bad-config', type: 'agents.update', ts: Date.now(), payload: { agentId: AGENT_ID, configJson } }));
      assert.equal((await updated).payload.ok, false);
    }
    assert.equal(ctx.globalDb.query<{ config_json: string }>('SELECT config_json FROM agents')[0].config_json, '{"modelGroup":"@fast"}');
    const updated = waitForFrame(ws, e => e.type === 'agents.updated');
    ws.send(JSON.stringify({ v: 1, id: 'missing-agent', type: 'agents.update', ts: Date.now(), payload: { agentId: 'missing', name: 'Nope' } }));
    assert.equal((await updated).payload.reason, 'AGENT_NOT_FOUND');
  } finally { ctx.cleanup(); }
});

test('unit: a closed socket leaves the turn running; chat.cancel from a new socket aborts it without circuit penalty', async t => {
  let started!: () => void;
  const began = new Promise<void>(resolve => { started = resolve; });
  let cancelled = false;
  let onCancel!: () => void;
  const cancelledPromise = new Promise<void>(resolve => { onCancel = resolve; });
  const fetch = t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    started();
    return new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => { cancelled = true; onCancel(); reject(init.signal!.reason); }, { once: true });
    });
  });
  const router = new Router(); const ctx = await startChatBridge(router);
  try {
    const ws = await connectClient(ctx.port); await hello(ws);
    const created = waitForFrame(ws, e => e.type === 'chat.created');
    ws.send(JSON.stringify({ v: 1, id: 'cancel', type: 'chat.send', ts: Date.now(), payload: { agentId: AGENT_ID, content: 'Start' } }));
    const sessionId = (await created).payload.sessionId as string;
    await began;
    ws.close();
    await new Promise(r => setTimeout(r, 200));
    assert.equal(cancelled, false, 'closing the socket does not stop the turn (R2 TurnEngine)');
    const ws2 = await connectClient(ctx.port); await hello(ws2);
    const stopped = waitForFrame(ws2, e => e.type === 'chat.cancelled');
    ws2.send(JSON.stringify({ v: 1, id: 'stop', type: 'chat.cancel', ts: Date.now(), payload: { sessionId } }));
    assert.equal((await stopped).payload.ok, true);
    await cancelledPromise;
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(router.getCircuitState('api_provider', 'opencode', 'nemotron-3.5-lightning-free').failCount, 0);
    ws2.close();
  } finally { ctx.cleanup(); router.close(); }
});

test('unit: model group config protocol returns canonical catalog, validates writes, and rejects stale revisions', async () => {
  const { defaultModelGroupsConfig } = await import('../../src/config/model-groups.ts');
  const ctx = await startChatBridge();
  try {
    const ws = await connectClient(ctx.port); await hello(ws);
    const response = waitForFrame(ws, e => e.type === 'config.value');
    ws.send(JSON.stringify({ v: 1, id: 'groups-get', type: 'config.get', ts: Date.now(), payload: { key: 'model_groups' } }));
    const defaults = (await response).payload;
    assert.deepEqual(JSON.parse(defaults.value), defaultModelGroupsConfig());
    assert.equal(defaults.revision, 0);
    assert.deepEqual(defaults.catalog.groups.map((g: { label: string }) => g.label), ['Fast', 'Pro']);
    assert.equal(defaults.catalog.groups[0].candidates.length, 6);
    const config = defaultModelGroupsConfig(); config.groups['@fast'].order.reverse();
    for (const [value, expectedRevision, ok] of [[JSON.stringify(config), 0, true], ['{}', 1, false], [JSON.stringify(defaultModelGroupsConfig()), 0, false]] as const) {
      const result = waitForFrame(ws, e => e.type === 'config.set');
      ws.send(JSON.stringify({ v: 1, id: 'groups-set', type: 'config.set', ts: Date.now(), payload: { key: 'model_groups', value_json: value, expectedRevision } }));
      const saved = (await result).payload;
      assert.equal(saved.ok, ok);
      if (!ok) assert.ok(saved.error.code);
      assert.equal(ws.readyState, WebSocket.OPEN);
    }
    assert.deepEqual(JSON.parse(ctx.globalDb.query<{ value_json: string }>("SELECT value_json FROM app_config WHERE key = 'model_groups'")[0].value_json), config);
  } finally { ctx.cleanup(); }
});

test('unit: provider validation saves only a valid nonempty catalog-model response', async t => {
  const ctx = await startChatBridge();
  let valid = false;
  const models: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    models.push(JSON.parse(String(init.body)).model);
    return new Response(valid ? 'data: {"choices":[{"delta":{"content":"pong"}}]}\n\ndata: [DONE]\n\n' : 'data: [DONE]\n\n');
  });
  try {
    const ws = await connectClient(ctx.port); await hello(ws);
    for (const succeeds of [false, true]) {
      valid = succeeds;
      const response = waitForFrame(ws, e => e.type === 'keys.tested');
      ws.send(JSON.stringify({ v: 1, id: 'key-save', type: 'keys.test', ts: Date.now(), payload: { provider: 'gemini', apiKey: 'new-private-key', save: true } }));
      const saved = (await response).payload;
      assert.equal(saved.ok, succeeds);
      assert.equal(ctx.globalDb.query('SELECT name FROM secrets WHERE name = ?', 'gemini_api_key').length, 0, 'provider keys never enter SQLite');
      if (succeeds) assert.equal(resolveApiKey('gemini', ctx.globalDb), 'new-private-key');
      if (succeeds) assert.equal(saved.saved, true);
    }
    for (const payload of [
      { provider: 'unknown', apiKey: 'invalid-key', save: true },
      { provider: 'gemini', apiKey: 'invalid-key', model: 'caller-model', save: true },
      { provider: 'gemini', apiKey: '   ', save: true },
    ]) {
      const response = waitForFrame(ws, e => e.type === 'keys.tested');
      ws.send(JSON.stringify({ v: 1, id: 'invalid-key', type: 'keys.test', ts: Date.now(), payload }));
      assert.equal((await response).payload.ok, false);
    }
    assert.deepEqual(models, ['gemini-flash-latest', 'gemini-flash-latest']);
    assert.equal(resolveApiKey('gemini', ctx.globalDb), 'new-private-key');
  } finally { ctx.cleanup(); }
});

test('unit: saved provider order drives chat immediately using canonical catalog models', async t => {
  const { defaultModelGroupsConfig } = await import('../../src/config/model-groups.ts');
  const router = new Router(); const ctx = await startChatBridge(router);
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: unknown, init: RequestInit) => {
    calls.push(String(url));
    assert.equal(JSON.parse(String(init.body)).model, 'openrouter/free');
    return new Response('data: {"choices":[{"delta":{"content":"ordered answer"}}]}\n\ndata: [DONE]\n\n');
  });
  try {
    const config = defaultModelGroupsConfig(); config.groups['@fast'].order.reverse();
    new DbConfigManager(ctx.globalDb).setConfig('model_groups', JSON.stringify(config), 'settings');
    const ws = await connectClient(ctx.port); await hello(ws);
    const done = waitForFrame(ws, e => e.type === 'chat.done');
    ws.send(JSON.stringify({ v: 1, id: 'ordered-chat', type: 'chat.send', ts: Date.now(), payload: { agentId: AGENT_ID, content: 'Use saved order' } }));
    assert.equal((await done).payload.status, 'completed');
    assert.equal(calls.length, 1); assert.ok(calls[0].includes('openrouter'));
  } finally { ctx.cleanup(); router.close(); }
});

test('unit: keys.status flags ignored legacy rows only until native or environment credentials are present', async t => {
  const variables = ['GEMINI_API_KEY', 'OPENCODE_API_KEY'];
  const previous = variables.map(name => process.env[name]);
  variables.forEach(name => { delete process.env[name]; });
  t.after(() => variables.forEach((name, i) => {
    if (previous[i] === undefined) delete process.env[name]; else process.env[name] = previous[i];
  }));
  const ctx = await startChatBridge();
  const legacyBlob = '{"iv":"legacy-unused","tag":"legacy-unused","ct":"legacy-unused"}';
  for (const name of ['gemini_api_key', 'opencode_api_key']) {
    ctx.globalDb.run('INSERT INTO secrets (name, value_blob, updated_at) VALUES (?, ?, ?)', name, legacyBlob, 1);
  }
  try {
    const ws = await connectClient(ctx.port); await hello(ws);
    async function status() {
      const response = waitForFrame(ws, e => e.type === 'keys.status');
      ws.send(JSON.stringify({ v: 1, id: 'migration-status', type: 'keys.status', ts: Date.now(), payload: {} }));
      return (await response).payload.providers as { provider: string; configured: boolean; needsMigration: boolean }[];
    }
    const before = await status();
    for (const id of ['gemini', 'opencode']) {
      const provider = before.find(p => p.provider === id)!;
      assert.equal(provider.configured, false);
      assert.equal(provider.needsMigration, true);
    }
    assert.equal(before.find(p => p.provider === 'nvidia')!.needsMigration, false);
    assert.ok(!JSON.stringify(before).includes('legacy-unused'), 'status never returns stored ciphertext');
    const accepted = waitForFrame(ws, e => e.type === 'secrets.set');
    ws.send(JSON.stringify({ v: 1, id: 'native-bootstrap', type: 'secrets.set', ts: Date.now(), payload: { name: 'gemini_api_key', value: 'native-memory-only-key' } }));
    assert.equal((await accepted).payload.ok, true);
    process.env.OPENCODE_API_KEY = 'host-environment-key';
    const after = await status();
    for (const id of ['gemini', 'opencode']) {
      const provider = after.find(p => p.provider === id)!;
      assert.equal(provider.configured, true);
      assert.equal(provider.needsMigration, false);
    }
    const rows = ctx.globalDb.query<{ value_blob: string }>('SELECT value_blob FROM secrets');
    assert.equal(rows.length, 2);
    assert.ok(rows.every(row => row.value_blob === legacyBlob), 'legacy ciphertext remains untouched');
  } finally { ctx.cleanup(); }
});

test('unit: retry answers the last message again, replacing the old answer without a second copy of the message', async (t) => {
  let answer = 0;
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(
    `data: {"choices":[{"delta":{"content":"answer ${++answer}"}}]}\n\ndata: [DONE]\n\n`));
  const ctx = await startChatBridge(new Router());
  try {
    const ws = await connectClient(ctx.port);
    await hello(ws);
    const send = (id: string, content: string, extra: Record<string, unknown> = {}) => ws.send(JSON.stringify({
      v: 1, id, type: 'chat.send', ts: Date.now(), payload: { agentId: AGENT_ID, sessionId: 'retry-chat', content, ...extra } }));
    const rows = () => ctx.projectDb.query<{ role: string; content: string }>("SELECT role, content FROM messages WHERE session_id = 'retry-chat' ORDER BY seq")
      .map((r) => `${r.role}:${r.content}`);

    let done = waitForFrame(ws, (e) => e.type === 'chat.done' && e.payload.status === 'completed');
    send('q1', 'tell me a story');
    await done;
    assert.deepEqual(rows(), ['user:tell me a story', 'assistant:answer 1']);

    done = waitForFrame(ws, (e) => e.type === 'chat.done' && e.payload.status === 'completed');
    send('r1', 'tell me a story', { retry: true });
    await done;
    assert.deepEqual(rows(), ['user:tell me a story', 'assistant:answer 2']);
    assert.equal(fetch.mock.callCount(), 2);

    // Nothing to answer again in a chat that does not exist.
    const refused = waitForFrame(ws, (e) => e.type === 'error' || (e.type === 'chat.done' && e.payload.status === 'failed'));
    ws.send(JSON.stringify({ v: 1, id: 'r2', type: 'chat.send', ts: Date.now(), payload: { agentId: AGENT_ID, sessionId: 'no-such-chat', content: 'x', retry: true } }));
    await refused;
    assert.equal(ctx.projectDb.query("SELECT id FROM messages WHERE session_id = 'no-such-chat'").length, 0);
  } finally {
    ctx.cleanup();
  }
});
