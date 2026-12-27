/** B8 §6.2–6.4: takeover protocol, mode state machine, card status, approval copy. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createBrowserTools, applyBrowserModeTrigger, browserCardStatus, browserCardEvent, recordBrowserPage, browserApprovalCopy,
} from '../../src/browser/tools.ts';
import { InMemoryBrowserTaskStore, nextBrowserMode, ownerModeTrigger, createBrowserModeMachine, type BrowserTask } from '../../src/browser/tasks.ts';
import type { BrowserAction, BrowserResult } from '../../src/browser/index.ts';
import type { ToolCallEvent } from '../../src/mcp/index.ts';
import { NotesManager } from '../../src/memory/index.ts';
import { DbConfigManager } from '../../src/config/index.ts';
import { createTempDb } from '../helpers/test-utils.ts';

const cleanups: Array<() => void> = [];
test.afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function task(overrides: Partial<BrowserTask> = {}): BrowserTask {
  return {
    taskId: 'task-1', agentId: 'agent-a', sessionId: 'sess-a', goal: 'log in', domains: ['example.com'],
    space: 'ephemeral', spaceKey: 'task-1', status: 'active', approvalId: 'ap-1', createdAt: Date.now(),
    expiresAt: Date.now() + 600_000, lastSnapshot: null, mode: 'AGENT', httpHosts: [], flowHintShown: true, ...overrides,
  } as BrowserTask;
}

function setup(store: InMemoryBrowserTaskStore, opts: { takeoverWaitMs?: number } = {}) {
  const g = createTempDb('global');
  const p = createTempDb('project');
  cleanups.push(g.cleanup, p.cleanup);
  const frames: Array<{ type: string; payload: any }> = [];
  const actions: BrowserAction[] = [];
  const dispatch = async (a: BrowserAction): Promise<BrowserResult> => {
    actions.push(a);
    if (a.action === 'snapshot') {
      return { actionId: a.actionId, ok: true, status: 'ok', resultText: 'Secure Area\nYou logged into a secure area!', resultJson: { snapshotId: 's9', url: 'https://example.com/secure', title: 'Secure Area', elements: [] } };
    }
    return { actionId: a.actionId, ok: true, status: 'ok', resultJson: {} };
  };
  const req = async (input: any) => ({ status: 'pending', approvalId: input.approvalId } as any);
  const tools = createBrowserTools(
    { dispatchAction: dispatch, requestApproval: req }, store, req, () => {},
    (type, payload) => frames.push({ type, payload }),
    new NotesManager(p.db, 'p1'), new DbConfigManager(g.db),
    {
      awaitDecision: async () => 'approved',
      agentName: (id) => (id === 'agent-a' ? 'Research Scout' : undefined),
      ownerPollMs: 5,
      ...(opts.takeoverWaitMs ? { takeoverWaitMs: opts.takeoverWaitMs } : {}),
    },
  );
  const events: ToolCallEvent[] = [];
  const ctx = { agentId: 'agent-a', sessionId: 'sess-a', notify: (e: ToolCallEvent) => events.push(e) } as any;
  return { tools, frames, actions, events, ctx };
}

const until = async (cond: () => boolean, ms = 2_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 5));
  }
};

/* ---------------- state machine ---------------- */

test('mode transitions go through the state machine', () => {
  assert.equal(nextBrowserMode('AGENT', { type: 'owner_takeover' }), 'HUMAN');
  assert.equal(nextBrowserMode('AGENT', { type: 'agent_request_takeover' }), 'PAUSED');
  assert.equal(nextBrowserMode('PAUSED', { type: 'owner_opens_browser' }), 'HUMAN');
  assert.equal(nextBrowserMode('PAUSED', { type: 'hand_back' }), 'AGENT');
  assert.equal(nextBrowserMode('HUMAN', { type: 'hand_back' }), 'AGENT');
  assert.equal(nextBrowserMode('HUMAN', { type: 'close', reason: 'owner_stop' }), 'CLOSED');
  assert.equal(nextBrowserMode('AGENT', { type: 'hand_back' }), null, 'nothing to hand back');
  assert.equal(nextBrowserMode('HUMAN', { type: 'agent_request_takeover' }), null);
  assert.equal(nextBrowserMode('CLOSED', { type: 'hand_back' }), null, 'closed is terminal');
  // Regression: the machine validated from→from, so it never transitioned.
  const m = createBrowserModeMachine('t', 'AGENT');
  assert.equal(m.transition({ type: 'close', reason: 'browser_close' })?.to, 'CLOSED');
});

test('owner UI mode requests map to triggers; PAUSED cannot be set by the UI', () => {
  assert.deepEqual(ownerModeTrigger('AGENT', 'HUMAN'), { type: 'owner_takeover' });
  assert.deepEqual(ownerModeTrigger('PAUSED', 'HUMAN'), { type: 'owner_opens_browser' });
  assert.deepEqual(ownerModeTrigger('HUMAN', 'AGENT', 'hand_back', 'done'), { type: 'hand_back', note: 'done' });
  assert.deepEqual(ownerModeTrigger('HUMAN', 'CLOSED'), { type: 'close', reason: 'owner_stop' });
  assert.equal(ownerModeTrigger('AGENT', 'PAUSED'), null);
});

test('applyBrowserModeTrigger stores the hand-back note, closes on CLOSED and broadcasts browser.mode', () => {
  const store = new InMemoryBrowserTaskStore();
  const t = task({ mode: 'HUMAN' });
  store.set(t);
  const frames: any[] = [];
  assert.equal(applyBrowserModeTrigger(t, store, (type, payload) => frames.push({ type, payload }), { type: 'hand_back', note: 'x'.repeat(300) }), 'AGENT');
  assert.equal(t.ownerNote!.length, 200);
  assert.deepEqual(frames[0].payload.mode, 'AGENT');
  assert.equal(frames[0].payload.reason, 'hand_back');
  assert.equal(applyBrowserModeTrigger(t, store, () => {}, { type: 'hand_back' }), null, 'invalid transition is ignored');
  applyBrowserModeTrigger(t, store, () => {}, { type: 'close', reason: 'owner_stop' });
  assert.equal(t.status, 'closed');
  assert.equal(t.mode, 'CLOSED');
});

test('card status and pages derive from the task', () => {
  assert.equal(browserCardStatus(task({ status: 'pending' })), 'waiting');
  assert.equal(browserCardStatus(task()), 'active');
  assert.equal(browserCardStatus(task({ mode: 'PAUSED' })), 'needs_you');
  assert.equal(browserCardStatus(task({ mode: 'HUMAN' })), 'owner');
  assert.equal(browserCardStatus(task({ status: 'closed' })), 'closed');
  const t = task({ mode: 'PAUSED', takeoverReason: 'login' });
  recordBrowserPage(t, 'https://example.com/login?x=1', 'Login');
  recordBrowserPage(t, 'https://example.com/login?x=2', 'Login');
  recordBrowserPage(t, 'https://example.com/secure', 'Secure');
  const card = browserCardEvent(t);
  assert.equal(card.pages, 2);
  assert.equal(card.status, 'needs_you');
  assert.equal(card.reason, 'login');
  assert.equal(card.url, 'https://example.com/secure');
  assert.equal(card.title, 'Secure');
});

/* ---------------- takeover protocol ---------------- */

test('request_takeover blocks, notifies, and resolves on hand-back with the owner note and a fresh snapshot', async () => {
  const store = new InMemoryBrowserTaskStore();
  store.set(task());
  const { tools, frames, events, ctx, actions } = setup(store);
  let settled = false;
  const pending = tools.browser_request_takeover({ taskId: 'task-1', reason: 'login', message: 'Please log in' } as any, ctx).then((r) => { settled = true; return r; });
  await until(() => events.some((e) => e.type === 'owner_wait'));
  assert.equal(store.get('task-1')!.mode, 'PAUSED');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(settled, false, 'blocks while the owner holds the browser');
  const takeover = frames.find((f) => f.type === 'browser.takeover')!.payload;
  assert.equal(takeover.agentName, 'Research Scout');
  assert.equal(takeover.notificationTitle, 'Research Scout needs you in the browser — login on example.com');
  assert.equal(takeover.deepLink, 'pocketagents://browser/task-1');
  assert.equal(takeover.sessionId, 'sess-a');
  const needsYou = events.find((e) => e.type === 'browser' && e.status === 'needs_you') as any;
  assert.ok(needsYou, 'card shows needs_you');
  assert.equal(needsYou.reason, 'login');

  // Owner takes over, then hands back with a note (as the bridge does).
  applyBrowserModeTrigger(store.get('task-1')!, store, () => {}, { type: 'owner_opens_browser' });
  applyBrowserModeTrigger(store.get('task-1')!, store, () => {}, { type: 'hand_back', note: 'Logged in as tomsmith' });
  const res = await pending;
  assert.equal(res.ok, true, res.text);
  assert.match(res.text, /^Owner handed back\.\nOwner note: Logged in as tomsmith\n\n/);
  assert.match(res.text, /You logged into a secure area!/);
  assert.equal(actions.at(-1)!.action, 'snapshot', 'fresh snapshot after hand-back');
  assert.equal(store.get('task-1')!.ownerNote, undefined, 'note consumed once');
  const waits = events.filter((e) => e.type === 'owner_wait').map((e: any) => e.state);
  assert.deepEqual(waits, ['waiting', 'resumed']);
  assert.equal((events.at(-1) as any).status, 'active');
});

test('owner Stop during takeover resolves REJECTED', async () => {
  const store = new InMemoryBrowserTaskStore();
  store.set(task());
  const { tools, ctx, events } = setup(store);
  const pending = tools.browser_request_takeover({ taskId: 'task-1', reason: 'captcha' } as any, ctx);
  await until(() => events.some((e) => e.type === 'owner_wait'));
  applyBrowserModeTrigger(store.get('task-1')!, store, () => {}, { type: 'close', reason: 'owner_stop' });
  const res = await pending;
  assert.equal(res.ok, false);
  assert.equal(res.error, 'REJECTED');
  assert.match(res.text, /final answer/);
});

test('takeover wait is bounded: timeout closes the task', async () => {
  const store = new InMemoryBrowserTaskStore();
  store.set(task());
  const { tools, ctx } = setup(store, { takeoverWaitMs: 40 });
  const res = await tools.browser_request_takeover({ taskId: 'task-1', reason: 'login' } as any, ctx);
  assert.equal(res.error, 'TAKEOVER_TIMEOUT');
  assert.equal(store.get('task-1')!.status, 'closed');
});

test('owner-initiated takeover mid-run: later calls block until hand-back, then run with the note', async () => {
  const store = new InMemoryBrowserTaskStore();
  store.set(task({ mode: 'HUMAN' }));
  const { tools, ctx, events } = setup(store);
  let settled = false;
  const pending = tools.browser_snapshot({ taskId: 'task-1' } as any, ctx).then((r) => { settled = true; return r; });
  await until(() => events.some((e) => e.type === 'owner_wait'));
  assert.equal((events.find((e) => e.type === 'browser') as any).status, 'owner');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(settled, false);
  applyBrowserModeTrigger(store.get('task-1')!, store, () => {}, { type: 'hand_back', note: 'filled the form' });
  const res = await pending;
  assert.equal(res.ok, true);
  assert.match(res.text, /^Owner handed back\.\nOwner note: filled the form\n\n/);
});

test('outside a chat turn an owner-held task still returns waiting_owner (unchanged)', async () => {
  const store = new InMemoryBrowserTaskStore();
  store.set(task({ mode: 'HUMAN' }));
  const { tools } = setup(store);
  const res = await tools.browser_snapshot({ taskId: 'task-1' } as any);
  assert.equal(res.status, 'waiting_owner');
  assert.equal(res.error, 'TAKEOVER_ACTIVE');
});

/* ---------------- approval copy ---------------- */

test('human approval copy for browser asks', () => {
  assert.deepEqual(browserApprovalCopy('browser_task', { domains: ['news.ycombinator.com'] }, 'Research Scout'), {
    summary: 'Research Scout wants to browse news.ycombinator.com',
    prompt: 'Let Research Scout browse news.ycombinator.com?',
  });
  assert.deepEqual(browserApprovalCopy('browser_scope', { domain: 'github.com' }, 'Research Scout'), {
    summary: 'Research Scout wants to also visit github.com',
    prompt: 'Allow Research Scout to also visit github.com?',
  });
  assert.deepEqual(browserApprovalCopy('browser_commit', { kind: 'click', elementName: 'Submit', approvedUrl: 'https://example.com/form' }, 'Research Scout'), {
    summary: 'Research Scout wants to click “Submit” on example.com',
    prompt: 'Allow Research Scout to click “Submit” on example.com?',
  });
  assert.deepEqual(browserApprovalCopy('browser_download', { filename: 'report.pdf', url: 'https://example.com/r.pdf' }, 'Research Scout'), {
    summary: 'Research Scout wants to download report.pdf from example.com',
    prompt: 'Allow Research Scout to download report.pdf from example.com?',
  });
  assert.equal(browserApprovalCopy('tool_call', {}, 'X'), null);
});
