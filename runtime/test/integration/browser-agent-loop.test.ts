/**
 * B7 browser agent loop (docs/browser-agent-loop-design.md §3, §5): loop
 * termination without step caps, pause guards with a tool-less summary,
 * continue, context management, browser task approval/cards/cleanup,
 * per-agent model, models.list and chat.cancel. LLM calls are scripted.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import net from 'node:net';
import { ApprovalManager } from '../../src/approval/index.ts';
import { UsageManager } from '../../src/usage/index.ts';
import type { Router } from '../../src/router/index.ts';
import { Bridge } from '../../src/bridge/index.ts';
import { DbConfigManager } from '../../src/config/index.ts';
import { McpManager, InMemorySecretStore } from '../../src/mcp/index.ts';
import { ToolGateway } from '../../src/tools/gateway.ts';
import { NotesManager } from '../../src/memory/index.ts';
import { createBrowserTools, createBrowserApprovalScope } from '../../src/browser/tools.ts';
import { registerBrowserServer } from '../../src/browser/register.ts';
import { InMemoryBrowserTaskStore } from '../../src/browser/tasks.ts';
import type { BrowserAction, BrowserResult } from '../../src/browser/index.ts';
import { ModelCatalog } from '../../src/router/models.ts';
import { PAUSE_SUMMARY_PROMPT, CONTINUE_NOTE, TOOL_OPERATING_CONTRACT } from '../../src/chat/tool-loop.ts';
import type { ChatMessage } from '../../src/router/client.ts';
import { createTempDb, waitForFrame } from '../helpers/test-utils.ts';

const TOKEN = 'b7-token';
const AGENT_ID = 'agent-b7';
const PROJECT_ID = 'proj-b7';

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

interface RouterCall {
  n: number;
  group: { id: string; candidates: Array<{ provider: string; model: string }> };
  messages: ChatMessage[];
  tools: unknown[] | undefined;
}
type Script = (call: RouterCall) => { text?: string; toolCalls?: Array<{ name: string; args: Record<string, unknown> }> };

function scriptedRouter(script: Script, calls: RouterCall[]): Router {
  let n = 0;
  return {
    async *streamWithFallback(group: any, messages: ChatMessage[], opts: any) {
      n++;
      const call: RouterCall = { n, group, messages: messages.map((m) => ({ ...m })), tools: opts?.tools };
      calls.push(call);
      if (opts?.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      const out = script(call);
      if (out.text) yield { type: 'text', delta: out.text };
      yield {
        type: 'complete',
        toolCalls: (out.toolCalls ?? []).map((t, i) => ({ callId: `c${n}-${i}`, name: t.name, arguments: JSON.stringify(t.args) })),
      };
    },
  } as unknown as Router;
}

interface Ctx {
  bridge: Bridge;
  projectDb: any;
  globalDb: any;
  approvals: ApprovalManager;
  port: number;
  calls: RouterCall[];
  wire: Record<string, string>;
  store: InMemoryBrowserTaskStore;
  deviceActions: BrowserAction[];
  cleanup(): void;
}

interface Setup {
  script: Script;
  agentConfig?: Record<string, unknown>;
  /** Result of the generic `probe` tool per call. */
  probe?: (args: Record<string, unknown>) => unknown;
  sideEffect?: boolean;
  browser?: boolean;
  device?: (a: BrowserAction) => BrowserResult;
  /** Simulated device latency so owner frames interleave with tool calls. */
  deviceDelayMs?: number;
  modelCatalog?: ModelCatalog;
}

async function start(setup: Setup): Promise<Ctx> {
  const projectDb = createTempDb('project');
  const globalDb = createTempDb('global');
  const now = Date.now();
  globalDb.db.run(`INSERT OR IGNORE INTO projects (id, name, created_at) VALUES (?, 'B7', ?)`, PROJECT_ID, now);
  globalDb.db.run(
    `INSERT INTO agents (id, project_id, name, description, instructions, config_json, created_at, updated_at)
     VALUES (?, ?, 'B7 Agent', 'Desc', 'persona', ?, ?, ?)`,
    AGENT_ID, PROJECT_ID, JSON.stringify(setup.agentConfig ?? {}), now, now,
  );
  const approvals = new ApprovalManager();
  const usageManager = new UsageManager(globalDb.db);
  const mcpManager = new McpManager(globalDb.db, new InMemorySecretStore());
  const gateway = new ToolGateway({ db: globalDb.db, mcpManager, usageManager, approvalManager: approvals });
  mcpManager.setRegistrationLookup((sid, tool) => gateway.toolRegistration(sid, tool));
  const configManager = new DbConfigManager(globalDb.db);
  const wire: Record<string, string> = {};

  const tools = mcpManager.upsertServer({ name: 'probe', kind: 'bundled', enabled: true });
  mcpManager.registerBundledServer('probe', [
    { name: 'probe', description: 'Probe', inputSchema: { type: 'object', properties: {} } },
    { name: 'send_email', description: 'Send', inputSchema: { type: 'object', properties: {} } },
  ], async (tool, args) => {
    if (tool === 'send_email') return { sent: 1 };
    return setup.probe ? setup.probe(args) : { echo: args };
  });
  gateway.registerTool(tools.serverId, 'probe', { sideEffecting: false, mutatesProject: false });
  gateway.registerTool(tools.serverId, 'send_email', { sideEffecting: true, mutatesProject: false });
  mcpManager.attachServerForAgent(AGENT_ID, tools.serverId, setup.sideEffect ? ['probe', 'send_email'] : undefined);
  wire.probe = `${tools.serverId}.probe`;
  wire.send_email = `${tools.serverId}.send_email`;

  const store = new InMemoryBrowserTaskStore();
  const deviceActions: BrowserAction[] = [];
  const port = await freePort();
  const calls: RouterCall[] = [];
  const bridge = new Bridge({
    port, host: '127.0.0.1', token: TOKEN,
    router: scriptedRouter(setup.script, calls),
    projectDb: projectDb.db, globalDb: globalDb.db, usageManager, configManager, mcpManager,
    toolGateway: gateway, approvalManager: approvals, projectId: PROJECT_ID, browserTaskStore: store,
    modelCatalog: setup.modelCatalog,
  } as any);

  if (setup.browser) {
    const browser = mcpManager.upsertServer({ name: 'browser', kind: 'bundled', enabled: true });
    const device = setup.device ?? ((a: BrowserAction): BrowserResult => {
      if (a.action === 'snapshot') {
        return {
          actionId: a.actionId, ok: true, status: 'ok',
          resultText: 'Hacker News\nInteractive elements (act by ref):\n[e1] link "new"\n[e9] button "Submit"',
          resultJson: { snapshotId: 's1', url: 'https://news.ycombinator.com/', title: 'Hacker News', elements: [{ ref: 'e1', role: 'link', name: 'new' }, { ref: 'e9', role: 'button', name: 'Submit', commit: true }] },
        };
      }
      if (a.action === 'act' && a.ref === 'e9') return { actionId: a.actionId, ok: false, error: 'COMMIT_REQUIRES_APPROVAL' };
      if (a.action === 'act') {
        return { actionId: a.actionId, ok: true, status: 'ok', resultJson: { act: {}, after: { id: 's2', url: 'https://news.ycombinator.com/newest', source: 'news.ycombinator.com', title: 'New Links', text: '', elements: [], authWall: false } } };
      }
      return { actionId: a.actionId, ok: true, status: 'ok', resultJson: {} };
    });
    const browserTools = createBrowserTools(
      {
        dispatchAction: async (a) => {
          deviceActions.push(a);
          if (setup.deviceDelayMs) await new Promise((r) => setTimeout(r, setup.deviceDelayMs));
          return device(a);
        },
        requestApproval: async (input: any) => bridge.requestApproval(input),
      },
      store,
      async (input: any) => bridge.requestApproval(input),
      () => {},
      (type, payload) => (bridge as any).broadcastFrame(type, payload),
      new NotesManager(projectDb.db, PROJECT_ID),
      configManager,
      {
        awaitDecision: (id, signal) => bridge.awaitApprovalDecision(id, signal),
        awaitCommitResult: (id, ms) => bridge.awaitCommitResult(id, ms),
        claimApproval: (id) => bridge.claimBrowserApproval(id),
        agentName: (id) => bridge.agentDisplayName(id),
        ownerPollMs: 20,
      },
    );
    registerBrowserServer(mcpManager, browserTools as any, {}, {});
    for (const t of ['browser_snapshot', 'browser_wait', 'browser_screenshot', 'browser_close', 'browser_open']) {
      gateway.registerTool(browser.serverId, t, { sideEffecting: false, mutatesProject: false });
    }
    for (const t of ['browser_navigate', 'browser_act', 'browser_request_takeover']) {
      gateway.registerTool(browser.serverId, t, { sideEffecting: true, mutatesProject: false });
    }
    gateway.registerApprovalScope(browser.serverId, createBrowserApprovalScope(store));
    mcpManager.attachServerForAgent(AGENT_ID, browser.serverId, Object.keys(browserTools));
    for (const t of Object.keys(browserTools)) wire[t] = `${browser.serverId}.${t}`;
  }

  bridge.start();
  await new Promise((r) => setTimeout(r, 50));
  return {
    bridge, projectDb: projectDb.db, globalDb: globalDb.db, approvals, port, calls, wire, store, deviceActions,
    cleanup() { bridge.stop(); projectDb.cleanup(); globalDb.cleanup(); },
  };
}

async function connect(port: number): Promise<{ ws: WebSocket; frames: any[] }> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { 'x-token': TOKEN } });
  await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const frames: any[] = [];
  ws.on('message', (d) => { try { frames.push(JSON.parse(d.toString())); } catch { /* ignore */ } });
  ws.send(JSON.stringify({ v: 1, id: 'h1', type: 'hello', ts: Date.now(), payload: { resumeFromSeq: 0 } }));
  await waitForFrame(ws, (e) => e.type === 'ready');
  return { ws, frames };
}

function send(ws: WebSocket, type: string, payload: unknown): void {
  ws.send(JSON.stringify({ v: 1, id: `${type}-${Math.random()}`, type, ts: Date.now(), payload }));
}

const rows = (db: any) => db.query('SELECT role, content, blocks_json FROM messages ORDER BY seq')
  .map((r: any) => ({ role: r.role, content: r.content, blocks: JSON.parse(r.blocks_json) }));

/* ---------------- §3.4 no caps ---------------- */

test('B7: a 55-tool-call turn completes with no step cap', async () => {
  let w: Record<string, string> = {};
  const ctx = await start({
    script: (c) => (c.n <= 55 ? { toolCalls: [{ name: w.probe, args: { i: c.n } }] } : { text: 'All 55 probes done.' }),
  });
  w = ctx.wire;
  try {
    const { ws } = await connect(ctx.port);
    send(ws, 'chat.send', { agentId: AGENT_ID, content: 'probe a lot' });
    const done = await waitForFrame(ws, (e) => e.type === 'chat.done', 30_000);
    assert.equal(done.payload.status, 'completed');
    assert.equal(done.payload.stopReason, 'completed');
    const r = rows(ctx.projectDb);
    assert.equal(r.filter((x: any) => x.role === 'tool').length, 55);
    assert.equal(r.at(-1).content, 'All 55 probes done.');
    assert.equal(ctx.calls.length, 56);
    // §3.5.3 operating contract is offered whenever tools are offered.
    assert.ok(ctx.calls[0].messages.some((m) => m.role === 'system' && m.content === TOOL_OPERATING_CONTRACT));
    ws.close();
  } finally {
    ctx.cleanup();
  }
});

/* ---------------- §3.4 pause reasons ---------------- */

async function expectPause(setup: Setup, reason: string, wire: Record<string, string>): Promise<Ctx> {
  const ctx = await start(setup);
  Object.assign(wire, ctx.wire);
  const { ws } = await connect(ctx.port);
  send(ws, 'chat.send', { agentId: AGENT_ID, content: 'go' });
  const done = await waitForFrame(ws, (e) => e.type === 'chat.done', 60_000);
  assert.equal(done.payload.status, 'paused', JSON.stringify(done.payload));
  assert.equal(done.payload.stopReason, reason);
  assert.equal(typeof done.payload.detail, 'string');
  assert.equal(done.payload.error, undefined);
  const last = ctx.calls.at(-1)!;
  assert.equal(last.tools, undefined, 'the summary request is tool-less');
  assert.equal(last.messages.at(-1)!.content, PAUSE_SUMMARY_PROMPT);
  const r = rows(ctx.projectDb);
  assert.equal(r.at(-1).role, 'assistant');
  assert.equal(r.at(-1).content, 'SUMMARY');
  ws.close();
  return ctx;
}

const summaryOr = (c: RouterCall, out: ReturnType<Script>) =>
  c.tools === undefined && c.messages.at(-1)?.content === PAUSE_SUMMARY_PROMPT ? { text: 'SUMMARY' } : out;

test('B7: stuck (same call+result 4x) pauses with a tool-less summary', async () => {
  const w: Record<string, string> = {};
  const ctx = await expectPause({
    script: (c) => summaryOr(c, { toolCalls: [{ name: w.probe, args: { same: true } }] }),
    probe: () => ({ same: 'result' }),
  }, 'stuck', w);
  assert.equal(rows(ctx.projectDb).filter((r: any) => r.role === 'tool').length, 4);
  ctx.cleanup();
});

test('B7: 3 consecutive tool errors pause as failing', async () => {
  let w: Record<string, string> = {};
  const setup: Setup = {
    script: (c) => summaryOr(c, { toolCalls: [{ name: w.probe, args: { n: c.n } }] }),
    probe: () => { throw new Error('boom'); },
  };
  const ctx = await start(setup);
  w = ctx.wire;
  try {
    const { ws } = await connect(ctx.port);
    send(ws, 'chat.send', { agentId: AGENT_ID, content: 'go' });
    const done = await waitForFrame(ws, (e) => e.type === 'chat.done', 10_000);
    assert.equal(done.payload.status, 'paused');
    assert.equal(done.payload.stopReason, 'failing');
    assert.equal(rows(ctx.projectDb).filter((r: any) => r.role === 'tool').length, 3);
    assert.equal(ctx.calls.at(-1)!.tools, undefined);
    ws.close();
  } finally {
    ctx.cleanup();
  }
});

test('B7: per-agent token budget pauses as budget; continue resumes with fresh counters', async () => {
  let w: Record<string, string> = {};
  let resumed = false;
  const ctx = await start({
    agentConfig: { loop: { tokenBudget: 3000 } },
    script: (c) => {
      if (c.tools === undefined && c.messages.at(-1)?.content === PAUSE_SUMMARY_PROMPT) return { text: 'SUMMARY' };
      if (c.messages.at(-1)?.content === CONTINUE_NOTE) resumed = true;
      if (resumed) return { text: 'Finished after continue.' };
      return { toolCalls: [{ name: w.probe, args: { n: c.n } }] };
    },
    probe: (args) => ({ blob: 'x'.repeat(2000), n: args.n }),
  });
  w = ctx.wire;
  try {
    const { ws } = await connect(ctx.port);
    send(ws, 'chat.send', { agentId: AGENT_ID, content: 'go' });
    const done = await waitForFrame(ws, (e) => e.type === 'chat.done', 10_000);
    assert.equal(done.payload.status, 'paused');
    assert.equal(done.payload.stopReason, 'budget');
    const sessionId = done.payload.sessionId;
    const before = rows(ctx.projectDb).length;

    send(ws, 'chat.send', { agentId: AGENT_ID, sessionId, content: '', continue: true });
    const done2 = await waitForFrame(ws, (e) => e.type === 'chat.done' && e.payload.messageId !== done.payload.messageId, 10_000);
    assert.equal(done2.payload.status, 'completed');
    const last = ctx.calls.at(-1)!;
    assert.equal(last.messages.at(-1)!.content, CONTINUE_NOTE);
    assert.ok(last.messages.some((m) => m.content === 'SUMMARY'), 'full history is replayed');
    const after = rows(ctx.projectDb);
    assert.equal(after.length, before + 1, 'a bare Continue persists no user row');
    assert.equal(after.at(-1).content, 'Finished after continue.');
    ws.close();
  } finally {
    ctx.cleanup();
  }
});

test('B7: continue requires an existing session', async () => {
  const ctx = await start({ script: () => ({ text: 'x' }) });
  try {
    const { ws } = await connect(ctx.port);
    send(ws, 'chat.send', { agentId: AGENT_ID, content: '', continue: true });
    const err = await waitForFrame(ws, (e) => e.type === 'error');
    assert.match(JSON.stringify(err.payload), /continue requires sessionId/);
    ws.close();
  } finally {
    ctx.cleanup();
  }
});

test('R2: the step budget (100 model requests by default) warns near the end, then pauses as ceiling', async () => {
  let w: Record<string, string> = {};
  const ctx = await start({
    script: (c) => summaryOr(c, { toolCalls: [{ name: w.probe, args: { n: c.n } }] }),
  });
  w = ctx.wire;
  try {
    const { ws } = await connect(ctx.port);
    send(ws, 'chat.send', { agentId: AGENT_ID, content: 'go' });
    const done = await waitForFrame(ws, (e) => e.type === 'chat.done', 60_000);
    assert.equal(done.payload.status, 'paused');
    assert.equal(done.payload.stopReason, 'ceiling');
    assert.equal(ctx.calls.length, 101, '100 working requests + 1 summary');
    assert.equal(done.payload.detail, 'Paused: this turn reached its step limit.');
    const warned = ctx.calls.findIndex((c) => c.messages.some((m) => m.role === 'user' && m.content.includes('10 steps remain in this turn')));
    assert.equal(warned, 90, 'the warning reaches the model with 10 steps left');
    const warnings = ctx.calls.at(-1)!.messages.filter((m) => m.role === 'user' && m.content.includes('steps remain'));
    assert.equal(warnings.length, 1, 'warned once');
    ws.close();
  } finally {
    ctx.cleanup();
  }
});

/* ---------------- §3.5.2 context management ---------------- */

async function runSnapshotTurn(agentConfig: Record<string, unknown>): Promise<Ctx> {
  let w: Record<string, string> = {};
  let openedTask = '';
  let snapshotRounds = 0;
  const ctx = await start({
    browser: true,
    agentConfig,
    script: (c) => {
      const sys = c.messages[0];
      if (c.tools === undefined && sys?.content.startsWith('You compress')) return { text: 'EARLIER-SUMMARY' };
      if (c.n === 1) return { toolCalls: [{ name: w.browser_open, args: { goal: 'read hn', url: 'https://news.ycombinator.com' } }] };
      openedTask ||= taskIdOf(c);
      if (++snapshotRounds <= 8) return { toolCalls: [{ name: w.browser_snapshot, args: { taskId: openedTask } }] };
      return { text: 'done' };
    },
    device: (a) => a.action === 'snapshot'
      ? { actionId: a.actionId, ok: true, status: 'ok', resultText: `PAGE ${'y'.repeat(3000)}`, resultJson: { snapshotId: `s-${a.actionId.slice(0, 4)}`, url: 'https://news.ycombinator.com/', title: 'HN', elements: [{ ref: 'e1', role: 'link', name: 'a' }] } }
      : { actionId: a.actionId, ok: true, status: 'ok', resultJson: {} },
  });
  w = ctx.wire;
  const { ws } = await connect(ctx.port);
  ws.on('message', (d) => {
    const env = JSON.parse(d.toString());
    if (env.type === 'approval.request' && env.payload.kind === 'browser_task') {
      send(ws, 'approval.decide', { approvalId: env.payload.approvalId, decision: 'approve' });
    }
    if (env.type === 'browser.action') send(ws, 'browser.result', { actionId: env.payload.actionId, ok: true, status: 'ok' });
  });
  send(ws, 'chat.send', { agentId: AGENT_ID, content: 'read hn' });
  const done = await waitForFrame(ws, (e) => e.type === 'chat.done', 20_000);
  assert.equal(done.payload.status, 'completed', JSON.stringify(done.payload));
  ws.close();
  return ctx;
}

test('R2: snapshot results stay verbatim in the request until a compaction (nothing is cleared outside it)', async () => {
  const ctx = await runSnapshotTurn({});
  try {
    const working = ctx.calls.filter((c) => c.tools !== undefined);
    const final = working.at(-1)!;
    const toolMsgs = final.messages.filter((m) => m.role === 'tool');
    assert.equal(toolMsgs.length, 9);
    assert.ok(toolMsgs.every((m) => !m.content.startsWith('[snapshot')), 'open + 8 snapshots: every result as it was produced');
    assert.ok(!ctx.calls.some((c) => c.messages[0]?.content.startsWith('You compress')), 'no compaction under the default window');
    const persisted = rows(ctx.projectDb).filter((r: any) => r.role === 'tool' && r.blocks[0]?.toolName === 'browser_snapshot');
    assert.ok(persisted.every((r: any) => !r.content.startsWith('[snapshot')), 'persisted transcript unchanged');
    assert.ok(persisted.every((r: any) => r.blocks[0].snapshot?.domain === 'news.ycombinator.com'));
  } finally {
    ctx.cleanup();
  }
});

test('R2: compaction folds older messages into a saved summary when the prompt reaches the threshold', async () => {
  const ctx = await runSnapshotTurn({ loop: { contextWindowTokens: 2000 } });
  try {
    const compactions = ctx.calls.filter((c) => c.tools === undefined && c.messages[0]?.content.startsWith('You compress'));
    assert.ok(compactions.length >= 1, 'compaction request issued');
    const working = ctx.calls.filter((c) => c.tools !== undefined);
    const after = working.find((c) => c.messages.some((m) => m.role === 'system' && m.content.includes('EARLIER-SUMMARY')));
    assert.ok(after, 'saved summary sent');
    assert.ok(after!.messages.some((m) => m.role === 'system' && m.content.includes('EARLIER-SUMMARY') && m.content.includes('read hn')), 'goal kept verbatim');
    assert.equal(after!.messages[0].role, 'system');
    assert.ok(after!.messages.filter((m) => m.role === 'tool').length < 9, 'folded results are not sent again');
    assert.ok(rows(ctx.projectDb).filter((r: any) => r.role === 'tool').length === 9, 'persisted transcript keeps every result');
  } finally {
    ctx.cleanup();
  }
});

function taskIdOf(c: RouterCall): string {
  for (const m of c.messages) {
    if (m.role !== 'tool') continue;
    // Browser results reach the model as plain text with a `taskId: <id>` header line.
    const match = /taskId: ([0-9a-f-]{36})/.exec(m.content) ?? /"taskId":"([0-9a-f-]{36})"/.exec(m.content);
    if (match) return match[1];
  }
  return '';
}

/* ---------------- §3.1–3.3, §3.5.4, §3.7 browser flow ---------------- */

test('B7: one browser approval, scoped acts skip asks, commit still asks, cards + auto-close', async () => {
  let w: Record<string, string> = {};
  const ctx = await start({
    browser: true,
    script: (c) => {
      const tid = taskIdOf(c);
      switch (c.n) {
        case 1: return { toolCalls: [{ name: w.browser_open, args: { goal: 'read hn', url: 'https://news.ycombinator.com' } }] };
        case 2: return { toolCalls: [{ name: w.browser_act, args: { taskId: tid, ref: 'e1', kind: 'click' } }] };
        case 3: return { toolCalls: [{ name: w.browser_act, args: { taskId: tid, ref: 'e9', kind: 'click' } }] };
        default: return { text: '## Findings\n- top story' };
      }
    },
  });
  w = ctx.wire;
  try {
    const { ws, frames } = await connect(ctx.port);
    ws.on('message', (d) => {
      const env = JSON.parse(d.toString());
      if (env.type === 'approval.request') {
        // Approve the task, decline the commit.
        send(ws, 'approval.decide', { approvalId: env.payload.approvalId, decision: env.payload.kind === 'browser_task' ? 'approve' : 'reject' });
      }
      if (env.type === 'browser.action') send(ws, 'browser.result', { actionId: env.payload.actionId, ok: true, status: 'ok' });
    });
    send(ws, 'chat.send', { agentId: AGENT_ID, content: 'read hn' });
    const done = await waitForFrame(ws, (e) => e.type === 'chat.done', 20_000);
    assert.equal(done.payload.status, 'completed');

    const asks = frames.filter((f) => f.type === 'approval.request');
    assert.deepEqual(asks.map((a) => a.payload.kind), ['browser_task', 'browser_commit'], 'one task ask, no per-click asks, commit still asks');
    assert.equal(asks[0].payload.agentId, AGENT_ID, 'the ask is attributed');
    assert.equal(asks[0].payload.sessionId, done.payload.sessionId, 'the ask shows inline in the thread');
    assert.ok(frames.some((f) => f.type === 'chat.status' && f.payload.status === 'waiting_approval'));

    const toolDeltas = frames.filter((f) => f.type === 'chat.delta' && f.payload.blockType === 'tool_call').map((f) => JSON.parse(f.payload.delta));
    const openDone = toolDeltas.find((d) => d.name === 'browser_open' && d.status === 'done');
    assert.equal(openDone.serverName, 'browser');
    assert.equal(openDone.browser.domain, 'news.ycombinator.com');
    assert.match(openDone.detail, /Approved · news\.ycombinator\.com/);
    const actDone = toolDeltas.filter((d) => d.name === 'browser_act' && d.status !== 'running');
    assert.equal(actDone[0].status, 'done', 'scoped act executed without an ask');
    assert.equal(actDone[0].browser.taskId, openDone.browser.taskId);
    assert.match(actDone[1].detail, /REJECTED|declined/);

    const cards = frames.filter((f) => f.type === 'chat.delta' && f.payload.blockType === 'browser');
    const statuses = cards.map((f) => JSON.parse(f.payload.delta).status);
    assert.equal(statuses[0], 'waiting');
    assert.ok(statuses.includes('active'));
    assert.equal(statuses.at(-1), 'closed', 'auto-closed at turn end');
    assert.ok(cards.every((f) => f.payload.blockId === `browser-${openDone.browser.taskId}`), 'stable block id per task');
    const lastCard = JSON.parse(cards.at(-1).payload.delta);
    assert.deepEqual(Object.keys(lastCard).sort(), ['domain', 'mode', 'pages', 'status', 'taskId', 'title', 'url']);
    assert.ok(lastCard.pages >= 1, 'B8: closed card carries the pages count');

    assert.equal(ctx.store.get(openDone.browser.taskId)!.status, 'closed');
    assert.ok(ctx.deviceActions.some((a) => a.action === 'close'), 'browser_close dispatched by cleanup');
    const final = rows(ctx.projectDb).at(-1);
    assert.equal(final.content, '## Findings\n- top story');
    assert.equal(final.blocks[0].type, 'browser');
    assert.equal(final.blocks[0].status, 'closed', 'history restores the card');
    ws.close();
  } finally {
    ctx.cleanup();
  }
});

/* ---------------- chat.cancel ---------------- */

test('B7: chat.cancel aborts the turn, expires its pending ask, never echoes', async () => {
  let w: Record<string, string> = {};
  const ctx = await start({
    sideEffect: true,
    script: (c) => (c.n === 1 ? { toolCalls: [{ name: w.send_email, args: { to: 'x' } }] } : { text: 'should not happen' }),
  });
  w = ctx.wire;
  try {
    const { ws } = await connect(ctx.port);
    send(ws, 'chat.send', { agentId: AGENT_ID, content: 'email' });
    const ask = await waitForFrame(ws, (e) => e.type === 'approval.request');
    const sessionId = ask.payload.sessionId;
    send(ws, 'chat.cancel', { agentId: AGENT_ID, sessionId });
    const cancelled = await waitForFrame(ws, (e) => e.type === 'chat.cancelled');
    assert.equal(cancelled.payload.ok, true);
    const done = await waitForFrame(ws, (e) => e.type === 'chat.done', 5_000);
    assert.equal(done.payload.status, 'failed');
    assert.equal(done.payload.stopReason, 'stopped');
    assert.equal(done.payload.error.code, 'CHAT_CANCELLED');
    assert.equal(ctx.approvals.get(ask.payload.approvalId)!.status, 'expired');
    const r = rows(ctx.projectDb);
    assert.deepEqual(r.map((x: any) => x.role), ['user', 'assistant', 'tool']);
    assert.equal(JSON.parse(r[2].content).error, 'CANCELLED');
    assert.equal(ctx.calls.length, 1, 'no further model request and no echo');

    send(ws, 'chat.cancel', { agentId: AGENT_ID, sessionId });
    const again = await waitForFrame(ws, (e) => e.type === 'chat.cancelled');
    assert.equal(again.payload.ok, false);
    assert.equal(again.payload.reason, 'NO_ACTIVE_TURN');
    ws.close();
  } finally {
    ctx.cleanup();
  }
});

/* ---------------- §3.8 per-agent model ---------------- */

test('B7: agent model is tried first, then the agent group as fallback; explicit route wins', async () => {
  const ctx = await start({
    agentConfig: { modelGroup: '@reasoning', model: { provider: 'kilo', model: 'some/model:free' } },
    script: () => ({ text: 'ok' }),
  });
  try {
    const { ws } = await connect(ctx.port);
    send(ws, 'chat.send', { agentId: AGENT_ID, content: 'hi' });
    await waitForFrame(ws, (e) => e.type === 'chat.done');
    const g = ctx.calls[0].group;
    assert.equal(g.id, 'agent/kilo/some/model:free');
    assert.deepEqual(g.candidates[0], { provider: 'kilo', model: 'some/model:free', isFree: true });
    assert.equal(g.candidates[1].provider, 'opencode');
    assert.equal(g.candidates[1].model, 'deepseek-v4.1-flash-free', 'fallback is the agent group (@reasoning)');

    send(ws, 'chat.send', { agentId: AGENT_ID, content: 'hi', route: { kind: 'model_group', group: '@fast' } });
    await waitForFrame(ws, (e) => e.type === 'chat.done' && ctx.calls.length === 2);
    assert.equal(ctx.calls[1].group.id, '@fast');
    ws.close();
  } finally {
    ctx.cleanup();
  }
});

test('B7: agents.update validates model and preserves unrelated config fields', async () => {
  const ctx = await start({ agentConfig: { modelGroup: '@fast', keep: 1 }, script: () => ({ text: 'ok' }) });
  const stored = () => JSON.parse(ctx.globalDb.query('SELECT config_json FROM agents WHERE id = ?', AGENT_ID)[0].config_json);
  try {
    const { ws } = await connect(ctx.port);
    send(ws, 'agents.update', { agentId: AGENT_ID, model: { provider: 'kilo', model: 'a/b' } });
    assert.equal((await waitForFrame(ws, (e) => e.type === 'agents.updated')).payload.ok, true);
    assert.deepEqual(stored(), { modelGroup: '@fast', keep: 1, model: { provider: 'kilo', model: 'a/b' } });

    send(ws, 'agents.update', { agentId: AGENT_ID, model: { provider: 'nope', model: 'x' } });
    const bad = await waitForFrame(ws, (e) => e.type === 'agents.updated');
    assert.equal(bad.payload.ok, false);
    assert.equal(bad.payload.reason, 'INVALID_AGENT_CONFIG');

    send(ws, 'agents.update', { agentId: AGENT_ID, configJson: JSON.stringify({ modelGroup: 'pro', keep: 2, model: null }) });
    assert.equal((await waitForFrame(ws, (e) => e.type === 'agents.updated')).payload.ok, true);
    assert.deepEqual(stored(), { modelGroup: '@reasoning', keep: 2, model: null });

    send(ws, 'agents.update', { agentId: AGENT_ID, configJson: JSON.stringify({ model: 'kilo/x' }) });
    assert.equal((await waitForFrame(ws, (e) => e.type === 'agents.updated')).payload.ok, false);
    ws.close();
  } finally {
    ctx.cleanup();
  }
});

test('B7: models.list returns the catalog from mocked provider endpoints (no network)', async () => {
  const fetchStub = (async (url: string) => new Response(JSON.stringify({ data: [{ id: `${new URL(url).hostname}/m:free` }] }), { status: 200 })) as unknown as typeof fetch;
  const ctx = await start({ script: () => ({ text: 'ok' }), modelCatalog: new ModelCatalog({ fetch: fetchStub }) });
  try {
    const { ws } = await connect(ctx.port);
    send(ws, 'models.list', {});
    const res = await waitForFrame(ws, (e) => e.type === 'models.list');
    const ids = res.payload.providers.map((p: any) => p.id);
    assert.ok(ids.includes('kilo') && ids.includes('opencode'), 'keyless providers always listed');
    const kilo = res.payload.providers.find((p: any) => p.id === 'kilo');
    assert.deepEqual(kilo.models, [{ id: 'ai-gateway.kilo.ai/m:free', name: 'ai-gateway.kilo.ai/m:free', free: true }]);
    assert.equal(kilo.keyless, true);

    send(ws, 'models.list', { provider: 'kilo' });
    const one = await waitForFrame(ws, (e) => e.type === 'models.list');
    assert.deepEqual(one.payload.providers.map((p: any) => p.id), ['kilo']);
    ws.close();
  } finally {
    ctx.cleanup();
  }
});

/* ---------------- review regressions ---------------- */

test('B7 regression: unknown-tool and bad-args calls persist tool rows; orphaned history is sanitized', async () => {
  let w: Record<string, string> = {};
  const ctx = await start({
    script: (c) => {
      if (c.n === 1) return { toolCalls: [{ name: 'nope.missing', args: {} }] };
      if (c.n === 2) return { toolCalls: [{ name: w.probe, args: {} }] };
      return { text: 'ok' };
    },
  });
  w = ctx.wire;
  try {
    const { ws } = await connect(ctx.port);
    send(ws, 'chat.send', { agentId: AGENT_ID, content: 'go' });
    const done = await waitForFrame(ws, (e) => e.type === 'chat.done');
    const r = rows(ctx.projectDb);
    assert.deepEqual(r.map((x: any) => x.role), ['user', 'assistant', 'tool', 'assistant', 'tool', 'assistant']);
    assert.equal(JSON.parse(r[2].content).error, 'UNKNOWN_TOOL');
    assert.equal(r[2].blocks[0].callId, r[1].blocks[0].callId);

    // Seed a broken legacy row: an assistant tool call with no tool result.
    ctx.projectDb.run(
      'INSERT INTO messages (id, session_id, role, content, blocks_json, tokens, ts, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      'orphan-row', done.payload.sessionId, 'assistant', '', JSON.stringify([{ type: 'tool_call', callId: 'orphan-call', name: 'x.y', arguments: '{}' }]), 0, Date.now(), 999,
    );
    send(ws, 'chat.send', { agentId: AGENT_ID, sessionId: done.payload.sessionId, content: 'again' });
    await waitForFrame(ws, (e) => e.type === 'chat.done' && e.payload.messageId !== done.payload.messageId);
    const req = ctx.calls.at(-1)!.messages;
    const orphanResult = req.find((m) => m.role === 'tool' && m.toolCallId === 'orphan-call');
    assert.equal(JSON.parse(orphanResult!.content).error, 'INTERRUPTED', 'a call without a result gets a synthetic one');
    const callIds = new Set(req.flatMap((m) => m.toolCalls?.map((t) => t.callId) ?? []));
    for (const m of req.filter((x) => x.role === 'tool')) assert.ok(callIds.has(m.toolCallId!), 'every tool result has its call');
    ws.close();
  } finally {
    ctx.cleanup();
  }
});

test('B7 regression: bad JSON arguments persist a tool row', async () => {
  let w: Record<string, string> = {};
  let n = 0;
  const router = {
    async *streamWithFallback() {
      n++;
      if (n === 1) { yield { type: 'complete', toolCalls: [{ callId: 'bad-1', name: w.probe, arguments: '{not json' }] }; return; }
      yield { type: 'text', delta: 'ok' };
      yield { type: 'complete', toolCalls: [] };
    },
  };
  const ctx = await start({ script: () => ({ text: 'unused' }) });
  w = ctx.wire;
  (ctx.bridge as any).router = router;
  try {
    const { ws } = await connect(ctx.port);
    send(ws, 'chat.send', { agentId: AGENT_ID, content: 'go' });
    await waitForFrame(ws, (e) => e.type === 'chat.done');
    const r = rows(ctx.projectDb);
    assert.deepEqual(r.map((x: any) => x.role), ['user', 'assistant', 'tool', 'assistant']);
    assert.equal(r[2].blocks[0].callId, 'bad-1');
    assert.equal(r[2].blocks[0].ok, false);
    ws.close();
  } finally {
    ctx.cleanup();
  }
});

test('B7 regression: owner stop racing a guard ends stopped, without summary or echo', async () => {
  let w: Record<string, string> = {};
  let sock: WebSocket | undefined;
  let session = '';
  let probes = 0;
  const ctx = await start({
    script: (c) => summaryOr(c, { toolCalls: [{ name: w.probe, args: { n: c.n } }] }),
    probe: async () => {
      // Yield to I/O so the client sees chat.created (a scripted router never does).
      await new Promise((r) => setTimeout(r, 20));
      probes++;
      if (probes === 3) {
        send(sock!, 'chat.cancel', { agentId: AGENT_ID, sessionId: session });
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error('boom');
    },
  } as any);
  w = ctx.wire;
  try {
    const { ws } = await connect(ctx.port);
    sock = ws;
    ws.on('message', (d) => { const e = JSON.parse(d.toString()); if (e.type === 'chat.created') session = e.payload.sessionId; });
    send(ws, 'chat.send', { agentId: AGENT_ID, content: 'go' });
    const done = await waitForFrame(ws, (e) => e.type === 'chat.done', 10_000);
    assert.equal(done.payload.status, 'failed');
    assert.equal(done.payload.stopReason, 'stopped');
    assert.ok(!ctx.calls.some((c) => c.messages.at(-1)?.content === PAUSE_SUMMARY_PROMPT), 'no summary after stop');
    const r = rows(ctx.projectDb);
    assert.ok(!r.some((x: any) => x.role === 'assistant' && x.content === 'go'), 'nothing echoed');
    ws.close();
  } finally {
    ctx.cleanup();
  }
});

test('B7 regression: owner takeover results never count toward stuck/failing; failed handler results show as errors', async () => {
  let w: Record<string, string> = {};
  const ctx = await start({
    script: (c) => (c.n <= 6 ? { toolCalls: [{ name: w.probe, args: { same: true } }] } : { text: 'resumed after takeover' }),
    probe: () => ({ ok: false, status: 'waiting_owner', error: 'TAKEOVER_ACTIVE', text: 'Owner has taken over the browser' }),
  });
  w = ctx.wire;
  try {
    const { ws, frames } = await connect(ctx.port);
    send(ws, 'chat.send', { agentId: AGENT_ID, content: 'go' });
    const done = await waitForFrame(ws, (e) => e.type === 'chat.done', 10_000);
    assert.equal(done.payload.status, 'completed');
    assert.equal(done.payload.stopReason, 'completed');
    const chips = frames.filter((f) => f.type === 'chat.delta' && f.payload.blockType === 'tool_call').map((f) => JSON.parse(f.payload.delta)).filter((d) => d.status !== 'running');
    assert.ok(chips.every((d) => d.status === 'error'), 'handler ok:false is shown as an error chip');
    const toolRows = rows(ctx.projectDb).filter((x: any) => x.role === 'tool');
    assert.ok(toolRows.every((x: any) => x.blocks[0].ok === false), 'persisted tool_result.ok reflects the handler');
    ws.close();
  } finally {
    ctx.cleanup();
  }
});

test('B7 regression: compaction on Continue keeps the real owner goal, not the injected note', async () => {
  let w: Record<string, string> = {};
  let phase = 1;
  const ctx = await start({
    agentConfig: { loop: { contextWindowTokens: 2000 } },
    script: (c) => {
      if (c.tools === undefined && c.messages[0]?.content.startsWith('You compress')) return { text: 'EARLIER' };
      if (c.tools === undefined && c.messages.at(-1)?.content === PAUSE_SUMMARY_PROMPT) return { text: 'SUMMARY' };
      if (phase === 1) return { toolCalls: [{ name: w.probe, args: { same: true } }] };
      const rounds = c.messages.filter((m) => m.role === 'tool').length;
      return rounds < 40 && ++phase < 10 ? { toolCalls: [{ name: w.probe, args: { p: phase } }] } : { text: 'done' };
    },
    probe: (args) => ({ blob: 'z'.repeat(1500), args }),
  });
  w = ctx.wire;
  try {
    const { ws } = await connect(ctx.port);
    send(ws, 'chat.send', { agentId: AGENT_ID, content: 'GOAL-TEXT' });
    const first = await waitForFrame(ws, (e) => e.type === 'chat.done', 10_000);
    assert.equal(first.payload.stopReason, 'stuck');
    phase = 2;
    const mark = ctx.calls.length;
    send(ws, 'chat.send', { agentId: AGENT_ID, sessionId: first.payload.sessionId, content: '', continue: true });
    const second = await waitForFrame(ws, (e) => e.type === 'chat.done' && e.payload.messageId !== first.payload.messageId, 10_000);
    assert.equal(second.payload.status, 'completed');
    const cont = ctx.calls.slice(mark);
    assert.ok(cont.some((c) => c.messages[0]?.content.startsWith('You compress')), 'compaction ran during the continue turn');
    for (const c of cont.filter((x) => x.tools !== undefined)) {
      assert.ok(c.messages.some((m) => (m.role === 'user' && m.content === 'GOAL-TEXT') || (m.role === 'system' && m.content.includes('GOAL-TEXT'))), 'owner goal kept verbatim');
    }
    ws.close();
  } finally {
    ctx.cleanup();
  }
});

test('B7 regression: owner stop during the pause-summary request reports stopped, not paused', async () => {
  let w: Record<string, string> = {};
  let sock: WebSocket | undefined;
  let session = '';
  let n = 0;
  const ctx = await start({ script: () => ({ text: 'unused' }), probe: () => ({ same: 'result' }) });
  w = ctx.wire;
  (ctx.bridge as any).router = {
    async *streamWithFallback(_g: unknown, messages: ChatMessage[], opts: any) {
      n++;
      await new Promise((r) => setTimeout(r, 10));
      if (opts?.tools === undefined && messages.at(-1)?.content === PAUSE_SUMMARY_PROMPT) {
        send(sock!, 'chat.cancel', { agentId: AGENT_ID, sessionId: session });
        await new Promise((r) => setTimeout(r, 100));
        throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      }
      yield { type: 'complete', toolCalls: [{ callId: `s${n}`, name: w.probe, arguments: '{"same":true}' }] };
    },
  };
  try {
    const { ws } = await connect(ctx.port);
    sock = ws;
    ws.on('message', (d) => { const e = JSON.parse(d.toString()); if (e.type === 'chat.created') session = e.payload.sessionId; });
    send(ws, 'chat.send', { agentId: AGENT_ID, content: 'go' });
    const done = await waitForFrame(ws, (e) => e.type === 'chat.done', 10_000);
    assert.equal(done.payload.status, 'failed');
    assert.equal(done.payload.stopReason, 'stopped');
    assert.equal(done.payload.error.code, 'CHAT_CANCELLED');
    assert.ok(!rows(ctx.projectDb).some((x: any) => x.role === 'assistant' && x.content === 'go'), 'nothing echoed');
    ws.close();
  } finally {
    ctx.cleanup();
  }
});

test('B7 regression: offered wire names are rule-valid; bare/legacy calls resolve; history replays valid names', async () => {
  const ctx = await start({
    script: (c) => {
      if (c.n === 1) return { toolCalls: [{ name: 'probe', args: { bare: true } }] };
      if (c.n === 2) return { toolCalls: [{ name: 'definitely_missing', args: {} }] };
      return { text: 'ok' };
    },
  });
  try {
    const { ws } = await connect(ctx.port);
    send(ws, 'chat.send', { agentId: AGENT_ID, content: 'go' });
    const done = await waitForFrame(ws, (e) => e.type === 'chat.done');
    const offered = (ctx.calls[0].tools as Array<{ function: { name: string } }>).map((t) => t.function.name);
    assert.deepEqual(offered, ['probe'], 'bare name, no server uuid');
    for (const n of offered) assert.match(n, /^[a-zA-Z0-9_-]{1,64}$/);
    const r = rows(ctx.projectDb);
    assert.equal(r[2].blocks[0].ok, true, 'bare name executed');
    const missing = JSON.parse(r[4].content);
    assert.equal(missing.error, 'UNKNOWN_TOOL');
    assert.ok(missing.availableTools.includes('probe'), 'valid names listed for self-correction');

    // Legacy session rows stored `<uuid>.<tool>` names.
    const legacy = `${ctx.wire.probe}`;
    assert.ok(legacy.includes('.'));
    const sid = done.payload.sessionId;
    const ins = (id: string, role: string, content: string, blocks: unknown, seq: number) => ctx.projectDb.run(
      'INSERT INTO messages (id, session_id, role, content, blocks_json, tokens, ts, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id, sid, role, content, JSON.stringify(blocks), 0, Date.now(), seq,
    );
    ins('l1', 'assistant', '', [{ type: 'tool_call', callId: 'legacy-1', name: legacy, arguments: '{}' }], 100);
    ins('l2', 'tool', '{"ok":true}', [{ type: 'tool_result', callId: 'legacy-1', toolName: 'probe', ok: true, durationMs: 1, preview: '' }], 101);
    ins('l3', 'assistant', '', [{ type: 'tool_call', callId: 'legacy-2', name: 'gone-uuid.retired_tool', arguments: '{}' }], 102);
    ins('l4', 'tool', '{"ok":true}', [{ type: 'tool_result', callId: 'legacy-2', toolName: 'retired_tool', ok: true, durationMs: 1, preview: '' }], 103);
    send(ws, 'chat.send', { agentId: AGENT_ID, sessionId: sid, content: 'again' });
    await waitForFrame(ws, (e) => e.type === 'chat.done' && e.payload.messageId !== done.payload.messageId);
    const replayed = ctx.calls.at(-1)!.messages.flatMap((m) => m.toolCalls ?? []);
    assert.equal(replayed.find((t) => t.callId === 'legacy-1')?.name, 'probe', 'legacy name mapped to the current wire name');
    assert.equal(replayed.find((t) => t.callId === 'legacy-2')?.name, 'gone-uuid_retired_tool', 'unknown legacy name sanitized');
    for (const t of replayed) assert.match(t.name, /^[a-zA-Z0-9_-]{1,64}$/);
    ws.close();
  } finally {
    ctx.cleanup();
  }
});

/* ---------------- B8 §6.2–6.4 takeover over the bridge ---------------- */

function takeoverScript(w: () => Record<string, string>, after: (c: RouterCall) => ReturnType<Script>): Script {
  let openedTask = '';
  return (c) => {
    if (c.n === 1) return { toolCalls: [{ name: w().browser_open, args: { goal: 'log in', url: 'https://news.ycombinator.com' } }] };
    openedTask ||= taskIdOf(c);
    if (c.n === 2) return { toolCalls: [{ name: w().browser_request_takeover, args: { taskId: openedTask, reason: 'login', message: 'Please log in' } }] };
    return after(c);
  };
}

function autoBrowser(ws: WebSocket, onFrame: (env: any) => void): void {
  ws.on('message', (d) => {
    const env = JSON.parse(d.toString());
    if (env.type === 'approval.request' && env.payload.kind === 'browser_task') {
      send(ws, 'approval.decide', { approvalId: env.payload.approvalId, decision: 'approve' });
    }
    if (env.type === 'browser.action') send(ws, 'browser.result', { actionId: env.payload.actionId, ok: true, status: 'ok' });
    onFrame(env);
  });
}

test('B8: takeover blocks the turn (waiting_owner, needs_you card, notification) and resumes on hand-back with the note', async () => {
  let w: Record<string, string> = {};
  let resultSeen = '';
  const ctx = await start({
    browser: true,
    script: takeoverScript(() => w, (c) => {
      const last = c.messages.at(-1)!;
      if (c.n === 3) { resultSeen = last.content; return { text: '## Secure area\nYou logged into a secure area!' }; }
      return { text: 'unexpected' };
    }),
  });
  w = ctx.wire;
  try {
    const { ws, frames } = await connect(ctx.port);
    let taskId = '';
    autoBrowser(ws, (env) => {
      if (env.type === 'browser.takeover') {
        taskId = env.payload.taskId;
        // Owner opens the browser, navigates, then hands back with a note.
        send(ws, 'browser.mode', { taskId, mode: 'HUMAN', reason: 'owner', at: Date.now() });
        send(ws, 'browser.event', { taskId, type: 'page', url: 'https://news.ycombinator.com/login', title: 'Login', at: Date.now() });
        setTimeout(() => send(ws, 'browser.mode', { taskId, mode: 'AGENT', reason: 'hand_back', note: 'Logged in as tomsmith', at: Date.now() }), 80);
      }
    });
    send(ws, 'chat.send', { agentId: AGENT_ID, content: 'log in please' });
    const done = await waitForFrame(ws, (e) => e.type === 'chat.done', 10_000);
    assert.equal(done.payload.status, 'completed');

    const takeover = frames.find((f) => f.type === 'browser.takeover')!.payload;
    assert.equal(takeover.agentName, 'B7 Agent');
    assert.equal(takeover.notificationTitle, 'B7 Agent needs you in the browser — login on news.ycombinator.com');
    assert.equal(takeover.deepLink, `pocketagents://browser/${taskId}`);
    assert.ok(frames.some((f) => f.type === 'chat.status' && f.payload.status === 'waiting_owner'), 'waiting_owner chat.status');
    const modes = frames.filter((f) => f.type === 'browser.mode').map((f) => f.payload.mode);
    assert.deepEqual(modes, ['PAUSED', 'HUMAN', 'AGENT', 'CLOSED'], 'every mode change went through the state machine (CLOSED = turn-end cleanup)');
    const cards = frames.filter((f) => f.type === 'chat.delta' && f.payload.blockType === 'browser').map((f) => JSON.parse(f.payload.delta));
    const statuses = cards.map((c) => c.status);
    assert.ok(statuses.includes('needs_you') && statuses.includes('owner'), statuses.join(','));
    const needs = cards.find((c) => c.status === 'needs_you');
    assert.equal(needs.reason, 'login');
    assert.ok(cards.some((c) => c.url === 'https://news.ycombinator.com/login' && c.title === 'Login'), 'page event updates the card');
    assert.equal(statuses.at(-1), 'closed');
    assert.match(resultSeen, /Owner handed back\.\nOwner note: Logged in as tomsmith/);
    assert.match(resultSeen, /Interactive elements/, 'fresh snapshot attached');
    // Owner time is not agent failure: the turn was not paused by a guard.
    assert.equal(done.payload.stopReason, 'completed');
    ws.close();
  } finally {
    ctx.cleanup();
  }
});

test('B8: owner Stop during takeover resolves REJECTED and the turn continues to a final answer', async () => {
  let w: Record<string, string> = {};
  let resultSeen = '';
  const ctx = await start({
    browser: true,
    script: takeoverScript(() => w, (c) => {
      resultSeen = c.messages.at(-1)!.content;
      return { text: 'The owner stopped the browser, so I could not finish.' };
    }),
  });
  w = ctx.wire;
  try {
    const { ws } = await connect(ctx.port);
    autoBrowser(ws, (env) => {
      if (env.type === 'browser.takeover') send(ws, 'browser.action', { actionId: 'stop-1', action: 'close', taskId: env.payload.taskId });
    });
    send(ws, 'chat.send', { agentId: AGENT_ID, content: 'log in please' });
    const done = await waitForFrame(ws, (e) => e.type === 'chat.done', 10_000);
    assert.equal(done.payload.status, 'completed');
    assert.match(resultSeen, /REJECTED|stopped the browser task/);
    assert.equal(rows(ctx.projectDb).at(-1).content, 'The owner stopped the browser, so I could not finish.');
    ws.close();
  } finally {
    ctx.cleanup();
  }
});

test('B8: owner takeover mid-run blocks later calls; repeated owner-held time never trips the guards', async () => {
  let w: Record<string, string> = {};
  let openedTask = '';
  let snaps = 0;
  const ctx = await start({
    browser: true,
    script: (c) => {
      if (c.n === 1) return { toolCalls: [{ name: w.browser_open, args: { goal: 'read', url: 'https://news.ycombinator.com' } }] };
      openedTask ||= taskIdOf(c);
      // Distinct args per call: identical repeats would (correctly) trip the stuck rule.
      if (++snaps <= 4) return { toolCalls: [{ name: w.browser_snapshot, args: { taskId: openedTask, maxChars: 1000 + snaps } }] };
      return { text: 'done' };
    },
    deviceDelayMs: 40,
  });
  w = ctx.wire;
  try {
    const { ws, frames } = await connect(ctx.port);
    let tookOver = false;
    autoBrowser(ws, (env) => {
      // After the open's first card turns active, the owner taps Take over.
      if (!tookOver && env.type === 'chat.delta' && env.payload.blockType === 'browser' && JSON.parse(env.payload.delta).status === 'active') {
        tookOver = true;
        const id = JSON.parse(env.payload.delta).taskId;
        send(ws, 'browser.mode', { taskId: id, mode: 'HUMAN', reason: 'owner', at: Date.now() });
        setTimeout(() => send(ws, 'browser.mode', { taskId: id, mode: 'AGENT', reason: 'hand_back', note: 'all yours', at: Date.now() }), 150);
      }
    });
    send(ws, 'chat.send', { agentId: AGENT_ID, content: 'read' });
    const done = await waitForFrame(ws, (e) => e.type === 'chat.done', 10_000);
    assert.equal(done.payload.status, 'completed');
    assert.ok(frames.some((f) => f.type === 'chat.status' && f.payload.status === 'waiting_owner'));
    const toolRows = rows(ctx.projectDb).filter((r: any) => r.role === 'tool' && r.blocks[0].toolName === 'browser_snapshot');
    assert.ok(toolRows.some((r: any) => /Owner handed back\.\nOwner note: all yours/.test(r.content)), 'blocked call ran after hand-back with the note');
    assert.ok(toolRows.every((r: any) => r.blocks[0].ok === true), 'no waiting_owner failures reached the model');
    ws.close();
  } finally {
    ctx.cleanup();
  }
});

test('stale task: the device lost the WebView mid-turn; the agent is told to browser_open again, not TAKEOVER_ACTIVE', async () => {
  let w: Record<string, string> = {};
  let openedTask = '';
  let snapshots = 0;
  let gone = '';
  const ctx = await start({
    browser: true,
    script: (c) => {
      if (c.n === 1) return { toolCalls: [{ name: w.browser_open, args: { goal: 'list gigs', url: 'https://news.ycombinator.com' } }] };
      openedTask ||= taskIdOf(c);
      if (c.n === 2) return { toolCalls: [{ name: w.browser_snapshot, args: { taskId: openedTask } }] };
      gone = c.messages.at(-1)!.content;
      return { text: 'The browser restarted; I will open a new task.' };
    },
    device: (a) => {
      if (a.action === 'snapshot' && ++snapshots > 1) return { actionId: a.actionId, ok: false, status: 'error', error: 'NO_PAGE' };
      if (a.action === 'snapshot') {
        return { actionId: a.actionId, ok: true, status: 'ok', resultText: 'HN', resultJson: { snapshotId: 's1', url: 'https://news.ycombinator.com/', title: 'HN', elements: [] } };
      }
      return { actionId: a.actionId, ok: true, status: 'ok', resultJson: {} };
    },
  });
  w = ctx.wire;
  try {
    const { ws, frames } = await connect(ctx.port);
    autoBrowser(ws, () => {});
    send(ws, 'chat.send', { agentId: AGENT_ID, content: 'list my gigs' });
    const done = await waitForFrame(ws, (e) => e.type === 'chat.done', 10_000);
    assert.equal(done.payload.status, 'completed');
    assert.match(gone, /TASK_GONE|browser_open/);
    assert.doesNotMatch(gone, /TAKEOVER_ACTIVE/);
    assert.equal(ctx.store.get(openedTask)!.status, 'closed');
    assert.ok(frames.some((f) => f.type === 'browser.task' && f.payload.op === 'close' && f.payload.taskId === openedTask), 'device told to drop the task');
    const cards = frames.filter((f) => f.type === 'chat.delta' && f.payload.blockType === 'browser').map((f) => JSON.parse(f.payload.delta));
    assert.equal(cards.at(-1).status, 'closed');
    ws.close();
  } finally {
    ctx.cleanup();
  }
});

test('B8: approval.request carries human copy and agentName for browser asks', async () => {
  let w: Record<string, string> = {};
  const ctx = await start({
    browser: true,
    script: (c) => (c.n === 1 ? { toolCalls: [{ name: w.browser_open, args: { goal: 'read hn', url: 'https://news.ycombinator.com' } }] } : { text: 'ok' }),
  });
  w = ctx.wire;
  try {
    const { ws } = await connect(ctx.port);
    send(ws, 'chat.send', { agentId: AGENT_ID, content: 'read' });
    const ask = await waitForFrame(ws, (e) => e.type === 'approval.request');
    assert.equal(ask.payload.summary, 'B7 Agent wants to browse news.ycombinator.com');
    assert.equal(ask.payload.prompt, 'Let B7 Agent browse news.ycombinator.com?');
    assert.equal(ask.payload.agentName, 'B7 Agent');
    assert.equal(ask.payload.payload.goal, 'read hn', 'goal line stays available');
    assert.equal(ask.payload.payload.durationMin, 15, 'duration chip stays available');
    send(ws, 'approvals.list', {});
    const list = await waitForFrame(ws, (e) => e.type === 'approvals.list');
    const row = list.payload.approvals.find((a: any) => a.approvalId === ask.payload.approvalId);
    assert.equal(row.agentName, 'B7 Agent');
    assert.equal(row.summary, 'B7 Agent wants to browse news.ycombinator.com');
    send(ws, 'approval.decide', { approvalId: ask.payload.approvalId, decision: 'reject' });
    await waitForFrame(ws, (e) => e.type === 'chat.done', 5_000);
    ws.close();
  } finally {
    ctx.cleanup();
  }
});
