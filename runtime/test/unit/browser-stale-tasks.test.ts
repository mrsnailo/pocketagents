/**
 * Stale browser tasks: a task whose device WebView is gone (app reinstall,
 * crash, `:browser` or runtime restart) is closed instead of staying
 * owner-held / TAKEOVER_ACTIVE forever, and the agent is told to open a new one.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createBrowserTools, applyBrowserModeTrigger, closeGoneBrowserTask, isStaleTaskResult,
} from '../../src/browser/tools.ts';
import { InMemoryBrowserTaskStore, PersistentBrowserTaskStore, type BrowserTask } from '../../src/browser/tasks.ts';
import type { BrowserAction, BrowserResult } from '../../src/browser/index.ts';
import type { ToolCallEvent } from '../../src/mcp/index.ts';
import { NotesManager } from '../../src/memory/index.ts';
import { DbConfigManager } from '../../src/config/index.ts';
import { ApprovalManager } from '../../src/approval/index.ts';
import { Bridge } from '../../src/bridge/index.ts';
import { createTempDb } from '../helpers/test-utils.ts';

const cleanups: Array<() => void> = [];
test.afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function task(overrides: Partial<BrowserTask> = {}): BrowserTask {
  return {
    taskId: 'task-1', agentId: 'agent-a', sessionId: 'sess-a', goal: 'sell on fiverr', domains: ['fiverr.com'],
    space: 'owner', spaceKey: null, status: 'active', approvalId: 'ap-1', createdAt: Date.now(),
    expiresAt: Date.now() + 600_000, lastSnapshot: null, mode: 'AGENT', httpHosts: [], flowHintShown: true, ...overrides,
  } as BrowserTask;
}

type Device = (a: BrowserAction) => BrowserResult | Promise<BrowserResult>;

function setup(store: InMemoryBrowserTaskStore, device: Device) {
  const g = createTempDb('global');
  const p = createTempDb('project');
  cleanups.push(g.cleanup, p.cleanup);
  const frames: Array<{ type: string; payload: any }> = [];
  const actions: BrowserAction[] = [];
  const dispatch = async (a: BrowserAction): Promise<BrowserResult> => { actions.push(a); return device(a); };
  const req = async (input: any) => ({ status: 'pending', approvalId: input.approvalId } as any);
  const tools = createBrowserTools(
    { dispatchAction: dispatch, requestApproval: req }, store, req, () => {},
    (type, payload) => frames.push({ type, payload }),
    new NotesManager(p.db, 'p1'), new DbConfigManager(g.db),
    { awaitDecision: async () => 'approved', ownerPollMs: 5, takeoverWaitMs: 5_000 },
  );
  const events: ToolCallEvent[] = [];
  const ctx = { agentId: 'agent-a', sessionId: 'sess-a', notify: (e: ToolCallEvent) => events.push(e) } as any;
  return { tools, frames, actions, events, ctx };
}

const err = (code: string): Device => (a) => ({ actionId: a.actionId, ok: false, status: 'error', error: code });

test('isStaleTaskResult: only device answers proving the WebView is gone', () => {
  const snap: BrowserAction = { actionId: 'a', action: 'snapshot', taskId: 't' };
  const r = (error: string): BrowserResult => ({ actionId: 'a', ok: false, error });
  for (const code of ['TASK_NOT_FOUND', 'TASK_CLOSED', 'NO_PAGE', 'BROWSER_HOST_GONE', 'BROWSER_CLOSED', 'RENDERER_GONE']) {
    assert.equal(isStaleTaskResult(snap, r(code)), true, code);
  }
  for (const code of ['TIMEOUT', 'TAKEOVER_ACTIVE', 'STALE_REF', 'LOAD_FAILED', 'OUT_OF_SCOPE']) {
    assert.equal(isStaleTaskResult(snap, r(code)), false, code);
  }
  assert.equal(isStaleTaskResult(snap, { actionId: 'a', ok: true }), false);
  assert.equal(isStaleTaskResult({ ...snap, taskId: undefined }, r('NO_PAGE')), false, 'legacy action without a task');
  assert.equal(isStaleTaskResult({ ...snap, action: 'close' }, r('TASK_NOT_FOUND')), false, 'closing a gone task is fine');
  assert.equal(isStaleTaskResult({ actionId: 'a', action: 'navigate', taskId: 't', url: 'about:back' }, r('NO_PAGE')), false, 'no history on a live page');
});

test('a device "page gone" answer closes the task and tells the agent to browser_open a new one', async () => {
  const store = new InMemoryBrowserTaskStore();
  store.set(task());
  const { tools, frames, actions, ctx, events } = setup(store, err('NO_PAGE'));
  const res = await tools.browser_snapshot({ taskId: 'task-1' } as any, ctx);
  assert.equal(res.ok, false);
  assert.equal(res.error, 'TASK_GONE');
  assert.match(res.text, /browser_open/);
  const t = store.get('task-1')!;
  assert.equal(t.status, 'closed');
  assert.equal(t.mode, 'CLOSED');
  assert.equal(t.closeReason, 'stale');
  assert.ok(frames.some((f) => f.type === 'browser.mode' && f.payload.mode === 'CLOSED' && f.payload.reason === 'stale'));
  assert.ok(frames.some((f) => f.type === 'browser.task' && f.payload.op === 'close' && f.payload.taskId === 'task-1'));
  assert.equal((events.filter((e) => e.type === 'browser').at(-1) as any)?.status, 'closed', 'card shows closed');

  // A retry on the same id never reaches the device and gives the same guidance.
  const before = actions.length;
  const again = await tools.browser_act({ taskId: 'task-1', ref: 'e1', kind: 'click' } as any, ctx);
  assert.equal(again.error, 'TASK_GONE');
  assert.equal(actions.length, before);
});

test('an owner-held task whose WebView is gone is closed at once, not waited on (no TAKEOVER_ACTIVE)', async () => {
  const store = new InMemoryBrowserTaskStore();
  store.set(task({ mode: 'HUMAN' }));
  const { tools, actions, ctx, events } = setup(store, err('TASK_NOT_FOUND'));
  const started = Date.now();
  const res = await tools.browser_snapshot({ taskId: 'task-1' } as any, ctx);
  assert.ok(Date.now() - started < 1_000, 'did not block on a hand-back that can never come');
  assert.equal(res.error, 'TASK_GONE');
  assert.equal(store.get('task-1')!.status, 'closed');
  assert.equal(actions[0].action, 'snapshot', 'read-only liveness probe');
  assert.ok(!events.some((e) => e.type === 'owner_wait'), 'never entered waiting_owner');
});

test('outside a turn a stale owner-held task also closes instead of returning waiting_owner', async () => {
  const store = new InMemoryBrowserTaskStore();
  store.set(task({ mode: 'PAUSED' }));
  const { tools } = setup(store, err('BROWSER_HOST_GONE'));
  const res = await tools.browser_snapshot({ taskId: 'task-1' } as any);
  assert.equal(res.error, 'TASK_GONE');
  assert.equal(store.get('task-1')!.status, 'closed');
});

test('a live owner-held task keeps the takeover behaviour (probe answers TAKEOVER_ACTIVE)', async () => {
  const store = new InMemoryBrowserTaskStore();
  store.set(task({ mode: 'HUMAN' }));
  const { tools } = setup(store, err('TAKEOVER_ACTIVE'));
  const res = await tools.browser_snapshot({ taskId: 'task-1' } as any);
  assert.equal(res.status, 'waiting_owner');
  assert.equal(res.error, 'TAKEOVER_ACTIVE');
  assert.equal(store.get('task-1')!.status, 'active');
});

test('a takeover wait resolves as TASK_GONE (not owner stop) when the WebView disappears mid-wait', async () => {
  const store = new InMemoryBrowserTaskStore();
  store.set(task());
  const { tools, ctx, events } = setup(store, (a) => ({ actionId: a.actionId, ok: true, status: 'ok', resultJson: {} }));
  const pending = tools.browser_request_takeover({ taskId: 'task-1', reason: 'login' } as any, ctx);
  const end = Date.now() + 2_000;
  while (!events.some((e) => e.type === 'owner_wait') && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
  // e.g. the bridge's hello probe or a renderer_gone event.
  closeGoneBrowserTask(store.get('task-1')!, store, () => {}, 'stale');
  const res = await pending;
  assert.equal(res.error, 'TASK_GONE');
  assert.match(res.text, /browser_open/);
});

test('NO_PAGE from "back" with no history does not close a live task', async () => {
  const store = new InMemoryBrowserTaskStore();
  store.set(task());
  const { tools } = setup(store, err('NO_PAGE'));
  const res = await tools.browser_navigate({ taskId: 'task-1', back: true } as any);
  assert.equal(res.ok, false);
  assert.equal(res.error, 'NO_PAGE');
  assert.equal(store.get('task-1')!.status, 'active');
});

test('closed tasks without a gone reason still hint browser_open', async () => {
  const store = new InMemoryBrowserTaskStore();
  store.set(task({ status: 'closed', mode: 'CLOSED' }));
  const { tools } = setup(store, err('NO_PAGE'));
  const res = await tools.browser_snapshot({ taskId: 'task-1' } as any);
  assert.equal(res.error, 'TASK_CLOSED');
  assert.match(res.text, /browser_open/);
  const missing = await tools.browser_snapshot({ taskId: 'nope' } as any);
  assert.equal(missing.error, 'TASK_NOT_FOUND');
  assert.match(missing.text, /browser_open/);
});

/* ---------------- boot reconciliation ---------------- */

function bootBridge(globalDb: any, approvals: ApprovalManager) {
  const store = new PersistentBrowserTaskStore(globalDb);
  const bridge = new Bridge({ port: 0, host: '127.0.0.1', token: 't', globalDb, approvalManager: approvals, browserTaskStore: store } as any);
  return { store, bridge };
}

test('boot closes tasks of turns cut off by a restart, expires their asks, keeps owner-held ones for probing', () => {
  const g = createTempDb('global');
  cleanups.push(g.cleanup);
  const approvals = new ApprovalManager();
  // Previous runtime: tasks persisted mid-turn, then the process died.
  const prev = new PersistentBrowserTaskStore(g.db);
  prev.set(task({ taskId: 'agent-mode', approvalId: 'ap-a' }));
  prev.set(task({ taskId: 'pending', status: 'pending', approvalId: 'ap-p' }));
  prev.set(task({ taskId: 'owner-held', mode: 'HUMAN', approvalId: 'ap-h' }));
  prev.set(task({ taskId: 'owner-expired', mode: 'PAUSED', approvalId: 'ap-e', expiresAt: Date.now() - 1 }));
  prev.set(task({ taskId: 'done', status: 'closed', mode: 'CLOSED', approvalId: 'ap-d' }));
  approvals.request({ approvalId: 'ap-p', kind: 'browser_task', toolName: 'browser_task', summary: 's', payload: { taskId: 'pending', url: 'https://fiverr.com' }, policy: 'wake_and_ask', notify: true });

  const { store, bridge } = bootBridge(g.db, approvals);
  const closed = bridge.reconcileBrowserTasksOnBoot();
  assert.deepEqual(closed.map((t) => t.taskId).sort(), ['agent-mode', 'owner-expired', 'pending']);
  for (const id of ['agent-mode', 'owner-expired', 'pending']) {
    assert.equal(store.get(id)!.status, 'closed', id);
    assert.equal(store.get(id)!.mode, 'CLOSED', id);
    assert.equal(store.get(id)!.closeReason, 'restart', id);
  }
  assert.equal(store.get('owner-held')!.status, 'active', 'owner-held task waits for a device liveness check');
  assert.equal(approvals.get('ap-p')!.status, 'expired', 'a late approval cannot start a dead task');

  // The close is durable: a later process sees the same state.
  const reloaded = new PersistentBrowserTaskStore(g.db);
  assert.deepEqual(reloaded.loadNonClosed().map((t) => t.taskId), ['owner-held']);
});

test('a late browser_task approval never resurrects a task closed by the restart', async () => {
  const g = createTempDb('global');
  cleanups.push(g.cleanup);
  const approvals = new ApprovalManager();
  const { store, bridge } = bootBridge(g.db, approvals);
  store.set(task({ taskId: 'gone', status: 'closed', mode: 'CLOSED', approvalId: 'ap-late' }));
  const frames: Array<{ type: string; payload: any }> = [];
  (bridge as any).broadcastFrame = (type: string, payload: unknown) => frames.push({ type, payload });
  await (bridge as any).onBrowserApprovalDecided({ approvalId: 'ap-late', kind: 'browser_task', status: 'approved', expiresAt: 0, payload: { taskId: 'gone', url: 'https://fiverr.com', domains: ['fiverr.com'] } } as any);
  assert.equal(store.get('gone')!.status, 'closed');
  assert.ok(!frames.some((f) => f.type === 'browser.action'), 'no open dispatched');
  assert.ok(frames.some((f) => f.type === 'browser.task' && f.payload.op === 'close'));
});

test('applyBrowserModeTrigger accepts the restart/stale close reasons from any live mode', () => {
  for (const mode of ['AGENT', 'HUMAN', 'PAUSED'] as const) {
    const store = new InMemoryBrowserTaskStore();
    const t = task({ mode });
    store.set(t);
    const frames: any[] = [];
    assert.equal(applyBrowserModeTrigger(t, store, (type, payload) => frames.push({ type, payload }), { type: 'close', reason: 'restart' }), 'CLOSED');
    assert.equal(frames[0].payload.reason, 'restart');
  }
});
