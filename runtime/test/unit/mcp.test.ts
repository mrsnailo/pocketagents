import test from 'node:test';
import assert from 'node:assert';
import {
  McpManager,
  InMemorySecretStore,
  resolveEnvWithSecrets,
  type McpServerConfig,
  type McpToolDefinition,
} from '../../src/mcp/index.ts';
import { createTempDb, createTestBridge, waitForFrame } from '../helpers/test-utils.ts';
import { ToolGateway } from '../../src/tools/gateway.ts';
import { UsageManager } from '../../src/usage/index.ts';

function seedAgent(db: any, agentId = 'agent-mcp-1'): void {
  db.run(`INSERT OR IGNORE INTO projects (id, name, created_at) VALUES ('proj-mcp', 'MCP Project', ?)`, Date.now());
  db.run(
    `INSERT INTO agents (id, project_id, name, description, instructions, created_at, updated_at)
     VALUES (?, 'proj-mcp', 'MCP Agent', 'Desc', 'instructions', ?, ?)`,
    agentId,
    Date.now(),
    Date.now(),
  );
}

const TOOL_A: McpToolDefinition = { name: 'read_file', description: 'Read a file', inputSchema: { type: 'object' } };
const TOOL_B: McpToolDefinition = { name: 'write_file', description: 'Write a file', inputSchema: { type: 'object' } };

test('resolveEnvWithSecrets expands ${SECRET:name} placeholders', () => {
  const store = new InMemorySecretStore();
  store.setSecret('API_KEY', 'sk-secret-123');
  const env = resolveEnvWithSecrets(JSON.stringify({ API_KEY: '${SECRET:API_KEY}', BASE_URL: 'https://example.com' }), store);
  assert.equal(env.API_KEY, 'sk-secret-123');
  assert.equal(env.BASE_URL, 'https://example.com');
});

test('resolveEnvWithSecrets throws SECRET_NOT_FOUND for missing secret', () => {
  const store = new InMemorySecretStore();
  assert.throws(
    () => resolveEnvWithSecrets(JSON.stringify({ KEY: '${SECRET:MISSING}' }), store),
    /SECRET_NOT_FOUND:MISSING/,
  );
});

test('resolveEnvWithSecrets tolerates invalid JSON', () => {
  const store = new InMemorySecretStore();
  assert.throws(() => resolveEnvWithSecrets('not-json', store), /MCP_ENV_INVALID/);
});

test('resolveEnvWithSecrets passes through non-string env values', () => {
  const store = new InMemorySecretStore();
  const env = resolveEnvWithSecrets(JSON.stringify({ PORT: 8080, FLAG: true }), store);
  assert.equal(env.PORT, '8080');
  assert.equal(env.FLAG, 'true');
});

test('InMemorySecretStore set/get/has/delete round-trip', () => {
  const store = new InMemorySecretStore();
  assert.equal(store.hasSecret('x'), false);
  store.setSecret('x', 'v1');
  assert.equal(store.hasSecret('x'), true);
  assert.equal(store.getSecret('x'), 'v1');
  store.deleteSecret('x');
  assert.equal(store.hasSecret('x'), false);
  assert.equal(store.getSecret('x'), undefined);
});

test('McpManager upsertServer creates bundled server disabled by default', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new McpManager(db, new InMemorySecretStore());
    const r = mgr.upsertServer({ name: 'local-files', kind: 'bundled' });
    assert.ok(r.serverId);
    assert.equal(r.kind, 'bundled');
    assert.equal(r.transport, 'bundled_js');

    const servers = mgr.listServers();
    assert.equal(servers.length, 1);
    assert.equal(servers[0].enabled, false);
    assert.equal(servers[0].kind, 'bundled');
    assert.equal(servers[0].transport, 'bundled_js');
    assert.equal(servers[0].url, null);
  } finally {
    cleanup();
  }
});

test('McpManager upsertServer creates remote server with url', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new McpManager(db, new InMemorySecretStore());
    const r = mgr.upsertServer({ name: 'remote-http', kind: 'remote', transport: 'streamable_http', url: 'https://mcp.example.com/sse' });
    assert.equal(r.kind, 'remote');
    assert.equal(r.transport, 'streamable_http');
    const s = mgr.listServers()[0];
    assert.equal(s.url, 'https://mcp.example.com/sse');
    assert.equal(s.enabled, false);
  } finally {
    cleanup();
  }
});

test('McpManager upsertServer is idempotent when called repeatedly by name without id', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new McpManager(db, new InMemorySecretStore());
    const r1 = mgr.upsertServer({ name: 'web-search', kind: 'bundled', enabled: true });
    assert.ok(r1.serverId);

    // Re-upsert with same name (like on runtime restart) must not throw UNIQUE constraint error
    const r2 = mgr.upsertServer({ name: 'web-search', kind: 'bundled', enabled: true });
    assert.equal(r2.serverId, r1.serverId, 're-upsert with same name should retain the same serverId');

    const servers = mgr.listServers();
    assert.equal(servers.length, 1);
    assert.equal(servers[0].name, 'web-search');
  } finally {
    cleanup();
  }
});

test('McpManager listServers redacts secrets (write-only invariant)', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const store = new InMemorySecretStore();
    store.setSecret('API_KEY', 'sk-plaintext-must-not-leak');
    const mgr = new McpManager(db, store);
    mgr.setSecret('API_KEY', 'sk-plaintext-must-not-leak');
    mgr.upsertServer({
      name: 'remote',
      kind: 'remote',
      url: 'https://mcp.example.com',
      envJson: JSON.stringify({ API_KEY: '${SECRET:API_KEY}' }),
    });
    const servers = mgr.listServers();
    const cfg = servers[0].configJson;
    assert.ok(cfg.includes('${SECRET:API_KEY}'), 'placeholder should be retained');
    assert.ok(!cfg.includes('sk-plaintext-must-not-leak'), 'plaintext must not leak');
  } finally {
    cleanup();
  }
});

test('McpManager per-agent enablement filters listAgentMcp', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    seedAgent(db, 'agent-a');
    seedAgent(db, 'agent-b');
    const mgr = new McpManager(db, new InMemorySecretStore());
    const s1 = mgr.upsertServer({ name: 'srv-1', kind: 'bundled', enabled: true });
    const s2 = mgr.upsertServer({ name: 'srv-2', kind: 'bundled', enabled: true });

    mgr.enableServerForAgent('agent-a', s1.serverId);
    mgr.enableServerForAgent('agent-a', s2.serverId);
    mgr.enableServerForAgent('agent-b', s1.serverId);

    let a = mgr.listAgentMcp('agent-a');
    assert.equal(a.length, 2);
    assert.ok(a.some((s) => s.id === s1.serverId));
    assert.ok(a.some((s) => s.id === s2.serverId));

    let b = mgr.listAgentMcp('agent-b');
    assert.equal(b.length, 1);
    assert.equal(b[0].id, s1.serverId);

    mgr.disableServerForAgent('agent-a', s1.serverId);
    a = mgr.listAgentMcp('agent-a');
    assert.equal(a.length, 1);
    assert.equal(a[0].id, s2.serverId);
  } finally {
    cleanup();
  }
});

test('McpManager registerBundledServer + listToolsForAgent aggregates tools', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    seedAgent(db);
    const mgr = new McpManager(db, new InMemorySecretStore());
    const s = mgr.upsertServer({ name: 'local-files', kind: 'bundled', enabled: true });
    mgr.registerBundledServer('local-files', [TOOL_A, TOOL_B], async () => ({ ok: true }));
    mgr.enableServerForAgent('agent-mcp-1', s.serverId);

    const tools = await mgr.listToolsForAgent('agent-mcp-1');
    assert.equal(tools.length, 2);
    assert.ok(tools.some((t) => t.name === 'read_file'));
    assert.ok(tools.some((t) => t.name === 'write_file'));
  } finally {
    cleanup();
  }
});

test('McpManager listToolsForAgent excludes servers not attached to agent', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    seedAgent(db, 'agent-a');
    seedAgent(db, 'agent-b');
    const mgr = new McpManager(db, new InMemorySecretStore());
    const s = mgr.upsertServer({ name: 'local-files', kind: 'bundled', enabled: true });
    mgr.registerBundledServer('local-files', [TOOL_A], async () => ({ ok: true }));
    mgr.enableServerForAgent('agent-a', s.serverId);

    const toolsA = await mgr.listToolsForAgent('agent-a');
    assert.equal(toolsA.length, 1);
    const toolsB = await mgr.listToolsForAgent('agent-b');
    assert.equal(toolsB.length, 0);
  } finally {
    cleanup();
  }
});

test('McpManager callTool invokes bundled handler and returns result', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new McpManager(db, new InMemorySecretStore());
    const s = mgr.upsertServer({ name: 'echo', kind: 'bundled', enabled: true });
    mgr.registerBundledServer('echo', [TOOL_A], async (tool, args) => ({ echoed: args }));
    const result = await mgr.callTool(s.serverId, 'read_file', { path: '/tmp/x' });
    assert.equal(result.ok, true);
    assert.deepEqual(result.result, { echoed: { path: '/tmp/x' } });
  } finally {
    cleanup();
  }
});

test('McpManager callTool rejects disabled server', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new McpManager(db, new InMemorySecretStore());
    const s = mgr.upsertServer({ name: 'echo', kind: 'bundled', enabled: false });
    mgr.registerBundledServer('echo', [TOOL_A], async (tool, args) => ({ echoed: args }));
    const result = await mgr.callTool(s.serverId, 'read_file', { path: '/tmp/x' });
    assert.equal(result.ok, false);
    assert.equal(result.error, 'MCP_SERVER_DISABLED');
  } finally {
    cleanup();
  }
});

test('McpManager callTool returns error for unknown server', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new McpManager(db, new InMemorySecretStore());
    const result = await mgr.callTool('no-such-server', 'read_file', {});
    assert.equal(result.ok, false);
    assert.equal(result.error, 'MCP_SERVER_NOT_FOUND');
  } finally {
    cleanup();
  }
});

test('McpManager callTool returns error for unregistered bundled handler', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new McpManager(db, new InMemorySecretStore());
    const s = mgr.upsertServer({ name: 'echo', kind: 'bundled', enabled: true });
    // server exists but no handler registered
    const result = await mgr.callTool(s.serverId, 'read_file', {});
    assert.equal(result.ok, false);
    assert.equal(result.error, 'MCP_BUNDLED_NOT_REGISTERED');
  } finally {
    cleanup();
  }
});

test('McpManager callTool enforces timeout', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new McpManager(db, new InMemorySecretStore());
    const s = mgr.upsertServer({ name: 'slow', kind: 'bundled', enabled: true });
    mgr.registerBundledServer('slow', [TOOL_A], async () => {
      await new Promise((r) => setTimeout(r, 200));
      return { done: true };
    });
    const result = await mgr.callTool(s.serverId, 'read_file', {}, { timeoutMs: 50 });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'unknown');
    assert.equal(result.error, 'OUTCOME_UNKNOWN');
  } finally {
    cleanup();
  }
});

test('McpManager deleteServer removes server and agent linkages', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    seedAgent(db);
    const mgr = new McpManager(db, new InMemorySecretStore());
    const s = mgr.upsertServer({ name: 'tmp', kind: 'bundled', enabled: true });
    mgr.enableServerForAgent('agent-mcp-1', s.serverId);
    assert.equal(mgr.listAgentMcp('agent-mcp-1').length, 1);

    mgr.deleteServer(s.serverId);
    assert.equal(mgr.listServers().length, 0);
    assert.equal(mgr.listAgentMcp('agent-mcp-1').length, 0);
  } finally {
    cleanup();
  }
});

test('Bridge mcp.* protocol round-trips with write-only secrets', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const store = new InMemorySecretStore();
    const mcpManager = new McpManager(db, store);
    const bridge = await createTestBridge({ mcpManager });
    const ws = await bridge.connect('test-token');

    try {
      // mcp.list empty
      const listPromise = waitForFrame<{ payload: { servers: any[] } }>(ws, (f) => f.type === 'mcp.servers');
      ws.send(JSON.stringify({ v: 1, id: 'mcp-list-1', type: 'mcp.list', ts: Date.now(), payload: {} }));
      const listResult = await listPromise;
      assert.deepEqual(listResult.payload.servers, []);

      // secrets.set (write-only)
      const secretPromise = waitForFrame<{ payload: { ok: boolean; name: string } }>(ws, (f) => f.type === 'secrets.set');
      ws.send(JSON.stringify({
        v: 1, id: 'sec-1', type: 'secrets.set', ts: Date.now(),
        payload: { name: 'API_KEY', value: 'sk-secret-123' },
      }));
      await secretPromise;

      // mcp.upsert remote server referencing the secret
      const upsertPromise = waitForFrame<{ payload: { serverId: string; kind: string } }>(ws, (f) => f.type === 'mcp.server_upserted');
      ws.send(JSON.stringify({
        v: 1, id: 'mcp-upsert-1', type: 'mcp.upsert', ts: Date.now(),
        payload: {
          name: 'remote-http', kind: 'remote', transport: 'streamable_http',
          url: 'https://mcp.example.com/sse',
          envJson: JSON.stringify({ API_KEY: '${SECRET:API_KEY}' }),
        },
      }));
      const upsertResult = await upsertPromise;
      assert.ok(upsertResult.payload.serverId);

      // mcp.list now returns server with placeholder retained (write-only)
      const list2Promise = waitForFrame<{ payload: { servers: any[] } }>(ws, (f) => f.type === 'mcp.servers');
      ws.send(JSON.stringify({ v: 1, id: 'mcp-list-2', type: 'mcp.list', ts: Date.now(), payload: {} }));
      const list2Result = await list2Promise;
      assert.equal(list2Result.payload.servers.length, 1);
      const cfg = list2Result.payload.servers[0].configJson;
      assert.ok(cfg.includes('${SECRET:API_KEY}'));
      assert.ok(!cfg.includes('sk-secret-123'));
    } finally {
      ws.close();
      bridge.stop();
    }
  } finally {
    cleanup();
  }
});

test('Bridge mcp.call_tool fails closed when toolGateway is absent', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mcpManager = new McpManager(db, new InMemorySecretStore());
    const bridge = await createTestBridge({ mcpManager });
    const ws = await bridge.connect('test-token');

    try {
      const s = mcpManager.upsertServer({ name: 'echo', kind: 'bundled', enabled: true });
      const callPromise = waitForFrame<{ payload: { ok: boolean; error?: string } }>(
        ws,
        (f) => f.type === 'mcp.tool_result',
      );
      ws.send(JSON.stringify({
        v: 1, id: 'mcp-call-no-gw', type: 'mcp.call_tool', ts: Date.now(),
        payload: { serverId: s.serverId, tool: 'read_file', args: {} },
      }));
      const callResult = await callPromise;
      assert.equal(callResult.payload.ok, false);
      assert.equal(callResult.payload.error, 'TOOL_GATEWAY_UNAVAILABLE');
    } finally {
      ws.close();
      bridge.stop();
    }
  } finally {
    cleanup();
  }
});

test('Bridge mcp.call_tool round-trips against bundled server', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mcpManager = new McpManager(db, new InMemorySecretStore());
    const usageManager = new UsageManager(db);
    const toolGateway = new ToolGateway({ db, mcpManager, usageManager });
    const bridge = await createTestBridge({ mcpManager, toolGateway });
    const ws = await bridge.connect('test-token');

    try {
      const s = mcpManager.upsertServer({ name: 'echo', kind: 'bundled', enabled: true });
      mcpManager.registerBundledServer('echo', [TOOL_A], async (tool, args) => ({ reversed: String(args.text).split('').reverse().join('') }));
      toolGateway.registerTool(s.serverId, 'read_file', { sideEffecting: false, mutatesProject: false });

      const callPromise = waitForFrame<{ payload: { ok: boolean; result?: unknown; error?: string } }>(
        ws,
        (f) => f.type === 'mcp.tool_result',
      );
      ws.send(JSON.stringify({
        v: 1, id: 'mcp-call-1', type: 'mcp.call_tool', ts: Date.now(),
        payload: { serverId: s.serverId, tool: 'read_file', args: { text: 'hello' } },
      }));
      const callResult = await callPromise;
      assert.equal(callResult.payload.ok, true);
      assert.deepEqual(callResult.payload.result, { reversed: 'olleh' });
    } finally {
      ws.close();
      bridge.stop();
    }
  } finally {
    cleanup();
  }
});

test('McpManager callTool propagates caller cancellation as OUTCOME_UNKNOWN', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new McpManager(db, new InMemorySecretStore());
    const s = mgr.upsertServer({ name: 'hang', kind: 'bundled', enabled: true });
    // Handler accepts the signal but does not abort on it, so effects are
    // uncertain when the caller cancels -> OUTCOME_UNKNOWN, never 'failed'.
    mgr.registerBundledServer('hang', [TOOL_A], async (_tool, _args, _signal) => {
      await new Promise((resolve) => setTimeout(resolve, 5000));
      return { done: true };
    });
    const controller = new AbortController();
    const promise = mgr.callTool(s.serverId, 'read_file', {}, { signal: controller.signal, timeoutMs: 30_000 });
    setTimeout(() => controller.abort(), 50);
    const result = await promise;
    assert.equal(result.ok, false);
    assert.equal(result.status, 'unknown');
    assert.equal(result.error, 'OUTCOME_UNKNOWN');
  } finally {
    cleanup();
  }
});

test('McpManager callTool passes the signal through to bundled handlers', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new McpManager(db, new InMemorySecretStore());
    const s = mgr.upsertServer({ name: 'sig', kind: 'bundled', enabled: true });
    let seenSignal = false;
    mgr.registerBundledServer('sig', [TOOL_A], async (_tool, _args, { signal }) => {
      seenSignal = typeof signal?.aborted === 'boolean';
      return { signalReceived: seenSignal };
    });
    const controller = new AbortController();
    const result = await mgr.callTool(s.serverId, 'read_file', {}, { signal: controller.signal });
    assert.equal(result.ok, true);
    assert.equal(result.status, 'ok');
    assert.equal(seenSignal, true);
    assert.equal(controller.signal.aborted, false);
  } finally {
    cleanup();
  }
});
