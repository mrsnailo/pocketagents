import test from 'node:test';
import assert from 'node:assert';
import { McpManager, InMemorySecretStore, type McpToolDefinition } from '../../src/mcp/index.ts';
import { ApprovalManager } from '../../src/approval/index.ts';
import { ToolGateway } from '../../src/tools/gateway.ts';
import { UsageManager } from '../../src/usage/index.ts';
import { createTempDb, createTestBridge, waitForFrame, type TestEnvelope } from '../helpers/test-utils.ts';

const READ_TOOL: McpToolDefinition = { name: 'query_orders', description: 'read', annotations: { readOnlyHint: true } };
const WRITE_TOOL: McpToolDefinition = { name: 'place_order', description: 'write' };

function seedAgent(db: any, agentId: string, approvalMode = 'accept_edits'): void {
  db.run(`INSERT OR IGNORE INTO projects (id, name, created_at) VALUES ('proj-g', 'Project', ?)`, Date.now());
  db.run(
    `INSERT INTO agents (id, project_id, name, description, instructions, approval_mode, created_at, updated_at)
     VALUES (?, 'proj-g', 'Agent', 'd', 'i', ?, ?, ?)`,
    agentId,
    approvalMode,
    Date.now(),
    Date.now(),
  );
}

interface Harness {
  db: any;
  cleanup: () => void;
  mgr: McpManager;
  gateway: ToolGateway;
  serverId: string;
  agentId: string;
}

function makeHarness(agentId = 'agent-acc', approvalMode = 'accept_edits'): Harness & { approvals: ApprovalManager } {
  const { db, cleanup } = createTempDb('global');
  seedAgent(db, agentId, approvalMode);
  const mgr = new McpManager(db, new InMemorySecretStore());
  const usage = new UsageManager(db);
  // In-memory ApprovalManager so the approval gate is actually armed.
  const approvals = new ApprovalManager();
  const gateway = new ToolGateway({ db, mcpManager: mgr, usageManager: usage, approvalManager: approvals });
  // production wiring: the manager's default-grant check uses the gateway's map
  mgr.setRegistrationLookup((sid, tool) => gateway.toolRegistration(sid, tool));
  const s = mgr.upsertServer({ name: 'orders', kind: 'remote', transport: 'streamable_http', url: 'https://mcp.test', enabled: true });
  return { db, cleanup, mgr, gateway, serverId: s.serverId, agentId, approvals };
}

test('gateway: write tools from annotations are registered external (always ask)', async () => {
  const h = makeHarness();
  try {
    h.mgr.registerClient(h.serverId, {
      listTools: async () => [READ_TOOL, WRITE_TOOL],
      callTool: async (_name, args) => args,
    });
    h.gateway.registerToolsFromAnnotations(h.serverId, [READ_TOOL, WRITE_TOOL]);
    h.mgr.attachServerForAgent(h.agentId, h.serverId, [READ_TOOL.name, WRITE_TOOL.name]);

    const readReg = h.gateway.toolRegistration(h.serverId, 'query_orders');
    const writeReg = h.gateway.toolRegistration(h.serverId, 'place_order');
    assert.equal(readReg?.sideEffecting, false, 'readOnlyHint=true registers as read');
    assert.equal(writeReg?.sideEffecting, true, 'missing annotations register as write (fail closed)');

    // read tool: no approval needed
    const read = await h.gateway.callTool(h.agentId, h.serverId, 'query_orders', {});
    assert.equal(read.ok, true);

    // write tool in ACCEPT mode (agent approval_mode=accept_edits): still asks
    const write = await h.gateway.callTool(h.agentId, h.serverId, 'place_order', {});
    assert.equal(write.ok, false);
    assert.equal(write.error, 'APPROVAL_REQUIRED', 'accept mode must not bypass MCP write approval');
  } finally {
    h.cleanup();
  }
});

test('gateway: write tool executes only with a decided approval', async () => {
  const h = makeHarness();
  try {
    const gateway = new ToolGateway({ db: h.db, mcpManager: h.mgr, usageManager: new UsageManager(h.db), approvalManager: h.approvals });
    h.mgr.registerClient(h.serverId, {
      listTools: async () => [WRITE_TOOL],
      callTool: async () => ({ done: true }),
    });
    gateway.registerToolsFromAnnotations(h.serverId, [WRITE_TOOL]);
    h.mgr.attachServerForAgent(h.agentId, h.serverId, [WRITE_TOOL.name]);

    const approval = h.approvals.request({
      approvalId: 'ap-write-1',
      toolName: WRITE_TOOL.name,
      payload: { tool: WRITE_TOOL.name },
    });
    h.approvals.decide(approval.approvalId, 'approve');

    const ok = await gateway.callTool(h.agentId, h.serverId, WRITE_TOOL.name, {}, { approvalId: approval.approvalId });
    assert.equal(ok.ok, true);
  } finally {
    h.cleanup();
  }
});

test('gateway: default grant (empty agentTools) blocks write tools even with approval', async () => {
  const h = makeHarness('agent-def');
  try {
    h.mgr.registerClient(h.serverId, {
      listTools: async () => [WRITE_TOOL],
      callTool: async () => ({ done: true }),
    });
    h.gateway.registerToolsFromAnnotations(h.serverId, [WRITE_TOOL]);
    h.mgr.attachServerForAgent(h.agentId, h.serverId); // default grant: read only

    const res = await h.gateway.callTool(h.agentId, h.serverId, 'place_order', {});
    assert.equal(res.error, 'AGENT_TOOL_NOT_GRANTED', 'write tool not in the default grant');
  } finally {
    h.cleanup();
  }
});

test('gateway: default grant allows read tools; explicit attach opts into writes', async () => {
  const h = makeHarness('agent-def2');
  try {
    h.mgr.registerClient(h.serverId, {
      listTools: async () => [READ_TOOL, WRITE_TOOL],
      callTool: async (_n, args) => args,
    });
    h.gateway.registerToolsFromAnnotations(h.serverId, [READ_TOOL, WRITE_TOOL]);

    h.mgr.attachServerForAgent(h.agentId, h.serverId); // default: read only
    const read = await h.gateway.callTool(h.agentId, h.serverId, 'query_orders', {});
    assert.equal(read.ok, true);
    const writeDefault = await h.gateway.callTool(h.agentId, h.serverId, 'place_order', {});
    assert.equal(writeDefault.error, 'AGENT_TOOL_NOT_GRANTED');

    h.mgr.attachServerForAgent(h.agentId, h.serverId, ['place_order']); // explicit write opt-in
    const approval = h.approvals.request({ approvalId: 'ap-optin-1', toolName: 'place_order', payload: {} });
    h.approvals.decide(approval.approvalId, 'approve');
    const writeOptedIn = await h.gateway.callTool(h.agentId, h.serverId, 'place_order', {}, { approvalId: approval.approvalId });
    assert.equal(writeOptedIn.ok, true, 'explicitly opted-in write tool executes with a decided approval');
  } finally {
    h.cleanup();
  }
});

test('gateway: unattached server still rejected (AGENT_MCP_NOT_ATTACHED)', async () => {
  const h = makeHarness('agent-other');
  try {
    h.mgr.registerClient(h.serverId, { listTools: async () => [READ_TOOL], callTool: async () => ({}) });
    h.gateway.registerToolsFromAnnotations(h.serverId, [READ_TOOL]);
    const res = await h.gateway.callTool(h.agentId, h.serverId, 'query_orders', {});
    assert.equal(res.error, 'AGENT_MCP_NOT_ATTACHED');
  } finally {
    h.cleanup();
  }
});

test('bridge: mcp.attach/detach/listForAgent + listToolsForAgent grants over the bridge', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    seedAgent(db, 'agent-br');
    const mgr = new McpManager(db, new InMemorySecretStore());
    const s = mgr.upsertServer({ name: 'orders', kind: 'remote', transport: 'streamable_http', url: 'https://mcp.test', enabled: true, allowedTools: ['query_orders', 'place_order'] });
    mgr.registerClient(s.serverId, { listTools: async () => [READ_TOOL, WRITE_TOOL], callTool: async () => ({}) });

    const tb = await createTestBridge({ globalDb: db, mcpManager: mgr });
    const ws = await tb.connect();
    try {
      ws.send(JSON.stringify({ v: 1, id: 'a1', type: 'mcp.attach', ts: Date.now(), payload: { agentId: 'agent-br', serverId: s.serverId } }));
      const attached = await waitForFrame<TestEnvelope>(ws, (e) => e.type === 'mcp.attached');
      assert.equal(attached.payload.ok, true);

      ws.send(JSON.stringify({ v: 1, id: 'a2', type: 'mcp.attach', ts: Date.now(), payload: { agentId: 'agent-br', serverId: s.serverId, tools: ['place_order'] } }));
      await waitForFrame<TestEnvelope>(ws, (e) => e.type === 'mcp.attached');

      ws.send(JSON.stringify({ v: 1, id: 'a3', type: 'mcp.listForAgent', ts: Date.now(), payload: { agentId: 'agent-br' } }));
      const list = await waitForFrame<TestEnvelope>(ws, (e) => e.type === 'mcp.listForAgent_result');
      assert.equal(list.payload.servers.length, 1);
      assert.deepEqual(list.payload.servers[0].agentTools, ['place_order']);
      assert.equal(list.payload.servers[0].hasToken, false);
      assert.equal(list.payload.servers[0].allowedTools.length, 2);

      const tools = await mgr.listToolsForAgent('agent-br');
      // no registration lookup wired on this manager: default-grant fallback
      // applies to the empty... (explicit tools here) — place_order only
      assert.deepEqual(tools.map((t) => t.name), ['place_order']);

      ws.send(JSON.stringify({ v: 1, id: 'a4', type: 'mcp.detach', ts: Date.now(), payload: { agentId: 'agent-br', serverId: s.serverId } }));
      const detached = await waitForFrame<TestEnvelope>(ws, (e) => e.type === 'mcp.detached');
      assert.equal(detached.payload.ok, true);
      assert.equal(mgr.listAgentMcp('agent-br').length, 0);

      ws.send(JSON.stringify({ v: 1, id: 'a5', type: 'mcp.attach', ts: Date.now(), payload: {} }));
      const invalid = await waitForFrame<TestEnvelope>(ws, (e) => e.type === 'mcp.attached');
      assert.equal(invalid.payload.ok, false);
    } finally {
      ws.close();
      tb.stop();
    }
  } finally {
    cleanup();
  }
});

test('extendBundledGrants: agents granted Browser before browser_tab existed get tabs, once', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    seedAgent(db, 'agent-old', 'ask_first');
    seedAgent(db, 'agent-read', 'ask_first');
    const mgr = new McpManager(db, new InMemorySecretStore());
    const browser = mgr.upsertServer({ name: 'browser', kind: 'bundled', enabled: true });
    mgr.attachServerForAgent('agent-old', browser.serverId, ['browser_open', 'browser_snapshot', 'browser_act']);
    mgr.attachServerForAgent('agent-read', browser.serverId, ['browser_snapshot']);
    assert.equal(mgr.extendBundledGrants('browser', 'browser_open', ['browser_tab']), 1);
    assert.equal(mgr.extendBundledGrants('browser', 'browser_open', ['browser_tab']), 0);
    assert.ok(mgr.listAgentMcp('agent-old')[0].agentTools.includes('browser_tab'));
    assert.ok(!mgr.listAgentMcp('agent-read')[0].agentTools.includes('browser_tab'));
  } finally {
    cleanup();
  }
});
