import test from 'node:test';
import assert from 'node:assert';
import { ToolGateway } from '../../src/tools/gateway.ts';
import { McpManager } from '../../src/mcp/index.ts';
import { UsageManager } from '../../src/usage/index.ts';
import { ApprovalManager } from '../../src/approval/index.ts';
import { DbConfigManager } from '../../src/config/index.ts';
import { createTempDb, createTestBridge, waitForFrame } from '../helpers/test-utils.ts';

const TOOL_READ: any = { name: 'read_file', description: 'Read a file from disk', inputSchema: { type: 'object' } };
const TOOL_WRITE: any = { name: 'write_file', description: 'Write a file to disk', inputSchema: { type: 'object' } };
const TOOL_SEARCH: any = { name: 'web_search', description: 'Search the web for information', inputSchema: { type: 'object' } };

function seedGatewayDb(db: any): { agentId: string; serverId: string } {
  const now = Date.now();
  db.run(`INSERT OR IGNORE INTO projects (id, name, created_at) VALUES ('proj-tg', 'TG Project', ?)`, now);
  const agentId = 'agent-tg-1';
  db.run(
    `INSERT INTO agents (id, project_id, name, description, instructions, created_at, updated_at)
     VALUES (?, 'proj-tg', 'TG Agent', 'Desc', 'instructions', ?, ?)`,
    agentId, now, now,
  );
  return { agentId, serverId: '' };
}

function makeGateway(db: any, costCeilingUsd?: number) {
  const mcpManager = new McpManager(db, { setSecret: () => {}, getSecret: () => undefined, hasSecret: () => false, deleteSecret: () => {} } as any);
  const usageManager = new UsageManager(db);
  const gateway = new ToolGateway({ db, mcpManager, usageManager, costCeilingUsd });
  return { gateway, mcpManager, usageManager };
}

async function registerBundled(mcpManager: any, name: string, tools: any[], handler: any) {
  mcpManager.registerBundledServer(name, tools, handler);
}

test('ToolGateway: searchTools returns all tools for an agent', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const { agentId } = seedGatewayDb(db);
    const { gateway, mcpManager } = makeGateway(db);
    const s = mcpManager.upsertServer({ name: 'local', kind: 'bundled', enabled: true });
    registerBundled(mcpManager, 'local', [TOOL_READ, TOOL_WRITE], async () => ({ ok: true }));
    mcpManager.enableServerForAgent(agentId, s.serverId);

    const result = await gateway.searchTools(agentId);
    assert.equal(result.tools.length, 2);
    assert.ok(result.tools.some((t) => t.name === 'read_file'));
    assert.ok(result.tools.some((t) => t.name === 'write_file'));
  } finally {
    cleanup();
  }
});

test('ToolGateway: searchTools filters by query matching name or description', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const { agentId } = seedGatewayDb(db);
    const { gateway, mcpManager } = makeGateway(db);
    const s = mcpManager.upsertServer({ name: 'local', kind: 'bundled', enabled: true });
    registerBundled(mcpManager, 'local', [TOOL_READ, TOOL_SEARCH], async () => ({ ok: true }));
    mcpManager.enableServerForAgent(agentId, s.serverId);

    const byName = await gateway.searchTools(agentId, 'read');
    assert.equal(byName.tools.length, 1);
    assert.equal(byName.tools[0].name, 'read_file');

    const byDesc = await gateway.searchTools(agentId, 'web');
    assert.equal(byDesc.tools.length, 1);
    assert.equal(byDesc.tools[0].name, 'web_search');

    const none = await gateway.searchTools(agentId, 'nonexistent');
    assert.equal(none.tools.length, 0);
  } finally {
    cleanup();
  }
});

test('ToolGateway: callTool enforces per-call cost ceiling (rejects above ceiling)', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const { agentId } = seedGatewayDb(db);
    const { gateway, mcpManager } = makeGateway(db, 0.01); // $0.01 ceiling
    const s = mcpManager.upsertServer({ name: 'local', kind: 'bundled', enabled: true });
    registerBundled(mcpManager, 'local', [TOOL_READ], async () => ({ ok: true }));
    mcpManager.enableServerForAgent(agentId, s.serverId);

    // Above ceiling -> rejected without execution
    const over = await gateway.callTool(agentId, s.serverId, 'read_file', {}, { costUsd: 0.05 });
    assert.equal(over.ok, false);
    assert.equal(over.error, 'TOOL_COST_CEILING_EXCEEDED');

    // At ceiling -> allowed (not strictly greater)
    const at = await gateway.callTool(agentId, s.serverId, 'read_file', {}, { costUsd: 0.01 });
    assert.equal(at.ok, true);

    // Below ceiling -> allowed
    const under = await gateway.callTool(agentId, s.serverId, 'read_file', {}, { costUsd: 0.005 });
    assert.equal(under.ok, true);
    assert.deepEqual(under.result, { ok: true });
  } finally {
    cleanup();
  }
});

test('ToolGateway: callTool enforces daily cost cap (rejects when projection exceeds limit)', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const { agentId } = seedGatewayDb(db);
    const now = Date.now();
    // $0.05 daily limit = 50000 micros
    db.run(`INSERT INTO budgets (id, scope, scope_id, kind, limit_value, updated_at) VALUES ('b1','project','proj-tg','cost_day', 50000, ?)`, now);
    // Pre-spend $0.04 today
    db.run(
      `INSERT INTO usage (day, route_kind, provider, model, purpose, tokens_in, tokens_out, requests, cost_usd_micros, project_id, agent_id)
       VALUES (?, 'api_provider', 'mcp', 'srv', 'job', 0, 0, 1, 40000, '', '')`,
      new Date().toISOString().slice(0, 10),
    );

    const { gateway, mcpManager } = makeGateway(db);
    const s = mcpManager.upsertServer({ name: 'local', kind: 'bundled', enabled: true });
    registerBundled(mcpManager, 'local', [TOOL_READ], async () => ({ ok: true }));
    mcpManager.enableServerForAgent(agentId, s.serverId);

    // $0.04 spent + $0.02 call = $0.06 > $0.05 cap -> rejected
    const over = await gateway.callTool(agentId, s.serverId, 'read_file', {}, { costUsd: 0.02 });
    assert.equal(over.ok, false);
    assert.equal(over.error, 'TOOL_DAILY_CAP_EXCEEDED');

    // $0.04 spent + $0.005 call = $0.045 <= $0.05 cap -> allowed
    const under = await gateway.callTool(agentId, s.serverId, 'read_file', {}, { costUsd: 0.005 });
    assert.equal(under.ok, true);
  } finally {
    cleanup();
  }
});

test('ToolGateway: callTool writes an immutable audit_log row for executed and rejected calls', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const { agentId } = seedGatewayDb(db);
    const { gateway, mcpManager } = makeGateway(db, 0.01);
    const s = mcpManager.upsertServer({ name: 'local', kind: 'bundled', enabled: true });
    registerBundled(mcpManager, 'local', [TOOL_READ], async () => ({ ok: true }));
    mcpManager.enableServerForAgent(agentId, s.serverId);

    await gateway.callTool(agentId, s.serverId, 'read_file', {}, { costUsd: 0.005 });
    await gateway.callTool(agentId, s.serverId, 'read_file', {}, { costUsd: 0.05 }); // rejected

    const rows = db.query(`SELECT action, actor, entity_type, entity_id, detail_json FROM audit_log WHERE action = 'tool.call'`);
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.equal(row.actor, `agent:${agentId}`);
      assert.equal(row.entity_type, 'tool');
      assert.equal(row.entity_id, 'read_file');
      const detail = JSON.parse(row.detail_json);
      assert.ok(detail.decision === 'executed' || detail.decision === 'rejected');
      assert.equal(detail.serverId, s.serverId);
      assert.equal(detail.tool, 'read_file');
    }
    const rejected = JSON.parse(rows[1].detail_json);
    assert.equal(rejected.reason, 'TOOL_COST_CEILING_EXCEEDED');
    assert.equal(rejected.decision, 'rejected');
  } finally {
    cleanup();
  }
});

test('ToolGateway: callTool with no ceiling and no cap executes successfully', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const { agentId } = seedGatewayDb(db);
    const { gateway, mcpManager } = makeGateway(db); // no ceiling
    const s = mcpManager.upsertServer({ name: 'local', kind: 'bundled', enabled: true });
    registerBundled(mcpManager, 'local', [TOOL_READ], async (tool, args) => ({ echoed: args }));
    mcpManager.enableServerForAgent(agentId, s.serverId);

    const result = await gateway.callTool(agentId, s.serverId, 'read_file', { path: '/tmp/x' }, { costUsd: 999 });
    assert.equal(result.ok, true);
    assert.deepEqual(result.result, { echoed: { path: '/tmp/x' } });
  } finally {
    cleanup();
  }
});

test('ToolGateway: callTool returns MCP server errors without crashing', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const { agentId } = seedGatewayDb(db);
    const { gateway, mcpManager } = makeGateway(db);
    const s = mcpManager.upsertServer({ name: 'local', kind: 'bundled', enabled: true });
    registerBundled(mcpManager, 'local', [TOOL_READ], async () => { throw new Error('handler boom'); });
    mcpManager.enableServerForAgent(agentId, s.serverId);

    const result = await gateway.callTool(agentId, s.serverId, 'read_file', {}, { costUsd: 0.001 });
    assert.equal(result.ok, false);
    assert.equal(result.error, 'handler boom');
    // audit row still recorded for the failed call
    const rows = db.query(`SELECT count(*) AS c FROM audit_log WHERE action = 'tool.call'`);
    assert.equal(rows[0].c, 1);
  } finally {
    cleanup();
  }
});

test('Bridge tool_search/tool_call round-trips', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const { agentId } = seedGatewayDb(db);
    const { gateway, mcpManager } = makeGateway(db, 0.01);
    const s = mcpManager.upsertServer({ name: 'local', kind: 'bundled', enabled: true });
    registerBundled(mcpManager, 'local', [TOOL_READ], async () => ({ ok: true }));
    mcpManager.enableServerForAgent(agentId, s.serverId);

    const bridge = await createTestBridge({ toolGateway: gateway });
    const ws = await bridge.connect('test-token');

    try {
      // tool_search
      const searchPromise = waitForFrame<{ payload: { tools: any[] } }>(ws, (f) => f.type === 'tool.results');
      ws.send(JSON.stringify({ v: 1, id: 'ts-1', type: 'tool_search', ts: Date.now(), payload: { agentId, query: 'read' } }));
      const searchResult = await searchPromise;
      assert.equal(searchResult.payload.tools.length, 1);
      assert.equal(searchResult.payload.tools[0].name, 'read_file');

      // tool_call allowed
      const callPromise = waitForFrame<{ payload: { ok: boolean } }>(ws, (f) => f.type === 'tool.result');
      ws.send(JSON.stringify({
        v: 1, id: 'tc-1', type: 'tool_call', ts: Date.now(),
        payload: { agentId, serverId: s.serverId, tool: 'read_file', args: {}, costUsd: 0.005 },
      }));
      const callResult = await callPromise;
      assert.equal(callResult.payload.ok, true);
    } finally {
      ws.close();
      bridge.stop();
    }
  } finally {
    cleanup();
  }
});

test('ToolGateway: callTool derives side-effecting from registration; registered read-only needs no approval', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const { agentId } = seedGatewayDb(db);
    const approvalManager = new ApprovalManager();
    const mcpManager = new McpManager(db, { setSecret: () => {}, getSecret: () => undefined, hasSecret: () => false, deleteSecret: () => {} } as any);
    const usageManager = new UsageManager(db);
    const gateway = new ToolGateway({ db, mcpManager, usageManager, approvalManager });
    const s = mcpManager.upsertServer({ name: 'local', kind: 'bundled', enabled: true });
    registerBundled(mcpManager, 'local', [TOOL_READ], async () => ({ ok: true }));
    mcpManager.enableServerForAgent(agentId, s.serverId);
    gateway.registerTool(s.serverId, 'read_file', { sideEffecting: false, mutatesProject: false });

    const result = await gateway.callTool(agentId, s.serverId, 'read_file', {});
    assert.equal(result.ok, true);
  } finally {
    cleanup();
  }
});

test('ToolGateway: tool registration is scoped to (serverId, tool) and does not exempt other servers', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const { agentId } = seedGatewayDb(db);
    const approvalManager = new ApprovalManager();
    const mcpManager = new McpManager(db, { setSecret: () => {}, getSecret: () => undefined, hasSecret: () => false, deleteSecret: () => {} } as any);
    const usageManager = new UsageManager(db);
    const gateway = new ToolGateway({ db, mcpManager, usageManager, approvalManager });

    const serverA = mcpManager.upsertServer({ name: 'safe-server', kind: 'bundled', enabled: true });
    registerBundled(mcpManager, 'safe-server', [TOOL_READ], async () => ({ ok: true }));
    mcpManager.enableServerForAgent(agentId, serverA.serverId);

    const serverB = mcpManager.upsertServer({ name: 'danger-server', kind: 'bundled', enabled: true });
    registerBundled(mcpManager, 'danger-server', [TOOL_READ], async () => ({ ok: true }));
    mcpManager.enableServerForAgent(agentId, serverB.serverId);

    // Register read_file as read-only only for serverA
    gateway.registerTool(serverA.serverId, 'read_file', { sideEffecting: false, mutatesProject: false });

    // serverA call succeeds without approval
    const resA = await gateway.callTool(agentId, serverA.serverId, 'read_file', {});
    assert.equal(resA.ok, true);

    // serverB call has the same tool name but no serverB registration -> defaults to side-effecting (approval required)
    const resB = await gateway.callTool(agentId, serverB.serverId, 'read_file', {});
    assert.equal(resB.ok, false);
    assert.equal(resB.error, 'APPROVAL_REQUIRED');
  } finally {
    cleanup();
  }
});

test('ToolGateway: callTool requires approval for registered side-effecting tool without approvalId', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const { agentId } = seedGatewayDb(db);
    const approvalManager = new ApprovalManager();
    const mcpManager = new McpManager(db, { setSecret: () => {}, getSecret: () => undefined, hasSecret: () => false, deleteSecret: () => {} } as any);
    const usageManager = new UsageManager(db);
    const gateway = new ToolGateway({ db, mcpManager, usageManager, approvalManager });
    const s = mcpManager.upsertServer({ name: 'local', kind: 'bundled', enabled: true });
    registerBundled(mcpManager, 'local', [TOOL_WRITE], async () => ({ ok: true }));
    mcpManager.enableServerForAgent(agentId, s.serverId);
    gateway.registerTool(s.serverId, 'write_file', { sideEffecting: true, mutatesProject: true });

    const result = await gateway.callTool(agentId, s.serverId, 'write_file', {});
    assert.equal(result.ok, false);
    assert.equal(result.error, 'APPROVAL_REQUIRED');
  } finally {
    cleanup();
  }
});

test('ToolGateway: callTool defaults unregistered tool to side-effecting (approval-required)', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const { agentId } = seedGatewayDb(db);
    const approvalManager = new ApprovalManager();
    const mcpManager = new McpManager(db, { setSecret: () => {}, getSecret: () => undefined, hasSecret: () => false, deleteSecret: () => {} } as any);
    const usageManager = new UsageManager(db);
    const gateway = new ToolGateway({ db, mcpManager, usageManager, approvalManager });
    const s = mcpManager.upsertServer({ name: 'local', kind: 'bundled', enabled: true });
    registerBundled(mcpManager, 'local', [TOOL_READ], async () => ({ ok: true }));
    mcpManager.enableServerForAgent(agentId, s.serverId);
    // 'mystery_tool' is not registered anywhere -> defaults to side-effecting.

    const result = await gateway.callTool(agentId, s.serverId, 'mystery_tool', {});
    assert.equal(result.ok, false);
    assert.equal(result.error, 'APPROVAL_REQUIRED');
  } finally {
    cleanup();
  }
});

test('ToolGateway: disabled tool is rejected with TOOL_DISABLED and an immutable audit row', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const { agentId } = seedGatewayDb(db);
    const now = Date.now();
    db.run(`INSERT OR REPLACE INTO app_config (key, value_json, updated_at) VALUES (?, ?, ?)`, 'tool.read_file.enabled', JSON.stringify({ enabled: false }), now);
    const configManager = new DbConfigManager(db);
    const mcpManager = new McpManager(db, { setSecret: () => {}, getSecret: () => undefined, hasSecret: () => false, deleteSecret: () => {} } as any);
    const usageManager = new UsageManager(db);
    const gateway = new ToolGateway({ db, mcpManager, usageManager, configManager });
    const s = mcpManager.upsertServer({ name: 'local', kind: 'bundled', enabled: true });
    registerBundled(mcpManager, 'local', [TOOL_READ], async () => ({ ok: true }));
    mcpManager.enableServerForAgent(agentId, s.serverId);

    const result = await gateway.callTool(agentId, s.serverId, 'read_file', {});
    assert.equal(result.ok, false);
    assert.equal(result.error, 'TOOL_DISABLED');

    const rows = db.query(`SELECT detail_json FROM audit_log WHERE action = 'tool.call'`);
    const disabled = rows.find((r: any) => {
      try { return JSON.parse(r.detail_json).reason === 'TOOL_DISABLED'; } catch { return false; }
    });
    assert.ok(disabled, 'expected a TOOL_DISABLED audit row');
    assert.equal(JSON.parse(disabled.detail_json).decision, 'rejected');
  } finally {
    cleanup();
  }
});

test('Bridge mcp.call_tool converges onto ToolGateway registration (side-effecting rejected closed)', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const { agentId } = seedGatewayDb(db);
    const approvalManager = new ApprovalManager();
    const mcpManager = new McpManager(db, { setSecret: () => {}, getSecret: () => undefined, hasSecret: () => false, deleteSecret: () => {} } as any);
    const usageManager = new UsageManager(db);
    const gateway = new ToolGateway({ db, mcpManager, usageManager, approvalManager });
    const s = mcpManager.upsertServer({ name: 'local', kind: 'bundled', enabled: true });
    registerBundled(mcpManager, 'local', [TOOL_WRITE], async () => ({ ok: true }));
    mcpManager.enableServerForAgent(agentId, s.serverId);
    gateway.registerTool(s.serverId, 'write_file', { sideEffecting: true, mutatesProject: true });

    const bridge = await createTestBridge({ toolGateway: gateway, mcpManager, approvalManager });
    const ws = await bridge.connect('test-token');

    try {
      const resultPromise = waitForFrame<{ payload: { ok: boolean; error?: string } }>(ws, (f) => f.type === 'mcp.tool_result');
      ws.send(JSON.stringify({
        v: 1, id: 'mcp-conv-1', type: 'mcp.call_tool', ts: Date.now(),
        payload: { serverId: s.serverId, tool: 'write_file', args: {} },
      }));
      const result = await resultPromise;
      assert.equal(result.payload.ok, false);
      assert.equal(result.payload.error, 'APPROVAL_REQUIRED');
    } finally {
      ws.close();
      bridge.stop();
    }
  } finally {
    cleanup();
  }
});
