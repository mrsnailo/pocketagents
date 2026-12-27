import test from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserTools, createBrowserApprovalScope } from '../../src/browser/tools.ts';
import { registerBrowserServer } from '../../src/browser/register.ts';
import { InMemoryBrowserTaskStore, type BrowserTask } from '../../src/browser/tasks.ts';
import type { BrowserAction, BrowserResult } from '../../src/browser/index.ts';
import { NotesManager } from '../../src/memory/index.ts';
import { DbConfigManager } from '../../src/config/index.ts';
import { ApprovalManager } from '../../src/approval/index.ts';
import { UsageManager } from '../../src/usage/index.ts';
import { McpManager, InMemorySecretStore, type ToolCallEvent } from '../../src/mcp/index.ts';
import { ToolGateway } from '../../src/tools/gateway.ts';
import {
  StuckDetector, LoopGuards, parseAgentLoopConfig,
  awaitApprovalOutcome, snapshotStub, DEFAULT_TURN_TOKEN_BUDGET, DEFAULT_CONTEXT_WINDOW_TOKENS,
} from '../../src/chat/tool-loop.ts';
import { sanitizeToolTranscript, openCallResult, buildToolRequest, resolveToolCallName, sanitizeWireName, WIRE_NAME_RULE } from '../../src/chat/tool-loop.ts';
import { Bridge } from '../../src/bridge/index.ts';
import { ModelCatalog, validateAgentModel, parseModelsResponse, modelsEndpoint } from '../../src/router/models.ts';
import type { ChatMessage } from '../../src/router/client.ts';
import { createTempDb } from '../helpers/test-utils.ts';

const cleanups: Array<() => void> = [];
test.afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function deps() {
  const g = createTempDb('global');
  const p = createTempDb('project');
  cleanups.push(g.cleanup, p.cleanup);
  return { globalDb: g.db, notesManager: new NotesManager(p.db, 'p1'), configManager: new DbConfigManager(g.db) };
}

function task(overrides: Partial<BrowserTask> = {}): BrowserTask {
  return {
    taskId: 'task-1', agentId: 'agent-a', sessionId: 'sess-a', goal: 'read the news',
    domains: ['news.ycombinator.com'], space: 'ephemeral', spaceKey: 'task-1', status: 'active',
    approvalId: 'ap-1', createdAt: Date.now(), expiresAt: Date.now() + 60_000, lastSnapshot: null,
    mode: 'AGENT', httpHosts: [], flowHintShown: true, ...overrides,
  } as BrowserTask;
}

const snapshotResult = (action: BrowserAction): BrowserResult => ({
  actionId: action.actionId, ok: true, status: 'ok',
  resultText: 'Hacker News\nInteractive elements (act by ref):\n[e1] link "new"',
  resultJson: { snapshotId: 's1', url: 'https://news.ycombinator.com/', title: 'Hacker News', elements: [{ ref: 'e1', role: 'link', name: 'new' }] },
});

/* ---------------- §3.1 context threading ---------------- */

test('ctx threading: gateway → manager → bundled handler carries agentId/sessionId/notify', async () => {
  const { globalDb } = deps();
  const mcp = new McpManager(globalDb, new InMemorySecretStore());
  const gateway = new ToolGateway({ db: globalDb, mcpManager: mcp, usageManager: new UsageManager(globalDb) });
  const server = mcp.upsertServer({ name: 'browser', kind: 'bundled', enabled: true });
  const seen: any[] = [];
  registerBrowserServer(mcp, { browser_snapshot: async (_args: any, ctx: any) => { seen.push(ctx); return { ok: true }; } }, {}, {});
  gateway.registerTool(server.serverId, 'browser_snapshot', { sideEffecting: false, mutatesProject: false });
  const now = Date.now();
  globalDb.run(`INSERT OR IGNORE INTO projects (id, name, created_at) VALUES ('p1', 'P', ?)`, now);
  globalDb.run(`INSERT INTO agents (id, project_id, name, description, instructions, created_at, updated_at) VALUES ('agent-a', 'p1', 'A', '', '', ?, ?)`, now, now);
  mcp.attachServerForAgent('agent-a', server.serverId);
  const events: ToolCallEvent[] = [];
  const res = await gateway.callTool('agent-a', server.serverId, 'browser_snapshot', { taskId: 't' }, { sessionId: 'sess-a', notify: (e) => events.push(e) });
  assert.equal(res.ok, true);
  assert.equal(seen[0].agentId, 'agent-a');
  assert.equal(seen[0].sessionId, 'sess-a');
  assert.ok(seen[0].signal instanceof AbortSignal);
  seen[0].notify({ type: 'approval_wait', state: 'waiting', approvalId: 'x' });
  assert.equal(events.length, 1);
});

test('browser_open stamps the task and its ask with agentId/sessionId', async () => {
  const { notesManager, configManager } = deps();
  const store = new InMemoryBrowserTaskStore();
  const inputs: any[] = [];
  const pending = async (input: any) => { inputs.push(input); return { status: 'pending', approvalId: input.approvalId } as any; };
  const tools = createBrowserTools({ dispatchAction: async (a) => ({ actionId: a.actionId, ok: true }), requestApproval: pending }, store, pending, () => {}, () => {}, notesManager, configManager);
  const res = await tools.browser_open({ goal: 'read the news', url: 'https://news.ycombinator.com' } as any, { agentId: 'agent-a', sessionId: 'sess-a' } as any);
  assert.equal(res.status, 'waiting_approval', 'without awaitDecision the legacy non-blocking contract holds');
  const t = store.get(res.taskId!)!;
  assert.equal(t.agentId, 'agent-a');
  assert.equal(t.sessionId, 'sess-a');
  assert.equal(inputs[0].agentId, 'agent-a');
  assert.equal(inputs[0].sessionId, 'sess-a');
  assert.equal(inputs[0].payload.agentId, 'agent-a');
});

/* ---------------- §3.2 scoped approval ---------------- */

test('browser approval scope covers navigate/act/takeover only for the owning agent of an active task', () => {
  const store = new InMemoryBrowserTaskStore();
  store.set(task());
  const scope = createBrowserApprovalScope(store);
  const own = { agentId: 'agent-a', sessionId: 'sess-a' };
  assert.equal(scope('browser_act', { taskId: 'task-1' }, own), 'ap-1');
  assert.equal(scope('browser_navigate', { taskId: 'task-1' }, own), 'ap-1');
  assert.equal(scope('browser_request_takeover', { taskId: 'task-1' }, own), 'ap-1');
  assert.equal(scope('browser_act', { taskId: 'task-1' }, { agentId: 'agent-b', sessionId: 'sess-a' }), null, 'other agent');
  assert.equal(scope('browser_act', { taskId: 'task-1' }, { agentId: 'agent-a', sessionId: 'sess-b' }), null, 'other session');
  assert.equal(scope('browser_act', { taskId: 'task-1' }, { agentId: 'agent-a' }), null, 'no session');
  assert.equal(scope('browser_open', { taskId: 'task-1' }, own), null, 'not a scoped tool');
  assert.equal(scope('browser_act', { taskId: 'nope' }, own), null);
  store.set(task({ status: 'pending' }));
  assert.equal(scope('browser_act', { taskId: 'task-1' }, own), null, 'pending task');
  store.set(task({ expiresAt: Date.now() - 1 }));
  assert.equal(scope('browser_act', { taskId: 'task-1' }, own), null, 'expired task');
});

test('gateway.scopedApprovalFor only returns a decided (approved) approval', () => {
  const { globalDb } = deps();
  const approvals = new ApprovalManager();
  const mcp = new McpManager(globalDb, new InMemorySecretStore());
  const gateway = new ToolGateway({ db: globalDb, mcpManager: mcp, usageManager: new UsageManager(globalDb), approvalManager: approvals });
  approvals.request({ approvalId: 'ap-1', kind: 'browser_task', payload: { taskId: 'task-1' } });
  gateway.registerApprovalScope('srv', () => 'ap-1');
  assert.equal(gateway.scopedApprovalFor('srv', 'browser_act', {}, { agentId: 'a' }), null, 'pending is not a scope');
  approvals.decide('ap-1', 'approve');
  assert.equal(gateway.scopedApprovalFor('srv', 'browser_act', {}, { agentId: 'a' }), 'ap-1');
  assert.equal(gateway.scopedApprovalFor('other', 'browser_act', {}, { agentId: 'a' }), null);
});

/* ---------------- §3.3 blocking approvals ---------------- */

function blockingTools(store: InMemoryBrowserTaskStore, opts: {
  decision: 'approved' | 'rejected';
  dispatch?: (a: BrowserAction) => Promise<BrowserResult>;
  commitResult?: BrowserResult;
}) {
  const { notesManager, configManager } = deps();
  const actions: BrowserAction[] = [];
  const asks: any[] = [];
  const request = async (input: any) => { asks.push(input); return { status: 'pending', approvalId: input.approvalId } as any; };
  const dispatch = opts.dispatch ?? (async (a: BrowserAction) => (a.action === 'snapshot' ? snapshotResult(a) : { actionId: a.actionId, ok: true, status: 'ok' } as BrowserResult));
  const tools = createBrowserTools(
    { dispatchAction: async (a) => { actions.push(a); return dispatch(a); }, requestApproval: request },
    store, request, () => {}, () => {}, notesManager, configManager,
    {
      awaitDecision: async (approvalId) => {
        // Simulate the bridge activating the task on approval.
        const t = [...(store as any).tasks.values()].find((x: BrowserTask) => x.approvalId === approvalId);
        if (t && opts.decision === 'approved') { t.status = 'active'; store.set(t); }
        return opts.decision;
      },
      awaitCommitResult: async () => opts.commitResult ?? ({ actionId: 'c', ok: false, error: 'NONE' } as BrowserResult),
      claimApproval: () => {},
    },
  );
  return { tools, actions, asks };
}

test('blocking open waits for the owner, the first load, and returns the first snapshot', async () => {
  const store = new InMemoryBrowserTaskStore();
  const { tools, actions } = blockingTools(store, { decision: 'approved' });
  const events: ToolCallEvent[] = [];
  const res = await tools.browser_open({ goal: 'read the news', url: 'https://news.ycombinator.com' } as any, { agentId: 'agent-a', sessionId: 'sess-a', notify: (e: ToolCallEvent) => events.push(e) } as any);
  assert.equal(res.ok, true, res.text);
  assert.equal(res.status, 'ok');
  assert.match(res.text, /^Approved · news\.ycombinator\.com/);
  assert.match(res.text, /\[e1\] link "new"/);
  assert.deepEqual(actions.map((a) => a.action), ['wait', 'snapshot']);
  assert.equal((actions[0].options as any).waitFor, 'load');
  assert.deepEqual(events.map((e) => e.type === 'browser' ? `browser:${e.status}` : `wait:${e.state}`),
    ['browser:waiting', 'wait:waiting', 'wait:resumed', 'browser:active']);
  const active = events.at(-1) as Extract<ToolCallEvent, { type: 'browser' }>;
  assert.equal(active.title, 'Hacker News');
  assert.equal(active.url, 'https://news.ycombinator.com/');
});

test('blocking open declined returns REJECTED and closes the task', async () => {
  const store = new InMemoryBrowserTaskStore();
  const { tools } = blockingTools(store, { decision: 'rejected' });
  const res = await tools.browser_open({ goal: 'read the news', url: 'https://news.ycombinator.com' } as any, { agentId: 'agent-a', sessionId: 'sess-a' } as any);
  assert.equal(res.ok, false);
  assert.equal(res.error, 'REJECTED');
  assert.equal(store.get(res.taskId!)!.status, 'closed');
});

test('commit still asks and, once approved, returns the bridge replay outcome', async () => {
  const store = new InMemoryBrowserTaskStore();
  store.set(task({ lastSnapshot: { id: 's1', snapshotId: 's1', url: 'https://news.ycombinator.com/', source: 'news.ycombinator.com', title: 'HN', text: '', elements: [{ ref: 'e9', role: 'button', name: 'Submit', commit: true }], authWall: false } as any }));
  const after = { id: 's2', url: 'https://news.ycombinator.com/done', source: 'news.ycombinator.com', title: 'Done', text: '', elements: [], authWall: false };
  const { tools, asks } = blockingTools(store, {
    decision: 'approved',
    dispatch: async (a) => ({ actionId: a.actionId, ok: false, error: 'COMMIT_REQUIRES_APPROVAL' }),
    commitResult: { actionId: 'r', ok: true, status: 'ok', resultJson: { act: {}, after } },
  });
  const res = await tools.browser_act({ taskId: 'task-1', ref: 'e9', kind: 'click' } as any, { agentId: 'agent-a', sessionId: 'sess-a' } as any);
  assert.equal(asks.length, 1);
  assert.equal(asks[0].kind, 'browser_commit');
  assert.equal(res.ok, true, res.text);
  assert.match(res.text, /Approved and committed/);
  assert.equal(store.get('task-1')!.lastSnapshot!.url, after.url);
});

test('awaitApprovalOutcome treats edited as approved and reports aborts', async () => {
  const mk = (status: string) => ({ get: () => ({ status, expiresAt: Date.now() + 5_000 }) });
  assert.equal(await awaitApprovalOutcome(mk('edited'), 'a', undefined), 'approved');
  assert.equal(await awaitApprovalOutcome(mk('rejected'), 'a', undefined), 'rejected');
  assert.equal(await awaitApprovalOutcome(mk('expired'), 'a', undefined), 'expired');
  const c = new AbortController();
  c.abort();
  assert.equal(await awaitApprovalOutcome(mk('pending'), 'a', c.signal), 'aborted');
});

/* ---------------- §3.4/§3.5 guards ---------------- */

const step = (tool: string, args = '{}', result = 'r', ok = true) => ({ tool, args, result, ok });

test('stuck detector: same tool+args+result 4x in a row', () => {
  const d = new StuckDetector();
  assert.equal(d.record(step('t')), null);
  assert.equal(d.record(step('t')), null);
  assert.equal(d.record(step('t')), null);
  assert.equal(d.record(step('t')), 'stuck');
});

test('stuck detector: browser_wait is exempt from the repeat rule', () => {
  const d = new StuckDetector();
  for (let i = 0; i < 6; i++) assert.equal(d.record(step('browser_wait')), null);
});

test('stuck detector: same tool+args erroring 3x', () => {
  const d = new StuckDetector();
  assert.equal(d.record(step('t', '{"a":1}', 'e1', false)), null);
  assert.equal(d.record(step('t', '{"a":1}', 'e2', false)), null);
  assert.equal(d.record(step('t', '{"a":1}', 'e3', false)), 'stuck');
});

test('stuck detector: A-B-A-B alternation over 6 steps', () => {
  const d = new StuckDetector();
  const seq = ['a', 'b', 'a', 'b', 'a'];
  for (const s of seq) assert.equal(d.record(step(s)), null);
  assert.equal(d.record(step('b')), 'stuck');
});

test('3 consecutive (different) tool errors → failing; a success resets', () => {
  const d = new StuckDetector();
  assert.equal(d.record(step('a', '1', 'x', false)), null);
  assert.equal(d.record(step('b', '2', 'x', false)), null);
  assert.equal(d.record(step('c', '3', 'ok', true)), null);
  assert.equal(d.record(step('a', '4', 'x', false)), null);
  assert.equal(d.record(step('b', '5', 'x', false)), null);
  assert.equal(d.record(step('c', '6', 'x', false)), 'failing');
});

test('loop guards: varied progress never trips; ceiling and budget pause', () => {
  const d = new StuckDetector();
  for (let i = 0; i < 100; i++) assert.equal(d.record(step('t', `{"i":${i}}`, `r${i}`)), null);
  const ceiling = new LoopGuards(DEFAULT_TURN_TOKEN_BUDGET, 3);
  for (let i = 0; i < 3; i++) { assert.equal(ceiling.beforeRequest(), null); ceiling.recordRequest(1, 1); }
  assert.equal(ceiling.beforeRequest(), 'ceiling');
  const budget = new LoopGuards(100);
  budget.recordRequest(90, 20);
  assert.equal(budget.beforeRequest(), 'budget');
});

test('parseAgentLoopConfig reads loop.tokenBudget / contextWindowTokens with safe defaults', () => {
  assert.deepEqual(parseAgentLoopConfig({}), { tokenBudget: DEFAULT_TURN_TOKEN_BUDGET, contextWindowTokens: DEFAULT_CONTEXT_WINDOW_TOKENS, maxSteps: 100 });
  assert.deepEqual(parseAgentLoopConfig({ loop: { tokenBudget: 5000, contextWindowTokens: 8000, maxSteps: 12 } }), { tokenBudget: 5000, contextWindowTokens: 8000, maxSteps: 12 });
  assert.equal(parseAgentLoopConfig({ loop: { maxSteps: 5000 } }).maxSteps, 200, 'never above the hard ceiling');
  assert.equal(parseAgentLoopConfig({ loop: { tokenBudget: -1 } }).tokenBudget, DEFAULT_TURN_TOKEN_BUDGET);
});

test('a pruned snapshot result is one line naming the snapshot', () => {
  assert.equal(snapshotStub({ snapshotId: 's12', domain: 'x.com', elements: 2 }), '[snapshot s12 of x.com elided — 2 elements]');
});

/* ---------------- §3.8 models.list / agent model ---------------- */

test('ModelCatalog lists keyless providers, hides keyed providers without a key, caches 10 min', async () => {
  let now = 1_000;
  const calls: string[] = [];
  const fetchStub = (async (url: string, init?: RequestInit) => {
    calls.push(String(url));
    assert.equal((init?.headers as Record<string, string>).Authorization, String(url).includes('groq') ? 'Bearer gk' : undefined);
    if (String(url).includes('opencode')) return new Response('nope', { status: 503 });
    return new Response(JSON.stringify({ data: [
      { id: 'kilo-auto/free', name: 'Kilo Auto Free' },
      { id: 'paid/model', pricing: { prompt: '0.000001', completion: '0.000002' } },
      { id: 'zero/model', pricing: { prompt: '0', completion: '0' } },
    ] }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  const catalog = new ModelCatalog({ fetch: fetchStub, now: () => now });
  const keys: Record<string, string> = { groq: 'gk' };
  const providers = await catalog.list((p) => keys[p]);
  assert.deepEqual(providers.map((p) => p.id), ['opencode', 'kilo', 'groq']);
  const kilo = providers.find((p) => p.id === 'kilo')!;
  assert.equal(kilo.keyless, true);
  assert.equal(kilo.hasKey, false);
  assert.deepEqual(kilo.models, [
    { id: 'kilo-auto/free', name: 'Kilo Auto Free', free: true },
    { id: 'paid/model', name: 'paid/model', free: false },
    { id: 'zero/model', name: 'zero/model', free: true },
  ]);
  const opencode = providers.find((p) => p.id === 'opencode')!;
  assert.equal(opencode.error, 'MODELS_HTTP_503');
  assert.deepEqual(opencode.models, []);
  assert.equal(providers.find((p) => p.id === 'groq')!.hasKey, true);
  assert.ok(calls.includes('https://ai-gateway.kilo.ai/api/v1/models'));
  const before = calls.length;
  await catalog.list((p) => keys[p], 'kilo');
  assert.equal(calls.length, before, 'kilo served from cache');
  now += 10 * 60_000 + 1;
  await catalog.list((p) => keys[p], 'kilo');
  assert.equal(calls.length, before + 1, 'cache expired after 10 min');
});

test('models endpoints derive from chat endpoints; gemini ids drop models/ prefix', () => {
  assert.equal(modelsEndpoint('kilo'), 'https://ai-gateway.kilo.ai/api/v1/models');
  assert.equal(modelsEndpoint('anthropic'), undefined);
  assert.deepEqual(parseModelsResponse('gemini', { data: [{ id: 'models/gemini-flash-latest' }] }).map((m) => m.id), ['gemini-flash-latest']);
  assert.throws(() => parseModelsResponse('kilo', { nope: 1 }));
});

test('validateAgentModel accepts {provider, model} or null and rejects everything else', () => {
  assert.equal(validateAgentModel(null), null);
  assert.deepEqual(validateAgentModel({ provider: 'kilo', model: ' a/b:free ' }), { provider: 'kilo', model: 'a/b:free' });
  for (const bad of [{ provider: 'anthropic', model: 'x' }, { provider: 'kilo' }, { provider: 'kilo', model: '' }, { provider: 'kilo', model: 'a b' }, { provider: 'kilo', model: 'x', extra: 1 }, 'kilo/x', []]) {
    assert.throws(() => validateAgentModel(bad), /INVALID_AGENT_MODEL/, JSON.stringify(bad));
  }
});


/* ---------------- review regressions ---------------- */

test('sanitizeToolTranscript gives open tool calls a synthetic result and drops orphaned/duplicate tool results', () => {
  const out = sanitizeToolTranscript([
    { role: 'user', content: 'u' },
    { role: 'assistant', content: '', toolCalls: [{ callId: 'a', name: 'x', arguments: '{}' }, { callId: 'orphan', name: 'x', arguments: '{}' }] },
    { role: 'tool', content: 'ra', toolCallId: 'a' },
    { role: 'tool', content: 'dup', toolCallId: 'a' },
    { role: 'tool', content: 'stray', toolCallId: 'nobody' },
    { role: 'assistant', content: 'kept prose', toolCalls: [{ callId: 'lost', name: 'x', arguments: '{}' }] },
    { role: 'assistant', content: '', toolCalls: [{ callId: 'lost2', name: 'x', arguments: '{}' }] },
  ]);
  const open = openCallResult(false);
  assert.equal(JSON.parse(open).error, 'INTERRUPTED');
  assert.deepEqual(out, [
    { role: 'user', content: 'u' },
    { role: 'assistant', content: '', toolCalls: [{ callId: 'a', name: 'x', arguments: '{}' }, { callId: 'orphan', name: 'x', arguments: '{}' }] },
    { role: 'tool', content: open, toolCallId: 'orphan' },
    { role: 'tool', content: 'ra', toolCallId: 'a' },
    { role: 'assistant', content: 'kept prose', toolCalls: [{ callId: 'lost', name: 'x', arguments: '{}' }] },
    { role: 'tool', content: open, toolCallId: 'lost' },
    { role: 'assistant', content: '', toolCalls: [{ callId: 'lost2', name: 'x', arguments: '{}' }] },
    { role: 'tool', content: open, toolCallId: 'lost2' },
  ]);
});

test('edited browser_task: payload edit merges and keeps binding keys; gateway and scope accept it', () => {
  const { globalDb } = deps();
  const approvals = new ApprovalManager();
  approvals.request({ approvalId: 'ap-e', kind: 'browser_task', payload: { taskId: 'task-1', url: 'https://news.ycombinator.com', domains: ['news.ycombinator.com'], durationMin: 15, agentId: 'agent-a' } });
  const decided = approvals.decide('ap-e', 'edit', { editedPayload: { domains: ['news.ycombinator.com', 'ycombinator.com'], durationMin: 5, taskId: 'evil', url: 'https://evil.example' } });
  assert.equal(decided.status, 'edited');
  assert.deepEqual(decided.payload, { taskId: 'task-1', url: 'https://news.ycombinator.com', domains: ['news.ycombinator.com', 'ycombinator.com'], durationMin: 5, agentId: 'agent-a' });
  // Non-browser kinds keep replace semantics.
  approvals.request({ approvalId: 'ap-t', kind: 'tool_call', payload: { a: 1 } });
  assert.deepEqual(approvals.decide('ap-t', 'edit', { editedPayload: { b: 2 } }).payload, { b: 2 });

  const mcp = new McpManager(globalDb, new InMemorySecretStore());
  const gateway = new ToolGateway({ db: globalDb, mcpManager: mcp, usageManager: new UsageManager(globalDb), approvalManager: approvals });
  gateway.registerApprovalScope('srv', () => 'ap-e');
  assert.equal(gateway.scopedApprovalFor('srv', 'browser_act', {}, { agentId: 'agent-a' }), 'ap-e');
  gateway.registerApprovalScope('srv2', () => 'ap-t');
  assert.equal(gateway.scopedApprovalFor('srv2', 'browser_act', {}, { agentId: 'agent-a' }), null, 'edited tool_call is not a scope');
});

test('edited browser_task: gateway executes a scoped act under the edited task approval', async () => {
  const { globalDb } = deps();
  const now = Date.now();
  globalDb.run(`INSERT OR IGNORE INTO projects (id, name, created_at) VALUES ('p1', 'P', ?)`, now);
  globalDb.run(`INSERT INTO agents (id, project_id, name, description, instructions, created_at, updated_at) VALUES ('agent-a', 'p1', 'A', '', '', ?, ?)`, now, now);
  const approvals = new ApprovalManager();
  const mcp = new McpManager(globalDb, new InMemorySecretStore());
  const gateway = new ToolGateway({ db: globalDb, mcpManager: mcp, usageManager: new UsageManager(globalDb), approvalManager: approvals });
  const server = mcp.upsertServer({ name: 'browser', kind: 'bundled', enabled: true });
  registerBrowserServer(mcp, { browser_act: async () => ({ ok: true }) }, {}, {});
  gateway.registerTool(server.serverId, 'browser_act', { sideEffecting: true, mutatesProject: false });
  mcp.attachServerForAgent('agent-a', server.serverId, ['browser_act']);
  approvals.request({ approvalId: 'ap-e', kind: 'browser_task', payload: { taskId: 'task-1' } });
  approvals.decide('ap-e', 'edit', { editedPayload: { durationMin: 5 } });
  const res = await gateway.callTool('agent-a', server.serverId, 'browser_act', { taskId: 'task-1', ref: 'e1', kind: 'click' }, { approvalId: 'ap-e' });
  assert.equal(res.ok, true, res.error);
});

test('bridge applies edited browser_task domains from the merged payload (validated)', async () => {
  const { globalDb, configManager } = deps();
  const p = createTempDb('project');
  cleanups.push(p.cleanup);
  const store = new InMemoryBrowserTaskStore();
  store.set(task({ status: 'pending', approvalId: 'ap-x', domains: ['news.ycombinator.com'] }));
  const approvalManager = new ApprovalManager();
  const bridge = new Bridge({ port: 0, host: '127.0.0.1', token: 't', projectDb: p.db, globalDb, configManager, approvalManager, browserTaskStore: store, projectId: 'p1' } as any);
  (bridge as any).broadcastFrame = () => {};
  bridge.requestApproval({ approvalId: 'ap-x', kind: 'browser_task', toolName: 'browser_task', summary: 's', payload: { taskId: 'task-1', url: 'https://news.ycombinator.com', domains: ['news.ycombinator.com'], durationMin: 15 } });
  await (bridge as any).handleMessage({ send: () => {} }, { v: 1, id: 'm', type: 'approval.decide', ts: Date.now(), payload: { approvalId: 'ap-x', decision: 'edit', editedPayload: { domains: ['news.ycombinator.com', 'ycombinator.com'], durationMin: 5 } } });
  const t = store.get('task-1')!;
  assert.equal(t.status, 'active');
  assert.deepEqual(t.domains, ['news.ycombinator.com', 'ycombinator.com']);
  assert.ok(t.expiresAt <= Date.now() + 5 * 60_000 + 1000);
});

test('an owner-approved site is not asked again in the same chat; other chats, sites, spaces and late asks still ask', async () => {
  const { globalDb, configManager } = deps();
  const p = createTempDb('project');
  cleanups.push(p.cleanup);
  const store = new InMemoryBrowserTaskStore();
  const approvalManager = new ApprovalManager();
  const bridge = new Bridge({ port: 0, host: '127.0.0.1', token: 't', projectDb: p.db, globalDb, configManager, approvalManager, browserTaskStore: store, projectId: 'p1' } as any);
  (bridge as any).broadcastFrame = () => {};
  const opened: string[] = [];
  (bridge as any).dispatchBrowserAction = (a: BrowserAction) => { if (a.action === 'open') opened.push(a.taskId!); return Promise.resolve({ actionId: a.actionId, ok: true }); };
  const ask = (taskId: string, extra: { agentId?: string; sessionId?: string; domains?: string[]; space?: string } = {}) => {
    const agentId = extra.agentId ?? 'agent-a';
    const sessionId = extra.sessionId ?? 'sess-a';
    const domains = extra.domains ?? ['en.wikipedia.org'];
    const space = extra.space ?? 'owner';
    store.set(task({ taskId, agentId, sessionId, domains, space: space as any, status: 'pending', approvalId: 'ap-' + taskId }));
    return bridge.requestApproval({ approvalId: 'ap-' + taskId, kind: 'browser_task', toolName: 'browser_task', summary: 's', agentId, sessionId,
      payload: { taskId, url: `https://${domains[0]}/wiki/X`, domains, space, durationMin: 15, agentId, sessionId } });
  };

  assert.equal(ask('t1').status, 'pending', 'the first visit asks');
  await (bridge as any).handleMessage({ send: () => {} }, { v: 1, id: 'm1', type: 'approval.decide', ts: Date.now(), payload: { approvalId: 'ap-t1', decision: 'approve' } });

  const again = ask('t2');
  assert.equal(again.status, 'approved', 'same agent, chat, space and site: approved without asking');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(store.get('t2')!.status, 'active');
  assert.ok(opened.includes('t2'), 'the page opens');

  assert.equal(ask('t3', { sessionId: 'sess-b' }).status, 'pending', 'another chat asks');
  assert.equal(ask('t4', { domains: ['reddit.com'] }).status, 'pending', 'another site asks');
  assert.equal(ask('t5', { space: 'ephemeral' }).status, 'pending', 'incognito is a separate ask');
  assert.equal(ask('t6', { agentId: 'agent-b' }).status, 'pending', 'another agent asks');

  // Reuse never extends the window; past it, ask again.
  const grantKey = [...(bridge as any).browserGrants.keys()][0];
  (bridge as any).browserGrants.get(grantKey).until = Date.now() - 1;
  assert.equal(ask('t7').status, 'pending', 'after the window it asks again');
});

test('model catalog cache is keyed by key fingerprint and dedupes concurrent fetches', async () => {
  let fetches = 0;
  const fetchStub = (async () => { fetches++; await new Promise((r) => setTimeout(r, 10)); return new Response(JSON.stringify({ data: [{ id: 'm' }] }), { status: 200 }); }) as unknown as typeof fetch;
  const catalog = new ModelCatalog({ fetch: fetchStub });
  let key = 'k1';
  await Promise.all([catalog.list((p) => (p === 'groq' ? key : undefined), 'groq'), catalog.list((p) => (p === 'groq' ? key : undefined), 'groq')]);
  assert.equal(fetches, 1, 'concurrent requests share one fetch');
  await catalog.list((p) => (p === 'groq' ? key : undefined), 'groq');
  assert.equal(fetches, 1, 'cached for the same key');
  key = 'k2';
  await catalog.list((p) => (p === 'groq' ? key : undefined), 'groq');
  assert.equal(fetches, 2, 'a changed key is a different cache entry');
  assert.ok(!JSON.stringify([...(catalog as any).cache.keys()]).includes('k1'), 'the key itself is never a cache key');
});

test('compaction requests do not count toward the runaway ceiling', () => {
  const g = new LoopGuards(DEFAULT_TURN_TOKEN_BUDGET, 1);
  g.recordRequest(1, 1, false);
  assert.equal(g.beforeRequest(), null);
  g.recordRequest(1, 1);
  assert.equal(g.beforeRequest(), 'ceiling');
});


/* ---------------- wire names (live-emulator finding) ---------------- */

test('wire names: bare when unique, <serverName>__<tool> on collision, always rule-valid', () => {
  const { tools, index } = buildToolRequest([
    { serverId: 'b779a9ed-1444-4375-8925-174f1f42ebb1', serverName: 'browser', tool: 'browser_open', name: 'browser_open' },
    { serverId: 'u-1', serverName: 'web-search', tool: 'search', name: 'search' },
    { serverId: 'u-2', serverName: 'My Remote.MCP', tool: 'search', name: 'search' },
    { serverId: 'u-3', serverName: 'x', tool: 'a.b c', name: 'a.b c' },
    { serverId: 'u-4', serverName: 'x', tool: 'z'.repeat(80), name: 'long' },
  ]);
  const names = tools.map((t) => t.function.name);
  // R2: sent in wire-name order (code points).
  assert.deepEqual(names.slice(0, 4), ['My_Remote_MCP__search', 'a_b_c', 'browser_open', 'web-search__search']);
  assert.equal(names[4].length, 64);
  assert.equal(names[4], sanitizeWireName('z'.repeat(80)), 'stable hash suffix');
  for (const n of names) assert.match(n, WIRE_NAME_RULE);
  assert.equal(index.get('My_Remote_MCP__search')?.serverId, 'u-2');
  assert.equal(new Set(names).size, names.length);
});

test('lenient call-name resolution', () => {
  const { index } = buildToolRequest([
    { serverId: 'b779a9ed-1444-4375-8925-174f1f42ebb1', serverName: 'browser', tool: 'browser_open', name: 'browser_open' },
    { serverId: 'u-1', serverName: 'web-search', tool: 'search', name: 'search' },
    { serverId: 'u-2', serverName: 'remote', tool: 'search', name: 'search' },
  ]);
  const r = (n: string) => resolveToolCallName(index, n)?.descriptor.serverId ?? null;
  assert.equal(r('browser_open'), 'b779a9ed-1444-4375-8925-174f1f42ebb1', 'exact');
  assert.equal(r('Browser_Open'), 'b779a9ed-1444-4375-8925-174f1f42ebb1', 'case-insensitive');
  assert.equal(r('functions.browser_open'), 'b779a9ed-1444-4375-8925-174f1f42ebb1', 'functions. prefix');
  assert.equal(r('b779a9ed-1444-4375-8925-174f1f42ebb1.browser_open'), 'b779a9ed-1444-4375-8925-174f1f42ebb1', 'legacy <uuid>.<tool>');
  assert.equal(r('browser__browser_open'), 'b779a9ed-1444-4375-8925-174f1f42ebb1', '<server>__ prefix');
  assert.equal(r('remote__search'), 'u-2', 'collision wire name');
  assert.equal(r('u-1.search'), 'u-1', 'legacy prefix breaks a tie');
  assert.equal(r('search'), null, 'ambiguous bare name');
  assert.equal(r('nope'), null, 'unknown');
});
