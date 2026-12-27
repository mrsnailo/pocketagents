import assert from 'node:assert';
import { describe, it, afterEach } from 'node:test';
import {
  createBrowserTools,
  createBrowserApprovalScope,
  browserSpaceKey,
  validateActTarget,
  validateTabArgs,
  textMatchFailure,
  actFailureText,
  scrollNote,
} from '../../src/browser/tools.ts';
import { stateLine } from '../../src/browser/snapshot-view.ts';
import { browserToolDescriptions, browserToolSchemas, MAX_TABS_PER_TASK } from '../../src/browser/schemas.ts';
import { InMemoryBrowserTaskStore, type BrowserTask } from '../../src/browser/tasks.ts';
import type { BrowserAction, BrowserResult } from '../../src/browser/index.ts';
import { NotesManager } from '../../src/memory/index.ts';
import { DbConfigManager } from '../../src/config/index.ts';
import { ToolGateway } from '../../src/tools/gateway.ts';
import { ApprovalManager } from '../../src/approval/index.ts';
import { ApprovalStore } from '../../src/approval/store.ts';
import { McpManager, InMemorySecretStore } from '../../src/mcp/index.ts';
import { UsageManager } from '../../src/usage/index.ts';
import { createTempDb } from '../helpers/test-utils.ts';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function deps() {
  const g = createTempDb('global');
  const p = createTempDb('project');
  cleanups.push(g.cleanup, p.cleanup);
  return { globalDb: g.db, notesManager: new NotesManager(p.db, 'p1'), configManager: new DbConfigManager(g.db) };
}

function activeTask(overrides: Partial<BrowserTask> = {}): BrowserTask {
  return {
    taskId: 'task-1',
    agentId: 'agent-a',
    sessionId: 'sess-a',
    goal: 'compare prices',
    domains: ['example.com'],
    space: 'owner',
    spaceKey: null,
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

const tabsJson = (active: string, ids: string[]) => ({
  activeTabId: active,
  tabs: ids.map((id) => ({ tabId: id, url: `https://example.com/${id}`, title: `Page ${id}`, active: id === active, loading: false })),
});

/** Tools wired to a recording device; `reply` answers each dispatched action. */
function harness(reply: (a: BrowserAction) => BrowserResult, opts: { approval?: string; task?: Partial<BrowserTask> } = {}) {
  const { notesManager, configManager } = deps();
  const store = new InMemoryBrowserTaskStore();
  store.set(activeTask(opts.task));
  const dispatched: BrowserAction[] = [];
  const asks: any[] = [];
  const requestApproval = async (input: any) => {
    asks.push(input);
    return { status: opts.approval ?? 'pending', approvalId: input.approvalId, kind: input.kind, payload: input.payload } as any;
  };
  const tools = createBrowserTools(
    {
      dispatchAction: async (a: BrowserAction) => { dispatched.push(a); return reply(a); },
      requestApproval,
    },
    store, requestApproval, () => {}, () => {}, notesManager, configManager,
  );
  return { tools: tools as Record<string, (args: any, ctx?: any) => Promise<any>>, store, dispatched, asks };
}

describe('browser tool schemas and descriptions', () => {
  it('registers browser_tab with new/switch/close/list ops and a tab id pattern', () => {
    const schema = browserToolSchemas.browser_tab as any;
    assert.deepStrictEqual(schema.required, ['taskId', 'op']);
    assert.deepStrictEqual(schema.properties.op.enum, ['new', 'switch', 'close', 'list']);
    assert.ok(new RegExp(schema.properties.tabId.pattern).test('t2'));
    assert.ok(!new RegExp(schema.properties.tabId.pattern).test('e2'));
    assert.strictEqual(schema.additionalProperties, false);
  });

  it('browser_act takes a ref or visible text; ref is no longer required', () => {
    const schema = browserToolSchemas.browser_act as any;
    assert.deepStrictEqual(schema.required, ['taskId', 'kind']);
    assert.ok(schema.properties.text);
    assert.ok(schema.properties.ref);
  });

  it('every tool has a description and a schema', () => {
    assert.deepStrictEqual(Object.keys(browserToolDescriptions).sort(), Object.keys(browserToolSchemas).sort());
  });

  it('descriptions teach tabs, incognito, sessions and click-by-text', () => {
    assert.match(browserToolDescriptions.browser_open, /"ephemeral" = incognito/);
    assert.match(browserToolDescriptions.browser_open, /"agent" = your own persistent session/);
    assert.match(browserToolDescriptions.browser_open, /"owner" \(default\)/);
    assert.match((browserToolSchemas.browser_open as any).properties.space.description, /incognito/);
    assert.match(browserToolDescriptions.browser_act, /text/);
    assert.match(browserToolDescriptions.browser_tab, new RegExp(`max ${MAX_TABS_PER_TASK} tabs`));
    assert.match(browserToolDescriptions.browser_tab, /active tab/);
    assert.match(browserToolDescriptions.browser_tab, /target=_blank/);
  });
});

describe('browser argument validation', () => {
  it('validateActTarget wants exactly one of ref or text, and text only for clicks', () => {
    assert.deepStrictEqual(validateActTarget({ ref: 'e3', kind: 'click' }), { ok: true });
    assert.deepStrictEqual(validateActTarget({ text: 'Load more', kind: 'click' }), { ok: true });
    assert.strictEqual(validateActTarget({ kind: 'click' }).ok, false);
    assert.strictEqual(validateActTarget({ ref: 'e3', text: 'x', kind: 'click' }).ok, false);
    assert.strictEqual(validateActTarget({ text: 'Email', kind: 'fill' }).ok, false);
    assert.strictEqual(validateActTarget({ ref: 'button.buy', kind: 'click' }).ok, false);
    assert.strictEqual(validateActTarget({ text: 'x'.repeat(201), kind: 'click' }).ok, false);
  });

  it('validateTabArgs checks op, tab ids and where url is allowed', () => {
    assert.deepStrictEqual(validateTabArgs({ op: 'list' }), { ok: true });
    assert.deepStrictEqual(validateTabArgs({ op: 'new' }), { ok: true });
    assert.deepStrictEqual(validateTabArgs({ op: 'new', url: 'https://example.com' }), { ok: true });
    assert.deepStrictEqual(validateTabArgs({ op: 'close' }), { ok: true }, 'close defaults to the active tab');
    assert.strictEqual(validateTabArgs({ op: 'switch' }).ok, false);
    assert.strictEqual(validateTabArgs({ op: 'switch', tabId: 'tab-2' }).ok, false);
    assert.strictEqual(validateTabArgs({ op: 'open' }).ok, false);
    assert.strictEqual(validateTabArgs({ op: 'switch', tabId: 't2', url: 'https://example.com' }).ok, false);
  });

  it('browserSpaceKey: owner has none, agent is per agent, ephemeral per task', () => {
    assert.strictEqual(browserSpaceKey('owner', 'task-1', 'agent-a'), null);
    assert.strictEqual(browserSpaceKey(undefined, 'task-1', 'agent-a'), null);
    assert.strictEqual(browserSpaceKey('agent', 'task-1', 'agent-a'), 'agent-a');
    assert.strictEqual(browserSpaceKey('agent', 'task-1', null), 'agent');
    assert.strictEqual(browserSpaceKey('ephemeral', 'task-1', 'agent-a'), 'task-1');
  });

  it('the state line names the active tab only when there are several', () => {
    const snap = { url: 'https://example.com/', title: 'Example', elements: [] };
    assert.strictEqual(stateLine({ ...snap, tabId: 't1', tabCount: 1 }), '');
    assert.strictEqual(stateLine(snap), '');
    assert.match(stateLine({ ...snap, tabId: 't2', tabCount: 3 }), /^State: tab t2 of 3$/);
  });

  it('textMatchFailure lists candidates with their refs', () => {
    const text = textMatchFailure('Save', 'AMBIGUOUS_TEXT', [
      { ref: 'e4', role: 'button', name: 'Save' },
      { ref: 'e9', role: 'clickable', name: 'Save draft', inViewport: false },
    ]);
    assert.match(text, /\[e4\] button "Save"/);
    assert.match(text, /\[e9\] clickable "Save draft" \(offscreen\)/);
    assert.match(textMatchFailure('Nope', 'TEXT_NOT_FOUND'), /No visible element with text "Nope"/);
  });
});

describe('browser_tab routing', () => {
  it('list dispatches a tab action with the task approval and reports the tabs', async () => {
    const h = harness((a) => ({ actionId: a.actionId, ok: true, resultText: '* t1 Page t1 — https://example.com/t1', resultJson: { ...tabsJson('t1', ['t1']), op: 'list' } }));
    const res = await h.tools.browser_tab({ taskId: 'task-1', op: 'list' });
    assert.strictEqual(res.ok, true, res.text);
    assert.strictEqual(h.dispatched.length, 1);
    assert.strictEqual(h.dispatched[0].action, 'tab');
    assert.deepStrictEqual(h.dispatched[0].options, { op: 'list' });
    assert.strictEqual(h.dispatched[0].approvalId, 'ap-1');
    assert.match(res.text, /1 tab open/);
    assert.deepStrictEqual(res.data.tabs.map((t: any) => t.tabId), ['t1']);
  });

  it('new with an in-scope url opens the tab on the device and clears the old snapshot', async () => {
    const h = harness((a) => ({ actionId: a.actionId, ok: true, resultText: '', resultJson: { ...tabsJson('t2', ['t1', 't2']), op: 'new', tabId: 't2' } }), {
      task: { lastSnapshot: { id: 's1', source: 'example.com', url: 'https://example.com/', title: 'x', text: '', elements: [], authWall: false } },
    });
    const res = await h.tools.browser_tab({ taskId: 'task-1', op: 'new', url: 'https://shop.example.com/item' });
    assert.strictEqual(res.ok, true, res.text);
    assert.strictEqual(h.dispatched[0].url, 'https://shop.example.com/item', 'subdomains of an approved domain are in scope');
    assert.deepStrictEqual(h.dispatched[0].options, { op: 'new' });
    assert.match(res.text, /Opened tab t2; it is now active/);
    assert.strictEqual(h.store.get('task-1')!.lastSnapshot, null, 'refs from the previous tab must not be reused');
    assert.strictEqual(h.asks.length, 0);
  });

  it('new with an out-of-scope url asks the owner for the domain and does not open anything yet', async () => {
    const h = harness((a) => ({ actionId: a.actionId, ok: true }));
    const res = await h.tools.browser_tab({ taskId: 'task-1', op: 'new', url: 'https://other.org/page' });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.status, 'waiting_approval');
    assert.strictEqual(res.error, 'OUT_OF_SCOPE');
    assert.strictEqual(h.dispatched.length, 0, 'nothing reaches the device before the owner decides');
    assert.strictEqual(h.asks.length, 1);
    assert.strictEqual(h.asks[0].kind, 'browser_scope');
    assert.strictEqual(h.asks[0].payload.domain, 'other.org');
    assert.strictEqual(h.asks[0].payload.url, undefined, 'no url: the bridge must not navigate the active tab on approval');
    assert.strictEqual(h.asks[0].payload.tabUrl, 'https://other.org/page');
  });

  it('new with an approved out-of-scope url widens the scope and opens the tab', async () => {
    const h = harness((a) => ({ actionId: a.actionId, ok: true, resultJson: { ...tabsJson('t2', ['t1', 't2']), tabId: 't2' } }), { approval: 'approved' });
    const res = await h.tools.browser_tab({ taskId: 'task-1', op: 'new', url: 'https://other.org/page' });
    assert.strictEqual(res.ok, true, res.text);
    assert.ok(h.store.get('task-1')!.domains.includes('other.org'));
    assert.strictEqual(h.dispatched[0].url, 'https://other.org/page');
  });

  it('blocked schemes never reach the device', async () => {
    const h = harness((a) => ({ actionId: a.actionId, ok: true }));
    const res = await h.tools.browser_tab({ taskId: 'task-1', op: 'new', url: 'javascript:alert(1)' });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.error, 'SCHEME_BLOCKED');
    assert.strictEqual(h.dispatched.length, 0);
  });

  it('switch and close pass the tab id; device limits come back as clear guidance', async () => {
    const h = harness((a) => a.options?.op === 'close'
      ? { actionId: a.actionId, ok: false, status: 'error', error: 'LAST_TAB' }
      : { actionId: a.actionId, ok: true, resultJson: tabsJson('t2', ['t1', 't2']) });
    const sw = await h.tools.browser_tab({ taskId: 'task-1', op: 'switch', tabId: 't2' });
    assert.strictEqual(sw.ok, true, sw.text);
    assert.deepStrictEqual(h.dispatched[0].options, { op: 'switch', tabId: 't2' });
    assert.match(sw.text, /Switched to tab t2/);
    const cl = await h.tools.browser_tab({ taskId: 'task-1', op: 'close', tabId: 't1' });
    assert.strictEqual(cl.ok, false);
    assert.strictEqual(cl.error, 'LAST_TAB');
    assert.match(cl.text, /browser_close/);
  });

  it('TAB_LIMIT tells the model to close a tab first', async () => {
    const h = harness((a) => ({ actionId: a.actionId, ok: false, status: 'error', error: 'TAB_LIMIT' }));
    const res = await h.tools.browser_tab({ taskId: 'task-1', op: 'new' });
    assert.strictEqual(res.error, 'TAB_LIMIT');
    assert.match(res.text, /Close a tab/);
  });

  it('invalid arguments and inactive tasks are refused before the device', async () => {
    const h = harness((a) => ({ actionId: a.actionId, ok: true }));
    assert.strictEqual((await h.tools.browser_tab({ taskId: 'task-1', op: 'switch' })).error, 'INVALID_ARGUMENTS');
    assert.strictEqual((await h.tools.browser_tab({ taskId: 'task-1', op: 'teleport' })).error, 'INVALID_ARGUMENTS');
    assert.strictEqual((await h.tools.browser_tab({ taskId: 'nope', op: 'list' })).error, 'TASK_NOT_FOUND');
    const p = harness((a) => ({ actionId: a.actionId, ok: true }), { task: { status: 'pending' } });
    assert.strictEqual((await p.tools.browser_tab({ taskId: 'task-1', op: 'list' })).error, 'APPROVAL_REQUIRED');
    assert.strictEqual(h.dispatched.length + p.dispatched.length, 0);
  });

  it('the task approval covers browser_tab for the owning agent only', () => {
    const store = new InMemoryBrowserTaskStore();
    store.set(activeTask());
    const scope = createBrowserApprovalScope(store);
    assert.strictEqual(scope('browser_tab', { taskId: 'task-1' }, { agentId: 'agent-a', sessionId: 'sess-a' }), 'ap-1');
    assert.strictEqual(scope('browser_tab', { taskId: 'task-1' }, { agentId: 'agent-b', sessionId: 'sess-a' }), null);
  });
});

describe('browser_act click by text', () => {
  const after = { snapshotId: 's2', url: 'https://example.com/', title: 'Shop', elements: [{ ref: 'e7', role: 'clickable', name: 'Load more' }], authWall: false };

  it('sends the text instead of a ref and reports which element was clicked', async () => {
    const h = harness((a) => ({ actionId: a.actionId, ok: true, resultJson: { act: { ok: true, ref: 'e7', name: 'Load more', byText: true }, after } }));
    const res = await h.tools.browser_act({ taskId: 'task-1', text: 'load more', kind: 'click' });
    assert.strictEqual(res.ok, true, res.text);
    assert.strictEqual(h.dispatched[0].ref, undefined);
    assert.strictEqual(h.dispatched[0].options?.text, 'load more');
    assert.strictEqual(h.dispatched[0].options?.allowCommit, false);
    assert.match(res.text, /Clicked \[e7\] "Load more" \(matched by text\)/);
  });

  it('reports a click that opened a new tab', async () => {
    const h = harness((a) => ({ actionId: a.actionId, ok: true, resultJson: { act: { ok: true, ref: 'e3' }, after, newTab: 't2' } }));
    const res = await h.tools.browser_act({ taskId: 'task-1', ref: 'e3', kind: 'click' });
    assert.strictEqual(res.ok, true, res.text);
    assert.match(res.text, /opened a new tab t2; it is now the active tab/);
    assert.strictEqual(res.data.newTab, 't2');
  });

  it('ambiguous text returns the candidates to act on by ref', async () => {
    const h = harness((a) => ({
      actionId: a.actionId, ok: false, status: 'error', error: 'AMBIGUOUS_TEXT',
      resultJson: { ok: false, error: 'AMBIGUOUS_TEXT', candidates: [{ ref: 'e4', role: 'button', name: 'Save' }, { ref: 'e5', role: 'a', name: 'Save' }] },
    }));
    const res = await h.tools.browser_act({ taskId: 'task-1', text: 'Save', kind: 'click' });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.error, 'AMBIGUOUS_TEXT');
    assert.match(res.text, /\[e4\] button "Save"/);
    assert.strictEqual(res.data.candidates.length, 2);
  });

  it('a text click that needs commit approval asks for the resolved ref', async () => {
    const h = harness((a) => a.action === 'snapshot'
      ? { actionId: a.actionId, ok: true, resultText: '', resultJson: { snapshotId: 's3', url: 'https://example.com/cart', title: 'Cart', elements: [{ ref: 'e12', role: 'button', name: 'Place order' }] } }
      : { actionId: a.actionId, ok: false, status: 'error', error: 'COMMIT_REQUIRES_APPROVAL', resultJson: { ok: false, error: 'COMMIT_REQUIRES_APPROVAL', ref: 'e12', name: 'Place order' } });
    const res = await h.tools.browser_act({ taskId: 'task-1', text: 'Place order', kind: 'click' });
    assert.strictEqual(res.status, 'waiting_approval', res.text);
    const commit = h.asks.find((x) => x.kind === 'browser_commit');
    assert.ok(commit, 'a commit ask was raised');
    assert.strictEqual(commit.payload.ref, 'e12', 'the bridge replays the approved commit by this ref');
    assert.strictEqual(commit.payload.elementName, 'Place order');
    assert.strictEqual(commit.payload.elementRole, 'button');
  });

  it('rejects ref+text, text for non-clicks, and neither', async () => {
    const h = harness((a) => ({ actionId: a.actionId, ok: true }));
    assert.strictEqual((await h.tools.browser_act({ taskId: 'task-1', ref: 'e1', text: 'x', kind: 'click' })).error, 'INVALID_ARGUMENTS');
    assert.strictEqual((await h.tools.browser_act({ taskId: 'task-1', text: 'Email', kind: 'fill', value: 'a' })).error, 'INVALID_ARGUMENTS');
    assert.strictEqual((await h.tools.browser_act({ taskId: 'task-1', kind: 'click' })).error, 'INVALID_ARGUMENTS');
    assert.strictEqual(h.dispatched.length, 0);
  });
});

describe('browser_open spaces', () => {
  for (const [space, key] of [['ephemeral', 'TASK'], ['agent', 'agent-a'], ['owner', null]] as const) {
    it(`space "${space}" records its profile key`, async () => {
      const { notesManager, configManager } = deps();
      const store = new InMemoryBrowserTaskStore();
      const asks: any[] = [];
      const pending = async (input: any) => { asks.push(input); return { status: 'pending', approvalId: input.approvalId } as any; };
      const tools = createBrowserTools({ dispatchAction: async () => ({ actionId: 'x', ok: true }), requestApproval: pending }, store, pending, () => {}, () => {}, notesManager, configManager);
      const res = await tools.browser_open({ goal: 'look around', url: 'https://example.com', space }, { agentId: 'agent-a' } as any);
      const task = store.get(res.taskId!)!;
      assert.strictEqual(task.space, space);
      assert.strictEqual(task.spaceKey, key === 'TASK' ? task.taskId : key);
      if (space === 'ephemeral') assert.match(asks[0].summary, /incognito/, 'the owner sees it is incognito');
    });
  }

  it('rejects an unknown space', async () => {
    const { notesManager, configManager } = deps();
    const store = new InMemoryBrowserTaskStore();
    const pending = async (input: any) => ({ status: 'pending', approvalId: input.approvalId } as any);
    const tools = createBrowserTools({ dispatchAction: async () => ({ actionId: 'x', ok: true }), requestApproval: pending }, store, pending, () => {}, () => {}, notesManager, configManager);
    const res = await tools.browser_open({ goal: 'look around', url: 'https://example.com', space: 'private' as any });
    assert.strictEqual(res.error, 'INVALID_ARGUMENTS');
    assert.match(res.text, /incognito/);
  });
});

describe('ToolGateway browser_tab', () => {
  it('a browser_task approval authorizes browser_tab for its task', async () => {
    const g = createTempDb('global');
    cleanups.push(g.cleanup);
    const db = g.db;
    const now = Date.now();
    db.run(`INSERT OR IGNORE INTO projects (id, name, created_at) VALUES ('proj-t', 'T', ?)`, now);
    db.run(`INSERT INTO agents (id, project_id, name, description, instructions, created_at, updated_at) VALUES ('agent-1', 'proj-t', 'A', 'D', 'i', ?, ?)`, now, now);
    const approvalManager = new ApprovalManager(60_000, new ApprovalStore(db));
    const mcpManager = new McpManager(db, new InMemorySecretStore());
    const gateway = new ToolGateway({ db, mcpManager, usageManager: new UsageManager(db), approvalManager, configManager: new DbConfigManager(db) });
    mcpManager.setRegistrationLookup((serverId: string, tool: string) => gateway.toolRegistration(serverId, tool));
    mcpManager.registerBundledServer('browser', [{ name: 'browser_tab', description: '', inputSchema: { type: 'object', properties: {} } }], async () => ({ ok: true }));
    const server = mcpManager.upsertServer({ name: 'browser', kind: 'bundled', enabled: true });
    mcpManager.attachServerForAgent('agent-1', server.serverId, ['browser_tab']);
    gateway.registerTool(server.serverId, 'browser_tab', { sideEffecting: true, mutatesProject: false });
    approvalManager.request({
      approvalId: 'ap-1', kind: 'browser_task', toolName: 'browser_task', summary: 't',
      payload: { taskId: 'task-1', goal: 't', domains: ['example.com'], space: 'owner', durationMin: 15, url: 'https://example.com' },
      policy: 'wake_and_ask', notify: true,
    });
    approvalManager.decide('ap-1', 'approve');
    const ok = await gateway.callTool('agent-1', server.serverId, 'browser_tab', { taskId: 'task-1', op: 'list' }, { approvalId: 'ap-1' });
    assert.strictEqual(ok.ok, true, JSON.stringify(ok));
    const other = await gateway.callTool('agent-1', server.serverId, 'browser_tab', { taskId: 'task-2', op: 'list' }, { approvalId: 'ap-1' });
    assert.strictEqual(other.ok, false, 'another task is not covered');
  });
});

describe('browser_wait arguments', () => {
  it('rejects waiting for text or a ref without saying which, instead of timing out', async () => {
    const { tools, dispatched } = harness((a) => ({ actionId: a.actionId, ok: true }));
    for (const forWhat of ['text', 'ref']) {
      const res = await tools.browser_wait({ taskId: 'task-1', for: forWhat, timeoutMs: 10000 });
      assert.strictEqual(res.error, 'INVALID_ARGUMENTS');
      assert.match(res.text, /needs value/);
    }
    assert.strictEqual(dispatched.length, 0);
    const ok = await tools.browser_wait({ taskId: 'task-1', for: 'text', value: 'Account Suspended' });
    assert.strictEqual(ok.ok, true);
    assert.strictEqual(dispatched.length, 1);
  });
});

describe('blocked navigation after a click', () => {
  it('tells the agent the click left the approved sites and how to go there', async () => {
    let storeRef: InMemoryBrowserTaskStore;
    const { tools, store } = harness((a) => {
      if (a.action === 'act') {
        const t = storeRef.get('task-1')!;
        t.lastBlocked = { url: 'https://www.iana.org/help/example-domains', detail: 'Out of scope domain', at: Date.now() };
        storeRef.set(t);
        return { actionId: a.actionId, ok: true, resultJson: { act: { ref: 'e1', name: 'Learn more' }, after: { id: 's2', source: 'example.com', url: 'https://example.com/', title: 'Example Domain', text: '', elements: [] } } } as any;
      }
      return { actionId: a.actionId, ok: true };
    });
    storeRef = store;
    const res = await tools.browser_act({ taskId: 'task-1', kind: 'click', text: 'Learn more' });
    assert.strictEqual(res.ok, true);
    assert.match(res.text, /outside this task's sites \(example\.com\).*browser_navigate/);
  });
});

describe('browser_act failures and scrolling', () => {
  const snapshotReply = (a: BrowserAction): BrowserResult => ({ actionId: a.actionId, ok: true, resultText: '', resultJson: { snapshotId: 's9', url: 'https://example.com/stats', title: 'Stats', text: '[e40] button "About"', elements: [{ ref: 'e40', role: 'button', name: 'About' }] } });

  it('a stale ref comes back with the reason and the page as it is now', async () => {
    const h = harness((a) => a.action === 'snapshot'
      ? snapshotReply(a)
      : { actionId: a.actionId, ok: false, status: 'error', error: 'STALE_REF', resultJson: { ok: false, error: 'STALE_REF', detail: 'e12 (button "About") was re-rendered and 2 elements now match it' } });
    const res = await h.tools.browser_act({ taskId: 'task-1', ref: 'e12', kind: 'click' });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.error, 'STALE_REF');
    assert.match(res.text, /Could not click \[e12\]: e12 \(button "About"\) was re-rendered and 2 elements now match it/);
    assert.match(res.text, /Refs are only good for the page they came from/);
    assert.match(res.text, /The page now \(act on these refs/);
    assert.match(res.text, /\[e40\]/);
    assert.ok(h.dispatched.some((a) => a.action === 'snapshot'), 'a fresh snapshot was taken');
  });

  it('a covered element names what is in the way', async () => {
    const h = harness((a) => a.action === 'snapshot'
      ? snapshotReply(a)
      : { actionId: a.actionId, ok: false, status: 'error', error: 'NOT_INTERACTABLE', resultJson: { ok: false, error: 'NOT_INTERACTABLE', ref: 'e7', name: 'Check Ban Status', detail: 'it is covered by <div.modal> "Cookies" [e50] at its click point' } });
    const res = await h.tools.browser_act({ taskId: 'task-1', ref: 'e7', kind: 'click' });
    assert.match(res.text, /^Could not click \[e7\] "Check Ban Status": it is covered by <div\.modal> "Cookies" \[e50\]/);
  });

  it('scroll with no ref or text scrolls the page and reports where it stopped', async () => {
    const h = harness((a) => ({ actionId: a.actionId, ok: true, resultJson: {
      act: { ok: true, kind: 'scroll', name: 'page', scroll: { target: 'page', from: 0, to: 600, max: 2000, atTop: false, atEnd: false } },
      after: { snapshotId: 's2', url: 'https://example.com/', title: 'Home', elements: [] },
    } }));
    const res = await h.tools.browser_act({ taskId: 'task-1', kind: 'scroll', value: '600' });
    assert.strictEqual(res.ok, true, res.text);
    assert.match(res.text, /Scrolled the page from 0px to 600px of 2000px\./);
    assert.ok(!/matched by text/.test(res.text));
    const sent = h.dispatched.find((a) => a.action === 'act');
    assert.strictEqual(sent?.ref, undefined);
  });

  it('validateActTarget lets only scroll go without a target', () => {
    assert.deepStrictEqual(validateActTarget({ kind: 'scroll' }), { ok: true });
    assert.strictEqual(validateActTarget({ kind: 'click' }).ok, false);
  });

  it('a re-found ref is reported', async () => {
    const h = harness((a) => ({ actionId: a.actionId, ok: true, resultJson: {
      act: { ok: true, kind: 'click', ref: 'e15', name: 'Comments', refound: 'name' },
      after: { snapshotId: 's2', url: 'https://example.com/', title: 'Home', elements: [] },
    } }));
    const res = await h.tools.browser_act({ taskId: 'task-1', ref: 'e15', kind: 'click' });
    assert.match(res.text, /\[e15\] had been re-rendered by the page; found it again by its role and name\./);
  });

  it('failure and scroll texts', () => {
    assert.strictEqual(actFailureText('INVALID_ARGUMENTS', { kind: 'scroll' }, undefined, 'scroll value must be "down"'), 'Invalid arguments: scroll value must be "down".');
    assert.match(actFailureText('NOT_INTERACTABLE', { ref: 'e3', kind: 'fill' }, 'Email', 'it is not enabled (disabled)'), /^Could not fill in \[e3\] "Email": it is not enabled \(disabled\)\.$/);
    assert.strictEqual(scrollNote({ target: 'page', from: 1900, to: 2000, max: 2000, atEnd: true }), 'Scrolled the page from 1900px to 2000px of 2000px (reached the end).');
    assert.strictEqual(scrollNote({ target: 'page', from: 2000, to: 2000, max: 2000, atEnd: true }), 'Scrolled the page: it did not move (reached the end); position 2000px of 2000px.');
    assert.strictEqual(scrollNote(undefined), undefined);
  });
});
