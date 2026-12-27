import assert from 'node:assert';
import { describe, it, afterEach } from 'node:test';
import { createBrowserTools } from '../../src/browser/tools.js';
import { registerBrowserServer } from '../../src/browser/register.js';
import { InMemoryBrowserTaskStore, type BrowserTask } from '../../src/browser/tasks.js';
import { NotesManager } from '../../src/memory/index.js';
import { DbConfigManager } from '../../src/config/index.js';
import { ApprovalManager } from '../../src/approval/index.ts';
import { Bridge } from '../../src/bridge/index.ts';
import type { BrowserAction, BrowserResult } from '../../src/browser/index.ts';
import { createTempDb } from '../helpers/test-utils.ts';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function deps() {
  const g = createTempDb('global');
  const p = createTempDb('project');
  cleanups.push(g.cleanup, p.cleanup);
  return {
    globalDb: g.db,
    projectDb: p.db,
    notesManager: new NotesManager(p.db, 'p1'),
    configManager: new DbConfigManager(g.db),
  };
}

function activeTask(overrides: Partial<BrowserTask> = {}): BrowserTask {
  return {
    taskId: 'task-1',
    agentId: null,
    sessionId: null,
    goal: 'read the news',
    domains: ['news.ycombinator.com'],
    space: 'ephemeral',
    spaceKey: 'task-1',
    status: 'active',
    approvalId: 'ap-1',
    createdAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    lastSnapshot: null,
    mode: 'AGENT',
    httpHosts: [],
    flowHintShown: true,
    ...overrides,
  } as BrowserTask;
}

describe('browser tool wiring', () => {
  it('registers every browser tool under one server and routes each by name', async () => {
    const registrations: Array<{ name: string; tools: Array<{ name: string }>; handler: (t: string, a: any) => Promise<unknown> }> = [];
    const mcp = {
      registerBundledServer(name: string, tools: any[], handler: any) {
        registrations.push({ name, tools, handler });
      },
    };
    const calls: string[] = [];
    const tools = {
      browser_open: async () => { calls.push('open'); return 'open'; },
      browser_snapshot: async () => { calls.push('snapshot'); return 'snapshot'; },
      browser_close: async () => { calls.push('close'); return 'close'; },
    };
    registerBrowserServer(mcp as any, tools, {}, {});

    assert.strictEqual(registrations.length, 1, 'one registration, not one per tool');
    assert.deepStrictEqual(registrations[0].tools.map((t) => t.name), ['browser_open', 'browser_snapshot', 'browser_close']);
    assert.strictEqual(await registrations[0].handler('browser_open', {}), 'open');
    assert.strictEqual(await registrations[0].handler('browser_snapshot', {}), 'snapshot');
    assert.deepStrictEqual(calls, ['open', 'snapshot']);
    await assert.rejects(registrations[0].handler('browser_nope', {}), /Unknown browser tool/);
  });

  it('browser_open keeps the task pending while the owner has not decided', async () => {
    const { notesManager, configManager } = deps();
    const store = new InMemoryBrowserTaskStore();
    const pending = async (input: any) => ({ status: 'pending', approvalId: input.approvalId } as any);
    const tools = createBrowserTools(
      { dispatchAction: async () => ({ actionId: 'x', ok: true }), requestApproval: pending },
      store, pending, () => {}, () => {}, notesManager, configManager,
    );
    const res = await tools.browser_open({ goal: 'read the news', url: 'https://news.ycombinator.com' });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.status, 'waiting_approval');
    assert.strictEqual(store.get(res.taskId!)?.status, 'pending', 'a pending ask must not close the task');
  });

  it('browser_open reports and closes a declined task', async () => {
    const { notesManager, configManager } = deps();
    const store = new InMemoryBrowserTaskStore();
    const rejected = async (input: any) => ({ status: 'rejected', approvalId: input.approvalId } as any);
    const tools = createBrowserTools(
      { dispatchAction: async () => ({ actionId: 'x', ok: true }), requestApproval: rejected },
      store, rejected, () => {}, () => {}, notesManager, configManager,
    );
    const res = await tools.browser_open({ goal: 'read the news', url: 'https://news.ycombinator.com' });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.error, 'REJECTED');
    assert.strictEqual(store.get(res.taskId!)?.status, 'closed');
  });

  it('browser_snapshot accepts the device snapshot shape (snapshotId + resultText)', async () => {
    const { notesManager, configManager } = deps();
    const store = new InMemoryBrowserTaskStore();
    store.set(activeTask());
    const dispatch = async (action: BrowserAction): Promise<BrowserResult> => ({
      actionId: action.actionId,
      ok: true,
      status: 'ok',
      // The device text already renders the element list (pa-snapshot.js).
      resultText: 'Page: Hacker News\nInteractive elements (act by ref):\n[e1] link "new"',
      resultJson: {
        snapshotId: 's1',
        url: 'https://news.ycombinator.com/',
        title: 'Hacker News',
        authWall: false,
        elements: [{ ref: 'e1', role: 'link', name: 'new' }],
      },
    });
    const approved = async () => ({ status: 'approved' } as any);
    const tools = createBrowserTools(
      { dispatchAction: dispatch, requestApproval: approved },
      store, approved, () => {}, () => {}, notesManager, configManager,
    );
    const res = await tools.browser_snapshot({ taskId: 'task-1' });
    assert.strictEqual(res.ok, true, res.text);
    assert.match(res.text, /source="browser:news\.ycombinator\.com" snapshot="s1"/);
    assert.match(res.text, /Page: Hacker News/);
    assert.match(res.text, /\[e1\] link "new"/);
    // B7 §3.6: the element list is sent to the model once, not twice.
    assert.strictEqual(res.text.split('Interactive elements (act by ref)').length - 1, 1);
    assert.strictEqual((res.data as any).elements.length, 1, 'elements stay available structurally');
  });
});

describe('bridge browser wiring', () => {
  function makeBridge() {
    const { globalDb, projectDb, configManager } = deps();
    const store = new InMemoryBrowserTaskStore();
    const approvalManager = new ApprovalManager();
    const bridge = new Bridge({
      port: 0,
      host: '127.0.0.1',
      token: 't',
      projectDb,
      globalDb,
      configManager,
      approvalManager,
      browserTaskStore: store,
      projectId: 'p1',
    } as any);
    const frames: Array<{ type: string; payload: any }> = [];
    (bridge as any).broadcastFrame = (type: string, payload: any) => frames.push({ type, payload });
    return { bridge, store, approvalManager, frames };
  }

  it('approving a browser_task activates the task and opens the page', async () => {
    const { bridge, store, frames } = makeBridge();
    store.set(activeTask({ status: 'pending' }));
    const approval = bridge.requestApproval({
      approvalId: 'ap-1',
      kind: 'browser_task',
      toolName: 'browser_task',
      summary: 'browse',
      payload: { taskId: 'task-1', goal: 'read the news', domains: ['news.ycombinator.com'], space: 'ephemeral', durationMin: 15, url: 'https://news.ycombinator.com' },
      policy: 'wake_and_ask',
    });
    const sent: string[] = [];
    await (bridge as any).handleMessage(
      { send: (s: string) => sent.push(s) },
      { v: 1, id: 'm1', type: 'approval.decide', ts: Date.now(), payload: { approvalId: approval.approvalId, decision: 'approve' } },
    );
    assert.strictEqual(store.get('task-1')?.status, 'active');
    const open = frames.find((f) => f.type === 'browser.action');
    assert.ok(open, 'open action dispatched to supervisor');
    assert.strictEqual(open!.payload.action, 'open');
    assert.strictEqual(open!.payload.url, 'https://news.ycombinator.com');
  });

  it('declining a browser_task closes it', async () => {
    const { bridge, store } = makeBridge();
    store.set(activeTask({ status: 'pending' }));
    const approval = bridge.requestApproval({
      approvalId: 'ap-2',
      kind: 'browser_task',
      toolName: 'browser_task',
      summary: 'browse',
      payload: { taskId: 'task-1', url: 'https://news.ycombinator.com' },
      policy: 'wake_and_ask',
    });
    await (bridge as any).handleMessage(
      { send: () => {} },
      { v: 1, id: 'm2', type: 'approval.decide', ts: Date.now(), payload: { approvalId: approval.approvalId, decision: 'reject' } },
    );
    assert.strictEqual(store.get('task-1')?.status, 'closed');
  });

  it('sendBrowserAction forwards the action to the supervisor and resolves with its result', async () => {
    const { bridge, frames } = makeBridge();
    const pending = bridge.sendBrowserAction({ actionId: 'act-1', action: 'snapshot', taskId: 'task-1' });
    assert.strictEqual(frames[0]?.type, 'browser.action');
    assert.strictEqual(frames[0]?.payload.actionId, 'act-1');
    (bridge as any).browserTunnel.deliverResult({ actionId: 'act-1', ok: true, status: 'ok', resultText: 'hi' });
    const res = await pending;
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.resultText, 'hi');
  });
});
