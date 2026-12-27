import assert from 'node:assert';
import { describe, it, beforeEach, afterEach } from 'node:test';
import { createBrowserTools } from '../../src/browser/tools.js';
import { InMemoryBrowserTaskStore } from '../../src/browser/tasks.js';
import { NotesManager } from '../../src/memory/index.js';
import { DbConfigManager } from '../../src/config/index.js';
import { createTempDb } from '../helpers/test-utils.ts';

type AnyApproval = { status: string; approvalId?: string };

function makeTaskStore(): InMemoryBrowserTaskStore {
  return new InMemoryBrowserTaskStore();
}

function makeTask(
  overrides: Partial<{
    taskId: string;
    goal: string;
    domains: string[];
    status: 'pending' | 'active' | 'closed';
    steps: any[];
    lastActionSuccessful: boolean;
    paymentTakeover: boolean;
    flowHintShown: boolean;
  }> = {},
) {
  return {
    taskId: overrides.taskId ?? 'task-1',
    agentId: null,
    sessionId: null,
    goal: overrides.goal ?? 'buy a widget',
    domains: overrides.domains ?? ['example.com'],
    space: 'owner',
    spaceKey: null,
    status: overrides.status ?? 'active',
    approvalId: 'ap-1',
    createdAt: Date.now(),
    expiresAt: Date.now() + 1000,
    lastSnapshot: null,
    mode: 'AGENT',
    httpHosts: [],
    steps: overrides.steps ?? [],
    lastActionSuccessful: overrides.lastActionSuccessful ?? true,
    paymentTakeover: overrides.paymentTakeover ?? false,
    flowHintShown: overrides.flowHintShown ?? false,
  };
}

function makeTools({
  taskStore,
  notesManager,
  configManager,
  siteMemory = true,
  dispatchOk = true,
}: {
  taskStore: InMemoryBrowserTaskStore;
  notesManager: NotesManager;
  configManager: DbConfigManager;
  siteMemory?: boolean;
  dispatchOk?: boolean;
}) {
  if (!siteMemory) configManager.setConfig('browser.site_memory', JSON.stringify(false), 'test');
  const tools = createBrowserTools(
    {
      dispatchAction: async () =>
        dispatchOk ? { ok: true, resultJson: {} } : { ok: false, error: 'FAIL' },
      requestApproval: async () => ({ status: 'approved' } as AnyApproval),
    },
    taskStore,
    async () => ({ status: 'approved' } as AnyApproval),
    () => {},
    () => {},
    notesManager,
    configManager,
  );
  return tools;
}

describe('B6 site memory', async () => {
  let globalDb: any;
  let projectDb: any;
  let cleanupGlobal: () => void;
  let cleanupProject: () => void;
  let notesManager: NotesManager;
  let configManager: DbConfigManager;

  beforeEach(() => {
    const g = createTempDb('global');
    globalDb = g.db;
    cleanupGlobal = g.cleanup;
    const p = createTempDb('project');
    projectDb = p.db;
    cleanupProject = p.cleanup;
    notesManager = new NotesManager(projectDb, 'proj');
    configManager = new DbConfigManager(globalDb);
  });

  afterEach(() => {
    cleanupGlobal();
    cleanupProject();
  });

  it('records a flow on successful close with {{input}} placeholders and no fill values or URL queries', async () => {
    const taskStore = makeTaskStore();
    const task = makeTask({
      steps: [
        { action: 'navigate', urlPath: '/checkout', role: '', name: '', kind: 'navigate' },
        { action: 'act', role: 'textbox', name: 'From', kind: 'fill', valueTemplate: '{{input}}' },
        { action: 'act', role: 'button', name: 'Submit', kind: 'click' },
      ],
    });
    taskStore.set(task);
    const tools = makeTools({ taskStore, notesManager, configManager });

    await tools.browser_close({ taskId: task.taskId });

    const notes = notesManager.listNotes({ tag: 'browser_flow', source: 'agent' });
    assert.strictEqual(notes.length, 1);
    const body = JSON.parse(notes[0].body);
    assert.strictEqual(body.domain, 'example.com');
    assert.strictEqual(body.outcome, 'success');
    assert.strictEqual(body.uses, 1);
    assert.deepStrictEqual(body.steps, [
      { action: 'navigate', urlPath: '/checkout', role: '', name: '', kind: 'navigate' },
      { action: 'act', role: 'textbox', name: 'From', kind: 'fill', valueTemplate: '{{input}}' },
      { action: 'act', role: 'button', name: 'Submit', kind: 'click' },
    ]);
    // no fill values (only {{input}} placeholders) and no URL queries stored
    assert.strictEqual(JSON.stringify(body).includes('?'), false);
    assert.strictEqual(JSON.stringify(body.steps).includes('user@example.com'), false);
  });

  it('does not record a fill value literally', async () => {
    const taskStore = makeTaskStore();
    const task = makeTask({
      steps: [{ action: 'act', role: 'textbox', name: 'Email', kind: 'fill', valueTemplate: '{{input}}' }],
    });
    taskStore.set(task);
    const tools = makeTools({ taskStore, notesManager, configManager });
    await tools.browser_close({ taskId: task.taskId });
    const body = JSON.parse(notesManager.listNotes({ tag: 'browser_flow' })[0].body);
    assert.strictEqual(body.steps[0].valueTemplate, '{{input}}');
    assert.strictEqual(JSON.stringify(body.steps).includes('user@example.com'), false);
    assert.strictEqual(body.steps[0].value, undefined);
  });

  it('does not store URLs with queries', async () => {
    const taskStore = makeTaskStore();
    const task = makeTask({
      steps: [{ action: 'navigate', urlPath: '/search?q=secret', role: '', name: '', kind: 'navigate' }],
      domains: ['example.com'],
    });
    taskStore.set(task);
    const tools = makeTools({ taskStore, notesManager, configManager });
    await tools.browser_close({ taskId: task.taskId });
    const body = JSON.parse(notesManager.listNotes({ tag: 'browser_flow' })[0].body);
    assert.strictEqual(body.steps[0].urlPath, '/search');
    assert.strictEqual(body.steps[0].urlPath.includes('?'), false);
  });

  it('dedupes against an existing flow with the same domain and goal, incrementing uses', async () => {
    const taskStore = makeTaskStore();
    const tools = makeTools({ taskStore, notesManager, configManager });

    const task1 = makeTask({
      goal: 'buy a widget',
      steps: [{ action: 'act', role: 'button', name: 'Buy', kind: 'click' }],
    });
    taskStore.set(task1);
    tools.browser_close({ taskId: task1.taskId });

    const task2 = makeTask({
      goal: 'Buy a widget  ',
      steps: [{ action: 'act', role: 'button', name: 'Buy', kind: 'click' }],
    });
    taskStore.set(task2);
    await tools.browser_close({ taskId: task2.taskId });

    const notes = notesManager.listNotes({ tag: 'browser_flow', source: 'agent' });
    assert.strictEqual(notes.length, 1);
    assert.strictEqual(JSON.parse(notes[0].body).uses, 2);
  });

  it('does not record a flow from a payment takeover task', async () => {
    const taskStore = makeTaskStore();
    const task = makeTask({
      paymentTakeover: true,
      steps: [{ action: 'act', role: 'button', name: 'Pay', kind: 'click' }],
    });
    taskStore.set(task);
    const tools = makeTools({ taskStore, notesManager, configManager });
    await tools.browser_close({ taskId: task.taskId });
    assert.strictEqual(notesManager.listNotes({ tag: 'browser_flow' }).length, 0);
  });

  it('does not record when the last action did not succeed', async () => {
    const taskStore = makeTaskStore();
    const task = makeTask({
      lastActionSuccessful: false,
      steps: [{ action: 'act', role: 'button', name: 'Buy', kind: 'click' }],
    });
    taskStore.set(task);
    const tools = makeTools({ taskStore, notesManager, configManager });
    await tools.browser_close({ taskId: task.taskId });
    assert.strictEqual(notesManager.listNotes({ tag: 'browser_flow' }).length, 0);
  });

  it('does not record when site_memory is off', async () => {
    const taskStore = makeTaskStore();
    const task = makeTask({
      steps: [{ action: 'act', role: 'button', name: 'Buy', kind: 'click' }],
    });
    taskStore.set(task);
    const tools = makeTools({ taskStore, notesManager, configManager, siteMemory: false });
    await tools.browser_close({ taskId: task.taskId });
    assert.strictEqual(notesManager.listNotes({ tag: 'browser_flow' }).length, 0);
  });

  it('does not record when there are no steps', async () => {
    const taskStore = makeTaskStore();
    const task = makeTask({ steps: [] });
    taskStore.set(task);
    const tools = makeTools({ taskStore, notesManager, configManager });
    await tools.browser_close({ taskId: task.taskId });
    assert.strictEqual(notesManager.listNotes({ tag: 'browser_flow' }).length, 0);
  });

  it('browser_open appends a flow hint when a matching flow exists', async () => {
    // pre-existing flow for the same domain + similar goal
    notesManager.createNote({
      id: 'flow:example.com:buy-a-widget',
      title: 'Browser flow: example.com',
      body: JSON.stringify({
        domain: 'example.com',
        goal: 'buy a widget',
        steps: [{ action: 'act', role: 'textbox', name: 'From', kind: 'fill', valueTemplate: '{{input}}' }],
        outcome: 'success',
        updatedAt: Date.now(),
        uses: 1,
      }),
      tags: ['browser_flow'],
      source: 'agent',
    });

    const taskStore = makeTaskStore();
    const tools = makeTools({ taskStore, notesManager, configManager });

    const result = await tools.browser_open({
      goal: 'buy a widget',
      url: 'https://example.com',
      domains: ['example.com'],
    });

    assert.strictEqual(result.ok, true);
    assert.ok(result.text.includes('Known flows for example.com:'), 'expected hint text, got: ' + result.text);
    assert.ok(result.text.includes('fill textbox "From"'), 'expected step hint, got: ' + result.text);
  });
});
