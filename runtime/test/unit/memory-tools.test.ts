import test from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WebSocket } from 'ws';
import { ProjectManager } from '../../src/projects/manager.ts';
import { NotesManager } from '../../src/memory/index.ts';
import { createMemoryTools, MEMORY_TOOL_REGISTRATIONS } from '../../src/memory/tools.ts';
import { createBrowserTools } from '../../src/browser/tools.js';
import { InMemoryBrowserTaskStore } from '../../src/browser/tasks.js';
import { DbConfigManager } from '../../src/config/index.js';
import type { BundledToolContext } from '../../src/mcp/index.js';
import { createTempDb, createTestBridge, waitForFrame } from '../helpers/test-utils.ts';

function setup() {
  const globalDb = createTempDb('global');
  const workspacesRoot = realpathSync(mkdtempSync(join(tmpdir(), 'pa-mem-')));
  // Project databases go under DATA_DIR; keep them out of the repository.
  process.env.DATA_DIR = workspacesRoot;
  const projects = new ProjectManager(globalDb.db, { workspacesRoot });
  const a = projects.createProject({ name: 'Alpha', type: 'notes_only' });
  const b = projects.createProject({ name: 'Beta', type: 'notes_only' });
  const config = new DbConfigManager(globalDb.db);
  return {
    globalDb, projects, a, b, config,
    notes: (id: string) => new NotesManager(projects.openProjectDb(id), id),
    cleanup() {
      projects.close();
      globalDb.cleanup();
      rmSync(workspacesRoot, { recursive: true, force: true });
    },
  };
}

const ctx = (sessionId?: string): BundledToolContext => ({ agentId: 'agent-1', sessionId, signal: new AbortController().signal });

test('memory tools are read/low-risk registrations (no per-call ask)', () => {
  assert.deepEqual(MEMORY_TOOL_REGISTRATIONS.map((r) => [r.tool, r.sideEffecting, r.mutatesProject]), [
    ['memory_search', false, false],
    ['memory_save', false, false],
  ]);
});

test('memory_save writes into the chat\'s project only; memory_search finds it there', async () => {
  const s = setup();
  try {
    const sessions = new Map([['sess-b', s.b.id]]);
    const tools = createMemoryTools({
      notesFor: s.notes,
      projectOfSession: (id) => sessions.get(id),
      activeProjectId: () => s.a.id,
      config: s.config,
    });

    // The session belongs to Beta even though Alpha is active.
    const saved = await tools.handler('memory_save', { title: 'Deploy target', body: 'Staging lives on fly.io', tags: ['ops', 'ops', ''] }, ctx('sess-b')) as Record<string, unknown>;
    assert.equal(saved.ok, true);
    assert.equal(saved.projectId, s.b.id);
    const inB = s.notes(s.b.id).listNotes();
    assert.equal(inB.length, 1);
    assert.equal(inB[0].source, 'agent');
    assert.deepEqual(inB[0].tags, ['ops']);
    assert.equal(s.notes(s.a.id).listNotes().length, 0);

    const found = await tools.handler('memory_search', { query: 'staging' }, ctx('sess-b')) as { results: Array<{ title: string }> };
    assert.deepEqual(found.results.map((r) => r.title), ['Deploy target']);
    const elsewhere = await tools.handler('memory_search', { query: 'staging' }, ctx()) as { projectId: string; results: unknown[] };
    assert.equal(elsewhere.projectId, s.a.id);
    assert.equal(elsewhere.results.length, 0);

    // Same title again: superseded (history kept), one active note.
    const again = await tools.handler('memory_save', { title: 'deploy target', body: 'Staging moved to render.com' }, ctx('sess-b')) as Record<string, unknown>;
    assert.equal(again.updated, true);
    const current = s.notes(s.b.id).listNotes();
    assert.equal(current.length, 1);
    assert.match(current[0].body, /render\.com/);
    assert.equal(s.notes(s.b.id).listNotes({ includeSuperseded: true }).length, 2);

    const invalid = await tools.handler('memory_save', { title: '', body: 'x' }, ctx()) as Record<string, unknown>;
    assert.equal(invalid.ok, false);
    assert.match(String(invalid.error), /INVALID_ARGUMENT/);
  } finally {
    s.cleanup();
  }
});

test('memory_search honours the memory_search setting (maxResults)', async () => {
  const s = setup();
  try {
    const tools = createMemoryTools({ notesFor: s.notes, projectOfSession: () => undefined, activeProjectId: () => s.a.id, config: s.config });
    for (let i = 0; i < 5; i++) await tools.handler('memory_save', { title: `Fact ${i}`, body: `widget fact number ${i}` }, ctx());
    s.config.setConfig('tool.memory_search', JSON.stringify({ kind: 'memory_search', config: { mode: 'fts', maxResults: 2 } }), 'test');
    const found = await tools.handler('memory_search', { query: 'widget', limit: 10 }, ctx()) as { count: number };
    assert.equal(found.count, 2);
  } finally {
    s.cleanup();
  }
});

async function send(ws: WebSocket, type: string, payload: Record<string, unknown>, reply = type) {
  ws.send(JSON.stringify({ v: 1, id: `${type}-${Math.random()}`, type, ts: Date.now(), payload }));
  return (await waitForFrame<{ payload: Record<string, any> }>(ws, (e) => e.type === reply)).payload;
}

test('Bridge: agent memory shows in the Memory tab of its project, and browser flow notes follow a project switch', async () => {
  const s = setup();
  const legacy = createTempDb('project');
  // The boot-time manager is bound to the legacy store, as in index.ts.
  const bridge = await createTestBridge({
    globalDb: s.globalDb.db,
    projectManager: s.projects,
    projectId: s.a.id,
    notesManager: new NotesManager(legacy.db, s.a.id),
  });
  const ws = await bridge.connect();
  try {
    const tools = createMemoryTools({
      notesFor: (id) => bridge.bridge.notesFor(id),
      projectOfSession: () => undefined,
      activeProjectId: () => bridge.bridge.activeProjectId,
      config: s.config,
    });
    await tools.handler('memory_save', { title: 'Owner prefers metric units', body: 'Use km and kg.' }, ctx());
    const tab = await send(ws, 'notes.search', { query: '', mode: 'fts', limit: 50, projectId: s.a.id }, 'notes.results');
    assert.deepEqual(tab.results.map((n: { title: string }) => n.title), ['Owner prefers metric units']);
    assert.equal(new NotesManager(legacy.db, s.a.id).listNotes().length, 0);

    const store = new InMemoryBrowserTaskStore();
    const browser = createBrowserTools(
      { dispatchAction: async (a) => ({ actionId: a.actionId, ok: true }), requestApproval: async () => ({ status: 'approved' }) as never },
      store,
      async () => ({ status: 'approved' }) as never,
      () => {},
      () => {},
      () => bridge.bridge.notesFor(bridge.bridge.activeProjectId),
      s.config,
    );

    const switched = await send(ws, 'projects.switch', { projectId: s.b.id }, 'projects.switched');
    assert.equal(switched.ok, true);
    store.set({
      taskId: 'task-1', agentId: null, sessionId: null, goal: 'buy a widget', domains: ['example.com'], space: 'owner', spaceKey: null,
      status: 'active', approvalId: 'ap-1', createdAt: Date.now(), expiresAt: Date.now() + 60_000, lastSnapshot: null, mode: 'AGENT',
      httpHosts: [], steps: [{ action: 'act', role: 'button', name: 'Buy', kind: 'click' }], lastActionSuccessful: true,
      paymentTakeover: false, flowHintShown: false,
    } as never);
    await browser.browser_close({ taskId: 'task-1' } as never);

    assert.equal(s.notes(s.b.id).listNotes({ tag: 'browser_flow' }).length, 1);
    assert.equal(s.notes(s.a.id).listNotes({ tag: 'browser_flow' }).length, 0);
    const tabB = await send(ws, 'notes.search', { query: '', mode: 'fts', limit: 50, projectId: s.b.id }, 'notes.results');
    assert.deepEqual(tabB.results.map((n: { title: string }) => n.title), ['Browser flow: example.com']);
  } finally {
    bridge.stop();
    legacy.cleanup();
    s.cleanup();
  }
});
