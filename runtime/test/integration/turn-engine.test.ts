/**
 * R2 TurnEngine: a turn outlives its socket, frames are stored before they are sent and replay
 * by sequence number (from memory, or from SQLite after a restart), and turns a stopped runtime
 * left running resume at start-up.
 */
import test from 'node:test';
import assert from 'node:assert';
import net from 'node:net';
import { WebSocket } from 'ws';
import { Bridge } from '../../src/bridge/index.ts';
import { UsageManager } from '../../src/usage/index.ts';
import { DbConfigManager } from '../../src/config/index.ts';
import { ORPHAN_RESUME_WINDOW_MS } from '../../src/chat/turn-engine.ts';
import { ScheduleManager } from '../../src/scheduler/index.ts';
import { ScheduleRunStore } from '../../src/scheduler/runs.ts';
import { FakeRouter, startFakeProvider } from '../helpers/fake-http-provider.ts';
import { createTempDb, waitForFrame } from '../helpers/test-utils.ts';
import { startReplay } from '../replay/harness.ts';

const TOKEN = 'turn-engine-token';
const AGENT = 'agent-te';
const PROJECT = 'proj-te';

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

async function connect(port: number, resumeFromSeq = 0): Promise<{ ws: WebSocket; frames: any[] }> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { 'x-token': TOKEN } });
  const frames: any[] = [];
  ws.on('message', (d) => { try { frames.push(JSON.parse(d.toString())); } catch { /* ignore */ } });
  await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  ws.send(JSON.stringify({ v: 1, id: 'h', type: 'hello', ts: Date.now(), payload: { resumeFromSeq } }));
  await waitForFrame(ws, (e) => e.type === 'ready');
  return { ws, frames };
}

async function until(check: () => boolean, ms = 8_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('turn engine: closing the socket mid-turn does not stop the turn; a reconnect replays what it missed', async () => {
  const fake = await startFakeProvider([
    { calls: [{ name: 'slow_task', args: { seconds: 1 } }] },
    { text: 'Finished after the slow task.' },
  ]);
  const env = await startReplay(new FakeRouter(fake));
  try {
    const sessionId = 'sess-te-1';
    const seqs: number[] = [];
    env.ws.on('message', (d) => { const f = JSON.parse(d.toString()); if (typeof f.seq === 'number') seqs.push(f.seq); });
    env.raw('chat.send', { agentId: 'agent-replay', sessionId, content: 'Run the slow task.' });
    await until(() => env.toolCalls.some((c) => c.tool === 'slow_task'));
    const lastSeen = Math.max(...seqs);
    env.ws.close();

    // The turn finishes with no socket attached.
    await until(() => (env.projectDb.query("SELECT status FROM turns WHERE session_id = ?", sessionId) as any[])[0]?.status === 'completed');
    const answer = env.projectDb.query("SELECT content FROM messages WHERE session_id = ? AND role = 'assistant' ORDER BY seq DESC LIMIT 1", sessionId) as any[];
    assert.equal(answer[0].content, 'Finished after the slow task.');

    // Stored before sending: every frame of the turn is in turn_events.
    const stored = env.projectDb.query('SELECT type FROM turn_events WHERE session_id = ? ORDER BY seq', sessionId) as Array<{ type: string }>;
    assert.ok(stored.some((e) => e.type === 'chat.done'));

    // The app reconnects from its last sequence number and gets the rest, done included.
    const port = (env.bridge as any).config.port as number;
    const again = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { 'x-token': 'replay-token' } });
    const frames: any[] = [];
    again.on('message', (d) => frames.push(JSON.parse(d.toString())));
    await new Promise<void>((resolve) => again.once('open', () => resolve()));
    again.send(JSON.stringify({ v: 1, id: 'h2', type: 'hello', ts: Date.now(), payload: { resumeFromSeq: lastSeen } }));
    await until(() => frames.some((f) => f.type === 'ready'));
    const replayed = frames.filter((f) => f.payload?.sessionId === sessionId);
    assert.ok(replayed.every((f) => f.seq > lastSeen));
    assert.ok(replayed.some((f) => f.type === 'chat.done' && f.payload.status === 'completed'));
    assert.ok(replayed.some((f) => f.type === 'chat.delta' && f.payload.delta === 'Finished after the slow task.'));
    again.close();
  } finally {
    env.cleanup();
    await fake.close();
  }
});

test('turn engine: a new socket that resyncs a running chat is told it is active and receives the rest live', async () => {
  const fake = await startFakeProvider([
    { calls: [{ name: 'slow_task', args: { seconds: 1 } }] },
    { text: 'Live to the new socket.' },
  ]);
  const env = await startReplay(new FakeRouter(fake));
  try {
    const sessionId = 'sess-te-2';
    env.raw('chat.send', { agentId: 'agent-replay', sessionId, content: 'Run the slow task.' });
    await until(() => env.toolCalls.some((c) => c.tool === 'slow_task'));
    env.ws.close();
    const port = (env.bridge as any).config.port as number;
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { 'x-token': 'replay-token' } });
    await new Promise<void>((resolve) => ws.once('open', () => resolve()));
    ws.send(JSON.stringify({ v: 1, id: 'h', type: 'hello', ts: Date.now(), payload: { resumeFromSeq: 0 } }));
    await waitForFrame(ws, (e) => e.type === 'ready');
    const history = waitForFrame(ws, (e) => e.type === 'chat.history');
    ws.send(JSON.stringify({ v: 1, id: 'r', type: 'chat.resync', ts: Date.now(), payload: { sessionId } }));
    assert.equal((await history).payload.active, true);
    const done = await waitForFrame(ws, (e) => e.type === 'chat.done' && e.payload.sessionId === sessionId, 8_000);
    assert.equal(done.payload.status, 'completed');
    const idle = waitForFrame(ws, (e) => e.type === 'chat.history');
    ws.send(JSON.stringify({ v: 1, id: 'r2', type: 'chat.resync', ts: Date.now(), payload: { sessionId } }));
    assert.equal((await idle).payload.active, false);
    ws.close();
  } finally {
    env.cleanup();
    await fake.close();
  }
});

async function bridgeOn(project: any, global: any, router: FakeRouter, extra: Record<string, unknown> = {}): Promise<{ bridge: Bridge; port: number }> {
  const port = await freePort();
  const bridge = new Bridge({
    port, host: '127.0.0.1', token: TOKEN, router, projectDb: project.db, globalDb: global.db,
    usageManager: new UsageManager(global.db), configManager: new DbConfigManager(global.db), projectId: PROJECT,
    ...extra,
  });
  bridge.start();
  await new Promise((r) => setTimeout(r, 30));
  return { bridge, port };
}

function seed(project: any, global: any): void {
  const now = Date.now();
  global.db.run(`INSERT OR IGNORE INTO projects (id, name, created_at) VALUES (?, 'TE', ?)`, PROJECT, now);
  global.db.run(`INSERT OR IGNORE INTO agents (id, project_id, name, description, instructions, created_at, updated_at) VALUES (?, ?, 'TE', 'd', 'Help.', ?, ?)`, AGENT, PROJECT, now, now);
}

test('turn engine: after a restart, stored frames replay by sequence number', async () => {
  const project = createTempDb('project');
  const global = createTempDb('global');
  seed(project, global);
  const fake = await startFakeProvider([{ text: 'Stored answer.' }]);
  try {
    const first = await bridgeOn(project, global, new FakeRouter(fake));
    const a = await connect(first.port);
    const sessionId = 'sess-te-3';
    const doneP = waitForFrame(a.ws, (e) => e.type === 'chat.done' && e.payload.sessionId === sessionId);
    a.ws.send(JSON.stringify({ v: 1, id: 's', type: 'chat.send', ts: Date.now(), payload: { agentId: AGENT, sessionId, content: 'Hello' } }));
    const done = await doneP;
    const firstTurnSeq = Math.min(...a.frames.filter((f) => f.payload?.sessionId === sessionId && f.type === 'chat.delta').map((f) => f.seq));
    a.ws.close();
    first.bridge.stop();

    const second = await bridgeOn(project, global, new FakeRouter(fake));
    const b = await connect(second.port, firstTurnSeq - 1);
    const replayed = b.frames.filter((f) => f.payload?.sessionId === sessionId);
    assert.ok(replayed.some((f) => f.type === 'chat.done' && f.seq === done.seq), 'chat.done comes back from storage');
    assert.ok(replayed.some((f) => f.type === 'chat.delta' && f.payload.delta === 'Stored answer.'));
    const ready = b.frames.find((f) => f.type === 'ready');
    assert.ok(ready.payload.serverSeq > done.seq, 'numbering continues after the stored frames');
    b.ws.close();
    second.bridge.stop();
  } finally {
    await fake.close();
    project.cleanup();
    global.cleanup();
  }
});

test('turn engine: a recent orphaned turn resumes at start-up; an old one is marked interrupted', async () => {
  const project = createTempDb('project');
  const global = createTempDb('global');
  seed(project, global);
  const now = Date.now();
  for (const [sid, age] of [['sess-orphan', 60_000], ['sess-old', ORPHAN_RESUME_WINDOW_MS + 60_000]] as const) {
    project.db.run(`INSERT INTO sessions (id, project_id, agent_id, title, started_at, last_message_at) VALUES (?, ?, ?, 't', ?, ?)`, sid, PROJECT, AGENT, now - age, now - age);
    project.db.run(`INSERT INTO messages (id, session_id, role, content, blocks_json, tokens, ts, seq) VALUES (?, ?, 'user', 'Write the report.', '[]', 0, ?, 1)`, `${sid}-u`, sid, now - age);
    project.db.run(`INSERT INTO turns (id, session_id, agent_id, status, request_json, started_at, updated_at) VALUES (?, ?, ?, 'running', ?, ?, ?)`, `${sid}-t`, sid, AGENT, JSON.stringify({ agentId: AGENT }), now - age, now - age);
  }
  const fake = await startFakeProvider([{ text: 'Here is the report, resumed.' }]);
  try {
    const { bridge, port } = await bridgeOn(project, global, new FakeRouter(fake));
    const c = await connect(port);
    const done = await waitForFrame(c.ws, (e) => e.type === 'chat.done' && e.payload.sessionId === 'sess-orphan', 8_000);
    assert.equal(done.payload.status, 'completed');
    const status = (id: string) => (project.db.query('SELECT status FROM turns WHERE id = ?', id) as any[])[0]?.status;
    assert.equal(status('sess-orphan-t'), 'resumed');
    assert.equal(status('sess-old-t'), 'interrupted');
    const rows = project.db.query("SELECT role, content FROM messages WHERE session_id = 'sess-orphan' ORDER BY seq") as any[];
    assert.deepEqual(rows.map((r) => r.role), ['user', 'assistant']);
    assert.equal(rows[1].content, 'Here is the report, resumed.');
    // The resumed request continues the stored transcript.
    assert.ok(JSON.stringify(fake.requests[0].messages).includes('Write the report.'));
    assert.equal(fake.requests.length, 1, 'the old orphan was not resumed');
    c.ws.close();
    bridge.stop();
  } finally {
    await fake.close();
    project.cleanup();
    global.cleanup();
  }
});

test('turn engine (R4): an orphaned scheduled run resumes as a scheduled run and finishes its record; a lost one fails', async () => {
  const project = createTempDb('project');
  const global = createTempDb('global');
  seed(project, global);
  const now = Date.now();
  const schedules = new ScheduleManager(project.db, PROJECT);
  const s = schedules.create({ id: 'sched-o', agentId: AGENT, cronExpr: '0 9 * * *', title: 'Night check', prompt: 'Check things.' });
  const runs = new ScheduleRunStore(project.db);
  const run = runs.start({ scheduleId: s.id, agentId: AGENT, trigger: 'alarm', sessionId: 'sess-sched' });
  const lost = runs.start({ scheduleId: s.id, agentId: AGENT, trigger: 'alarm', sessionId: 'sess-gone' });
  project.db.run(`INSERT INTO sessions (id, project_id, agent_id, title, started_at, last_message_at) VALUES ('sess-sched', ?, ?, 'Night check', ?, ?)`, PROJECT, AGENT, now - 60_000, now - 60_000);
  project.db.run(`INSERT INTO messages (id, session_id, role, content, blocks_json, tokens, ts, seq) VALUES ('m1', 'sess-sched', 'user', 'Check things.', '[]', 0, ?, 1)`, now - 60_000);
  project.db.run(`INSERT INTO turns (id, session_id, agent_id, status, request_json, started_at, updated_at) VALUES ('t-sched', 'sess-sched', ?, 'running', ?, ?, ?)`,
    AGENT, JSON.stringify({ agentId: AGENT, scheduleId: s.id, runId: run.id }), now - 60_000, now - 60_000);
  const fake = await startFakeProvider([{ text: 'All fine.' }]);
  try {
    const { bridge, port } = await bridgeOn(project, global, new FakeRouter(fake), { scheduleManager: schedules });
    const c = await connect(port);
    const finished = await waitForFrame(c.ws, (e) => e.type === 'turn.finished', 8_000);
    assert.equal(finished.payload.kind, 'schedule');
    assert.equal(finished.payload.runId, run.id);
    assert.equal(runs.get(run.id)!.status, 'completed');
    assert.equal(runs.get(lost.id)!.status, 'failed');
    assert.equal(runs.get(lost.id)!.errorCode, 'INTERRUPTED');
    assert.ok(fake.requests[0].messages.some((m: any) => String(m.content).includes('This is a scheduled run ("Night check")')));
    c.ws.close();
    bridge.stop();
  } finally {
    await fake.close();
    project.cleanup();
    global.cleanup();
  }
});
