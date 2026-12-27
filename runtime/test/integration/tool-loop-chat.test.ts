import test from 'node:test';
import assert from 'node:assert';
import { WebSocket } from 'ws';
import net from 'node:net';
import type { DbConfigManager } from '../../src/config/index.ts';
import { ApprovalManager } from '../../src/approval/index.ts';
import { UsageManager } from '../../src/usage/index.ts';
import type { Router } from '../../src/router/index.ts';
import { Bridge } from '../../src/bridge/index.ts';
import { DbConfigManager as DbConfig } from '../../src/config/index.ts';
import { McpManager, InMemorySecretStore } from '../../src/mcp/index.ts';
import { ToolGateway } from '../../src/tools/gateway.ts';
import { createTempDb, waitForFrame } from '../helpers/test-utils.ts';

const TOKEN = 'tool-loop-token';
const AGENT_ID = 'agent-loop';
const PROJECT_ID = 'proj-loop';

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

interface LoopCtx {
  bridge: Bridge;
  projectDb: any;
  globalDb: any;
  mcpManager: McpManager;
  gateway: ToolGateway;
  serverId: string;
  port: number;
  cleanup(): void;
}
/**
 * A scripted provider: first call requests a tool, the continuation returns
 * prose. This exercises the bridge loop without network access. The tool name
 * is supplied lazily because the bundled server id is created during setup.
 */
function scriptedRouter(target: { toolName: string }, finalText: string): Router {
  let call = 0;
  const router = {
    async *streamWithFallback(_group: unknown, _messages: unknown) {
      call++;
      if (call === 1) {
        yield { type: 'text', delta: '' };
        yield {
          type: 'complete',
          toolCalls: [{
            callId: 'call-1',
            name: target.toolName,
            arguments: JSON.stringify({ query: 'acme' }),
          }],
        };
        return;
      }
      yield { type: 'text', delta: finalText };
      yield { type: 'complete', toolCalls: [] };
    },
  };
  return router as unknown as Router;
}

async function startLoopBridge(target: { toolName: string }, finalText: string, opts: { sideEffecting?: boolean } = {}): Promise<LoopCtx> {
  const projectDb = createTempDb('project');
  const globalDb = createTempDb('global');
  const now = Date.now();
  globalDb.db.run(`INSERT OR IGNORE INTO projects (id, name, created_at) VALUES (?, 'Loop', ?)`, PROJECT_ID, now);
  globalDb.db.run(
    `INSERT INTO agents (id, project_id, name, description, instructions, created_at, updated_at)
     VALUES (?, ?, 'Loop Agent', 'Desc', 'instructions', ?, ?)`,
    AGENT_ID, PROJECT_ID, now, now,
  );
  const approvalManager = new ApprovalManager();
  const usageManager = new UsageManager(globalDb.db);
  const mcpManager = new McpManager(globalDb.db, new InMemorySecretStore());
  const gateway = new ToolGateway({ db: globalDb.db, mcpManager, usageManager, approvalManager });
  const server = mcpManager.upsertServer({ name: 'web-search', kind: 'bundled', enabled: true });
  mcpManager.registerBundledServer('web-search', [
    { name: 'web_search', description: 'Search the web', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
  ], async (_tool, args) => ({ results: [{ title: `Hit for ${String(args.query)}` }] }));
  const sideTool = opts.sideEffecting ? 'send_email' : undefined;
  if (sideTool) {
    mcpManager.registerBundledServer('web-search', [
      { name: 'web_search', description: 'Search the web', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
      { name: sideTool, description: 'Send an email', inputSchema: { type: 'object', properties: { to: { type: 'string' } } } },
    ], async (tool) => tool === sideTool ? { sent: 1 } : { results: [] });
    gateway.registerTool(server.serverId, sideTool, { sideEffecting: true, mutatesProject: false });
  }
  gateway.registerTool(server.serverId, 'web_search', { sideEffecting: false, mutatesProject: false });
  mcpManager.setRegistrationLookup((sid, tool) => gateway.toolRegistration(sid, tool));
  mcpManager.attachServerForAgent(AGENT_ID, server.serverId, sideTool ? [sideTool] : undefined);

  const configManager: DbConfigManager = new DbConfig(globalDb.db);
  target.toolName = `${server.serverId}.${sideTool ?? 'web_search'}`;
  const router = scriptedRouter(target, finalText);
  const port = await freePort();
  const bridge = new Bridge({
    port,
    host: '127.0.0.1',
    token: TOKEN,
    router,
    projectDb: projectDb.db,
    globalDb: globalDb.db,
    usageManager,
    configManager,
    mcpManager,
    toolGateway: gateway,
    approvalManager,
    projectId: PROJECT_ID,
  });
  bridge.start();
  await new Promise((r) => setTimeout(r, 50));
  return {
    bridge,
    projectDb: projectDb.db,
    globalDb: globalDb.db,
    mcpManager,
    gateway,
    serverId: server.serverId,
    port,
    cleanup() {
      bridge.stop();
      projectDb.cleanup();
      globalDb.cleanup();
    },
  };
}

async function connect(port: number): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { 'x-token': TOKEN } });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  ws.send(JSON.stringify({ v: 1, id: 'h1', type: 'hello', ts: Date.now(), payload: { resumeFromSeq: 0 } }));
  await waitForFrame(ws, (e) => e.type === 'ready');
  return ws;
}

test('integration: chat loop executes a read-only tool and returns final prose', async () => {
  const target = { toolName: '' };
  const ctx = await startLoopBridge(target, 'Found one lead for acme.');
  try {
    const ws = await connect(ctx.port);
    const received: any[] = [];
    ws.on('message', (data) => {
      try { received.push(JSON.parse(data.toString())); } catch { /* ignore */ }
    });

    ws.send(JSON.stringify({
      v: 1, id: 'send-1', type: 'chat.send', ts: Date.now(),
      payload: { agentId: AGENT_ID, content: 'search acme' },
    }));

    const done = await waitForFrame(ws, (e) => e.type === 'chat.done');
    assert.equal(done.payload.status, 'completed');

    const deltas = received.filter((e) => e.type === 'chat.delta');
    const toolFrames = deltas.filter((e) => e.payload.blockType === 'tool_call');
    assert.ok(toolFrames.length >= 2, 'expected running and done tool frames');
    const statuses = toolFrames.map((f) => JSON.parse(f.payload.delta).status);
    assert.deepEqual(statuses, ['running', 'done']);
    const donePayload = JSON.parse(toolFrames[toolFrames.length - 1].payload.delta);
    assert.equal(donePayload.name, 'web_search');
    assert.equal(donePayload.callId, 'call-1');
    assert.ok(donePayload.durationMs >= 0);
    assert.equal(donePayload.result, '1 RESULTS');
    assert.ok(donePayload.detail.includes('Hit for acme'));

    const prose = deltas.filter((e) => e.payload.blockType === 'markdown')
      .map((e) => e.payload.delta)
      .join('');
    assert.equal(prose, 'Found one lead for acme.');
    assert.ok(!prose.includes('callId'), 'raw tool JSON must never reach prose');

    const rows = ctx.projectDb.query<{ role: string; content: string; blocks_json: string }>(
      'SELECT role, content, blocks_json FROM messages ORDER BY seq',
    ).map((r: any) => ({ role: r.role, content: r.content, blocks: JSON.parse(r.blocks_json) }));
    assert.deepEqual(rows.map((r: any) => r.role), ['user', 'assistant', 'tool', 'assistant']);
    assert.equal(rows[1].blocks[0].type, 'tool_call');
    assert.equal(rows[1].blocks[0].callId, 'call-1');
    assert.equal(rows[2].blocks[0].type, 'tool_result');
    assert.equal(rows[2].blocks[0].ok, true);
    assert.equal(rows[2].blocks[0].toolName, 'web_search');
    assert.equal(rows[3].content, 'Found one lead for acme.');

    // History frames carry the same anatomy so chips survive a reconnect.
    ws.send(JSON.stringify({
      v: 1, id: 'resync-1', type: 'chat.resync', ts: Date.now(),
      payload: { sessionId: done.payload.sessionId },
    }));
    const history = await waitForFrame(ws, (e) => e.type === 'chat.history');
    const toolRow = history.payload.messages.find((m: any) => m.role === 'tool');
    assert.ok(toolRow, 'history must keep the tool row');
    assert.equal(JSON.parse(toolRow.blocksJson)[0].type, 'tool_result');
    ws.close();
  } finally {
    ctx.cleanup();
  }
});

test('integration: side-effecting tool waits for owner approval before executing', async () => {
  const target = { toolName: '' };
  const ctx = await startLoopBridge(target, 'Email sent.', { sideEffecting: true });
  try {
    const ws = await connect(ctx.port);
    const received: any[] = [];
    ws.on('message', (data) => {
      try { received.push(JSON.parse(data.toString())); } catch { /* ignore */ }
    });

    ws.send(JSON.stringify({
      v: 1, id: 'send-1', type: 'chat.send', ts: Date.now(),
      payload: { agentId: AGENT_ID, content: 'email the lead' },
    }));

    const ask = await waitForFrame(ws, (e) => e.type === 'approval.request');
    assert.ok(ask.payload.approvalId, 'approval frames must carry the decision id');
    assert.equal(ask.payload.kind, 'tool_call');
    assert.equal(ask.payload.toolName, 'send_email');
    assert.deepEqual(ask.payload.payload, { arguments: JSON.stringify({ query: 'acme' }), tool: 'send_email' });

    // Nothing has executed while the decision is pending: the user turn and the
    // durable assistant tool-request row exist, but no tool result yet.
    const preRows = ctx.projectDb.query<{ role: string; blocks_json: string }>(
      'SELECT role, blocks_json FROM messages ORDER BY seq',
    ).map((r: any) => ({ role: r.role, blocks: JSON.parse(r.blocks_json) }));
    assert.deepEqual(preRows.map((r: any) => r.role), ['user', 'assistant']);
    assert.equal(preRows[1].blocks[0].type, 'tool_call');

    ws.send(JSON.stringify({
      v: 1, id: 'decide-1', type: 'approval.decide', ts: Date.now(),
      payload: { approvalId: ask.payload.approvalId, decision: 'approve', eventId: 'evt-1' },
    }));

    const done = await waitForFrame(ws, (e) => e.type === 'chat.done');
    assert.equal(done.payload.status, 'completed');
    const toolFrames = received.filter((e) => e.type === 'chat.delta' && e.payload.blockType === 'tool_call');
    assert.deepEqual(toolFrames.map((f) => JSON.parse(f.payload.delta).status), ['running', 'done']);
    const rows = ctx.projectDb.query<{ role: string; blocks_json: string }>(
      'SELECT role, blocks_json FROM messages ORDER BY seq',
    ).map((r: any) => ({ role: r.role, blocks: JSON.parse(r.blocks_json) }));
    assert.deepEqual(rows.map((r: any) => r.role), ['user', 'assistant', 'tool', 'assistant']);
    assert.equal(rows[2].blocks[0].toolName, 'send_email');
    ws.close();
  } finally {
    ctx.cleanup();
  }
});
