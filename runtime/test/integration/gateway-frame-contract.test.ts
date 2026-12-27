/**
 * C1 contract between the Admin Gateway scope allowlist, the `pa` CLI and the runtime
 * bridge (docs/pa-cli-design.md §3.1, §4.5). The gateway forwards only frames listed in
 * shared/protocol/gateway-scopes.json; this test proves each forwarded type is one the
 * runtime actually handles, and round-trips the §4.5 "gap" rows (memory, schedules,
 * budgets, provider test, model groups) through a real loopback bridge.
 */
import test from 'node:test';
import assert from 'node:assert';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { ScheduleManager } from '../../src/scheduler/index.ts';
import { NotesManager } from '../../src/memory/index.ts';
import { UsageManager } from '../../src/usage/index.ts';
import { DbConfigManager } from '../../src/config/index.ts';
import { McpManager, InMemorySecretStore } from '../../src/mcp/index.ts';
import { defaultModelGroupsConfig, validateModelGroupsConfig } from '../../../shared/validation/model-groups.ts';
import { createTestBridge, createTempDb, waitForFrame, type TestEnvelope } from '../helpers/test-utils.ts';

interface ScopeFile {
  scopes: string[];
  gatewayOnly: Record<string, string>;
  inbound: Record<string, string>;
  outbound: Record<string, string>;
  forbiddenPayloadFields: Record<string, string[]>;
  allowedPayloadValues: Record<string, Record<string, string[]>>;
  actorFields: Record<string, string>;
}

const scopeFile = JSON.parse(
  readFileSync(resolve(import.meta.dirname, '../../../shared/protocol/gateway-scopes.json'), 'utf8'),
) as ScopeFile;

function runtimeSources(): string {
  const roots = ['src/bridge', 'src/git', 'src/browser', 'src/setup'].map((dir) => resolve(import.meta.dirname, '../..', dir));
  return roots.flatMap((dir) => readdirSync(dir).filter((f) => f.endsWith('.ts')).map((f) => readFileSync(resolve(dir, f), 'utf8'))).join('\n');
}

function hello(ws: any): void {
  ws.send(JSON.stringify({ v: 1, id: 'h1', type: 'hello', ts: Date.now(), payload: { resumeFromSeq: 0 } }));
}
function send(ws: any, id: string, type: string, payload: unknown): void {
  ws.send(JSON.stringify({ v: 1, id, type, ts: Date.now(), payload }));
}

test('gateway scope file uses only the four PRD scopes and never overlaps gateway-only frames', () => {
  assert.deepEqual(scopeFile.scopes, ['read', 'chat', 'admin:config', 'admin:secrets']);
  for (const table of [scopeFile.gatewayOnly, scopeFile.inbound, scopeFile.outbound]) {
    for (const [type, scope] of Object.entries(table)) assert.ok(scopeFile.scopes.includes(scope), `${type} -> ${scope}`);
  }
  for (const type of Object.keys(scopeFile.gatewayOnly)) assert.ok(!(type in scopeFile.inbound), `${type} must not be forwarded`);
  // Secrets and supervisor-internal frames must never be forwardable.
  for (const type of ['secrets.set', 'hello', 'mcp.token', 'git.credentials.persisted', 'git.accounts.addToken', 'browser.action',
    'browser.result', 'toolhost.exec', 'tool_call', 'schedule.dispatch_due', 'approval.expire', 'mcp.call_tool']) {
    assert.ok(!(type in scopeFile.inbound), `${type} must not be forwardable`);
  }
  // R1b: renaming, archiving and deleting chats or project files stays on the phone, where
  // the owner confirms what is lost; a paired computer cannot send these frames.
  for (const type of ['sessions.rename', 'sessions.archive', 'sessions.deletePreview', 'sessions.delete', 'projects.files.delete', 'projects.import.abort']) {
    assert.ok(!(type in scopeFile.inbound), `${type} must not be forwardable`);
  }
  for (const type of ['git.credentials.persist', 'secrets.set', 'browser.action', 'browser.task', 'browser.settings.cookies.request', 'toolhost.output']) {
    assert.ok(!(type in scopeFile.outbound), `${type} must never reach a device`);
  }
  assert.deepEqual(scopeFile.forbiddenPayloadFields['keys.test'], ['apiKey', 'save']);
  // The app never lets the owner type an MCP command; a computer must not either.
  assert.deepEqual(scopeFile.forbiddenPayloadFields['mcp.upsert'], ['command', 'args', 'envJson']);
  // Schedules created from a computer never carry pre-authorization; config writes are
  // limited to the keys Settings writes, with the actor stamped by the gateway.
  assert.deepEqual(scopeFile.forbiddenPayloadFields['schedule.update'], ['preauthJson', 'schedule.preauthJson']);
  assert.deepEqual(scopeFile.allowedPayloadValues['config.set'], { key: ['model_groups', 'browser.http_hosts', 'tool.*.enabled'] });
  assert.deepEqual(scopeFile.allowedPayloadValues['schedule.update'], { '?wakePolicy': ['wake_and_ask', 'auto_reject'], '?schedule.wakePolicy': ['wake_and_ask', 'auto_reject'] });
  assert.equal(scopeFile.actorFields['config.set'], 'changed_by');
  assert.ok(!('config.rollback' in scopeFile.inbound));
});

test('every frame the gateway forwards is handled by the runtime bridge', () => {
  const sources = runtimeSources();
  for (const type of Object.keys(scopeFile.inbound)) {
    const handled = sources.includes(`msg.type === '${type}'`) || sources.includes(`case '${type}'`);
    assert.ok(handled, `runtime has no handler for forwarded frame ${type}`);
  }
});

test('§4.5 gap rows round-trip through the bridge with the response types the CLI waits for', async () => {
  const project = createTempDb('project');
  const global = createTempDb('global');
  const notesManager = new NotesManager(project.db, 'default');
  const scheduleManager = new ScheduleManager(project.db, 'default');
  const usageManager = new UsageManager(global.db);
  const configManager = new DbConfigManager(global.db);
  const mcpManager = new McpManager(global.db, new InMemorySecretStore());
  const ctx = await createTestBridge({ token: 'tok-contract', notesManager, scheduleManager, usageManager, configManager, mcpManager, globalDb: global.db, projectDb: project.db });
  try {
    const ws = await ctx.connect();
    hello(ws);
    await waitForFrame(ws, (e) => e.type === 'ready');
    const ask = async (id: string, type: string, payload: unknown, responseType: string): Promise<TestEnvelope> => {
      const pending = waitForFrame(ws, (e) => e.type === responseType);
      send(ws, id, type, payload);
      return pending;
    };

    // Memory = notes.* (the Memory tab's frames; no duplicate memory.* API).
    // Exactly the payload `pa memory add` sends.
    const added = await ask('m1', 'notes.upsert', { title: 'Deploy window', body: 'Fridays are frozen', tags: ['ops'], source: 'user' }, 'notes.upserted');
    assert.equal(added.payload.source, 'user');
    const noteId = added.payload.id as string;
    assert.ok(noteId);
    const found = await ask('m2', 'notes.search', { query: 'frozen' }, 'notes.results');
    assert.ok((found.payload.results as Array<{ id: string }>).some((n) => n.id === noteId));
    const listed = await ask('m3', 'notes.search', { query: '' }, 'notes.results');
    assert.equal((listed.payload.results as unknown[]).length, 1, 'empty query lists notes');
    const removed = await ask('m4', 'notes.delete', { id: noteId }, 'notes.deleted');
    assert.equal(removed.payload.deleted, true);

    // Schedules: create and delete exist on schedule.update.
    const created = await ask('s1', 'schedule.update', { schedule: { id: 'cli-sched', projectId: 'default', agentId: 'agent-1', cronExpr: '0 9 * * *', enabled: true, wakePolicy: 'wake_and_ask' } }, 'schedule.updated');
    assert.equal(created.payload.id, 'cli-sched');
    const paused = await ask('s2', 'schedule.update', { action: 'pause', id: 'cli-sched' }, 'schedule.updated');
    assert.equal(paused.payload.enabled, false);
    const deleted = await ask('s3', 'schedule.update', { action: 'delete', id: 'cli-sched' }, 'schedule.updated');
    assert.equal(deleted.payload.deleted, true);

    // Budgets: set, list, remove (limit null).
    // `pa budget set … cost_day 0.50` sends micro-USD, like Settings › Usage.
    const set = await ask('b1', 'budgets.set', { scope: 'agent', scopeId: 'agent-1', kind: 'cost_day', limit: 500_000 }, 'budgets.set');
    assert.equal(set.payload.ok, true);
    assert.equal((set.payload.row as { limitValue: number }).limitValue, 500_000);
    const budgets = await ask('b2', 'budgets.list', {}, 'budgets.list');
    assert.equal((budgets.payload.rows as unknown[]).length, 1);
    const unset = await ask('b3', 'budgets.set', { scope: 'agent', scopeId: 'agent-1', kind: 'cost_day', limit: null }, 'budgets.set');
    assert.equal(unset.payload.removed, true);

    // Provider test without a key answers explicitly and offline (no fallback, no network).
    const tested = await ask('k1', 'keys.test', { provider: 'groq' }, 'keys.tested');
    assert.equal(tested.payload.ok, false);
    assert.equal(tested.payload.provider, 'groq');

    // Model groups: revisioned config.get/config.set with the shared validator.
    const current = await ask('g1', 'config.get', { key: 'model_groups' }, 'config.value');
    const doc = validateModelGroupsConfig(JSON.parse(current.payload.value as string));
    const revision = current.payload.revision as number;
    doc.groups['@fast'].order.reverse();
    const saved = await ask('g2', 'config.set', { key: 'model_groups', value_json: JSON.stringify(doc), changed_by: 'device:test', expectedRevision: revision }, 'config.set');
    assert.equal(saved.payload.ok, true);
    const stale = await ask('g3', 'config.set', { key: 'model_groups', value_json: JSON.stringify(defaultModelGroupsConfig()), changed_by: 'device:test', expectedRevision: revision }, 'config.set');
    assert.equal(stale.payload.ok, false);
    assert.equal((stale.payload.error as { code: string }).code, 'CONFIG_REVISION_CONFLICT');
    const invalid = await ask('g4', 'config.set', { key: 'model_groups', value_json: JSON.stringify({ version: 1, groups: { '@fast': { order: ['kilo'] }, '@reasoning': { order: ['kilo'] } } }), changed_by: 'device:test' }, 'config.set');
    assert.equal(invalid.payload.ok, false);
  } finally {
    ctx.stop();
    project.cleanup();
    global.cleanup();
  }
});
