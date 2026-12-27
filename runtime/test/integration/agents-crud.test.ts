import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WebSocket } from 'ws';
import { ApprovalManager } from '../../src/approval/index.ts';
import { ProjectManager } from '../../src/projects/manager.ts';
import { seedBuiltInAgents } from '../../src/agents/defaults.ts';
import { createTempDb, createTestBridge, waitForFrame, type TestEnvelope } from '../helpers/test-utils.ts';

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'pa-agents-'));
  const previous = process.env.DATA_DIR;
  process.env.DATA_DIR = dir;
  const global = createTempDb('global');
  const pm = new ProjectManager(global.db);
  const a = pm.createProject({ name: 'A', type: 'notes_only' });
  const b = pm.createProject({ name: 'B', type: 'notes_only' });
  seedBuiltInAgents(global.db, a.id);
  const aDb = pm.openProjectDb(a.id), bDb = pm.openProjectDb(b.id);
  const bridge = await createTestBridge({ projectManager: pm, projectId: a.id, globalDb: global.db, approvalManager: new ApprovalManager() });
  async function client() {
    const ws = await bridge.connect();
    ws.send(JSON.stringify({ v: 1, id: 'hello', type: 'hello', ts: Date.now(), payload: {} }));
    await waitForFrame(ws, e => e.type === 'ready');
    return ws;
  }
  return {
    a, b, aDb, bDb, global: global.db, client,
    cleanup() {
      bridge.stop(); pm.closeProjectDb(a.id); pm.closeProjectDb(b.id); global.cleanup();
      if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function send(ws: WebSocket, id: string, type: string, payload: unknown) {
  ws.send(JSON.stringify({ v: 1, id, type, ts: Date.now(), payload }));
}

/** Collect every frame of `type` that arrives within `ms`. */
function collect(ws: WebSocket, type: string, ms = 150): Promise<TestEnvelope[]> {
  const frames: TestEnvelope[] = [];
  const handler = (data: Buffer) => {
    const env = JSON.parse(data.toString()) as TestEnvelope;
    if (env.type === type) frames.push(env);
  };
  ws.on('message', handler);
  return new Promise(resolve => setTimeout(() => { ws.off('message', handler); resolve(frames); }, ms));
}

test('integration: agents.create broadcasts the new agent; validation errors reach only the requester', async () => {
  const f = await fixture();
  try {
    const owner = await f.client();
    const other = await f.client();

    const ownerCreated = waitForFrame(owner, e => e.type === 'agents.created');
    const otherCreated = waitForFrame(other, e => e.type === 'agents.created');
    send(owner, 'create-1', 'agents.create', { name: '  Inbox Triage ', description: 'Sorts mail', modelGroup: 'Pro', avatar: { style: 'shapes', seed: 's' }, approvalMode: 'plan_only' });
    const [mine, theirs] = await Promise.all([ownerCreated, otherCreated]);
    assert.equal(mine.payload.ok, true);
    assert.equal(mine.payload.requestId, 'create-1');
    assert.deepEqual(theirs.payload, mine.payload);
    const agent = mine.payload.agent;
    assert.equal(agent.name, 'Inbox Triage');
    assert.equal(agent.approvalMode, 'plan_only');
    assert.deepEqual(JSON.parse(agent.configJson), { modelGroup: '@reasoning', avatarStyle: 'shapes', avatarSeed: 's' });
    assert.equal(f.global.query<{ project_id: string }>('SELECT project_id FROM agents WHERE id = ?', agent.id)[0].project_id, f.a.id);

    const listed = waitForFrame(owner, e => e.type === 'agents.list');
    send(owner, 'list', 'agents.list', {});
    assert.ok((await listed).payload.agents.some((x: { id: string }) => x.id === agent.id));

    const otherSaw = collect(other, 'agents.created');
    const duplicate = waitForFrame(owner, e => e.type === 'agents.created');
    send(owner, 'create-dup', 'agents.create', { name: 'inbox triage' });
    assert.deepEqual((await duplicate).payload, { ok: false, requestId: 'create-dup', reason: 'NAME_TAKEN' });
    assert.equal((await otherSaw).length, 0);

    const blank = waitForFrame(owner, e => e.type === 'agents.created');
    send(owner, 'create-blank', 'agents.create', {});
    assert.equal((await blank).payload.reason, 'NAME_REQUIRED');
    assert.equal(f.global.query('SELECT id FROM agents').length, 4);
  } finally { f.cleanup(); }
});

test('integration: agents.delete removes conversations across projects, broadcasts, and refuses the last agent', async () => {
  const f = await fixture();
  try {
    const owner = await f.client();
    const other = await f.client();
    const now = Date.now();
    for (const [db, project, session, agent] of [
      [f.aDb, f.a.id, 'a-lead', 'agent-lead-gen'], [f.bDb, f.b.id, 'b-lead', 'agent-lead-gen'], [f.aDb, f.a.id, 'a-scout', 'agent-research'],
    ] as const) {
      db.run('INSERT INTO sessions (id, project_id, agent_id, started_at, last_message_at) VALUES (?, ?, ?, ?, ?)', session, project, agent, now, now);
      db.run('INSERT INTO messages (id, session_id, role, content, ts, seq) VALUES (?, ?, ?, ?, ?, ?)', `m-${session}`, session, 'user', 'hi', now, 1);
    }

    const ownerDeleted = waitForFrame(owner, e => e.type === 'agents.deleted');
    const otherDeleted = waitForFrame(other, e => e.type === 'agents.deleted');
    send(owner, 'del-1', 'agents.delete', { agentId: 'agent-lead-gen' });
    const [mine, theirs] = await Promise.all([ownerDeleted, otherDeleted]);
    assert.deepEqual(mine.payload, { ok: true, requestId: 'del-1', agentId: 'agent-lead-gen', deletedSessions: 2 });
    assert.deepEqual(theirs.payload, mine.payload);
    assert.deepEqual(f.aDb.query<{ id: string }>('SELECT id FROM sessions').map(r => r.id), ['a-scout']);
    assert.equal(f.bDb.query('SELECT id FROM sessions').length, 0);
    assert.equal(f.bDb.query('SELECT id FROM messages').length, 0);

    const missing = waitForFrame(owner, e => e.type === 'agents.deleted');
    send(owner, 'del-missing', 'agents.delete', { agentId: 'agent-lead-gen' });
    assert.deepEqual((await missing).payload, { ok: false, requestId: 'del-missing', agentId: 'agent-lead-gen', reason: 'AGENT_NOT_FOUND' });

    const second = waitForFrame(owner, e => e.type === 'agents.deleted');
    send(owner, 'del-2', 'agents.delete', { agentId: 'agent-reviewer' });
    assert.equal((await second).payload.ok, true);
    const last = waitForFrame(owner, e => e.type === 'agents.deleted');
    send(owner, 'del-last', 'agents.delete', { agentId: 'agent-research' });
    assert.equal((await last).payload.reason, 'LAST_AGENT');
    assert.deepEqual(f.global.query<{ id: string }>('SELECT id FROM agents').map(r => r.id), ['agent-research']);
    assert.equal(f.aDb.query('SELECT id FROM sessions').length, 1);
  } finally { f.cleanup(); }
});
