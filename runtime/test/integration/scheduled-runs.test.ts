/**
 * R4 background agents: a due schedule runs a headless turn through the TurnEngine, with the
 * scheduled-run rules (no interactive tools, unattended approvals, silent finish), records run
 * history and announces the result; nothing due means no model call.
 */
import test from 'node:test';
import assert from 'node:assert';
import { FakeRouter, startFakeProvider } from '../helpers/fake-http-provider.ts';
import { startReplay, REPLAY_AGENT, type ReplayEnv } from '../replay/harness.ts';
import { ScheduleManager } from '../../src/scheduler/index.ts';
import { SILENT_REPLY } from '../../src/scheduler/runs.ts';

async function until(check: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

function schedules(env: ReplayEnv): ScheduleManager {
  return new ScheduleManager(env.projectDb, 'proj-replay');
}

function runsOf(env: ReplayEnv, scheduleId: string): any[] {
  return env.projectDb.query('SELECT * FROM schedule_runs WHERE schedule_id = ? ORDER BY started_at', scheduleId) as any[];
}

function frameTypes(env: ReplayEnv, type: string): any[] {
  return env.frames.filter((f) => f.type === type);
}

test('scheduled run: nothing due means no run and no model call', async () => {
  const fake = await startFakeProvider([{ text: 'should never be asked' }]);
  const env = await startReplay(new FakeRouter(fake), { schedules: true });
  try {
    schedules(env).create({ id: 's-later', agentId: REPLAY_AGENT, cronExpr: '0 9 * * *', prompt: 'Brief me.' });
    env.raw('schedule.dispatch_due', {});
    await until(() => frameTypes(env, 'schedule.dispatched').length > 0);
    assert.equal(frameTypes(env, 'schedule.dispatched')[0].payload.count, 0);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(fake.requests.length, 0);
    assert.equal(runsOf(env, 's-later').length, 0);
  } finally {
    env.cleanup();
    await fake.close();
  }
});

test('scheduled run: a due schedule runs headless, writes its chat, records history and announces the result', async () => {
  const fake = await startFakeProvider([
    { calls: [{ name: 'web_search', args: { query: 'kotlin news' } }] },
    { text: '**Today**: Kotlin 2.1 is out. [Release notes](https://kotlinlang.org).' },
  ]);
  const env = await startReplay(new FakeRouter(fake), { schedules: true, extraTools: true });
  try {
    const s = schedules(env).create({ id: 's-brief', agentId: REPLAY_AGENT, cronExpr: '0 9 * * *', nextRun: Date.now() - 1000, title: 'Morning news', prompt: 'Find Kotlin news.' });
    env.raw('schedule.dispatch_due', {});
    await until(() => frameTypes(env, 'turn.finished').length > 0);

    const run = runsOf(env, s.id)[0];
    assert.equal(run.status, 'completed');
    assert.equal(run.trigger, 'alarm');
    assert.equal(run.notified, 1);
    assert.equal(run.summary, 'Today: Kotlin 2.1 is out. Release notes.');

    // The run wrote to its own chat, named after the schedule, and the schedule remembers it.
    const saved = schedules(env).get(s.id)!;
    assert.equal(saved.sessionId, run.session_id);
    assert.equal(saved.lastStatus, 'completed');
    assert.ok(saved.nextRun > Date.now(), 'the schedule moved to its next time');
    const session = (env.projectDb.query('SELECT title, agent_id FROM sessions WHERE id = ?', run.session_id) as any[])[0];
    assert.equal(session.title, 'Morning news');
    const rows = env.projectDb.query("SELECT role, content FROM messages WHERE session_id = ? ORDER BY seq", run.session_id) as any[];
    assert.equal(rows[0].role, 'user');
    assert.equal(rows[0].content, 'Find Kotlin news.');
    assert.equal(rows.at(-1).role, 'assistant');

    // Scheduled-run rules reached the model: the note, and no browser tool.
    const first = fake.requests[0];
    assert.ok(first.messages.some((m: any) => m.role === 'system' && String(m.content).includes('This is a scheduled run ("Morning news")')));
    const offered = first.tools;
    assert.ok(offered.includes('web_search'));
    assert.ok(!offered.some((n: string) => n.startsWith('browser_')), `no browser tools: ${offered.join(',')}`);

    const finished = frameTypes(env, 'turn.finished')[0].payload;
    assert.equal(finished.kind, 'schedule');
    assert.equal(finished.notify, true);
    assert.equal(finished.sessionId, run.session_id);
    assert.equal(finished.scheduleId, s.id);
    assert.equal(finished.runId, run.id);
    assert.equal(finished.agentName, 'Replay Agent');
    assert.match(finished.preview, /Kotlin 2\.1/);

    // The supervisor sees the turn start and end.
    const activity = frameTypes(env, 'turns.activity').map((f) => f.payload.active);
    assert.ok(activity.includes(1) && activity.at(-1) === 0, `activity ${activity.join(',')}`);
    const kinds = frameTypes(env, 'turns.activity').flatMap((f) => f.payload.turns.map((t: any) => t.kind));
    assert.ok(kinds.includes('schedule'));
    const named = frameTypes(env, 'turns.activity').flatMap((f) => f.payload.turns).find((t: any) => t.kind === 'schedule');
    assert.equal(named.agentName, 'Replay Agent');

    // Run history over the bridge.
    env.raw('schedule.runs', { scheduleId: s.id });
    await until(() => frameTypes(env, 'schedule.runs').length > 0);
    const listed = frameTypes(env, 'schedule.runs')[0].payload.runs;
    assert.equal(listed.length, 1);
    assert.equal(listed[0].status, 'completed');
  } finally {
    env.cleanup();
    await fake.close();
  }
});

test('scheduled run: a reply of NOTHING_TO_REPORT finishes silently', async () => {
  const fake = await startFakeProvider([{ text: SILENT_REPLY }]);
  const env = await startReplay(new FakeRouter(fake), { schedules: true });
  try {
    const s = schedules(env).create({ id: 's-quiet', agentId: REPLAY_AGENT, runAt: Date.now() - 1000, nextRun: Date.now() - 1000, prompt: 'Tell me only if something changed.' });
    env.raw('schedule.dispatch_due', {});
    await until(() => frameTypes(env, 'turn.finished').length > 0);
    const run = runsOf(env, s.id)[0];
    assert.equal(run.status, 'silent');
    assert.equal(run.notified, 0);
    assert.equal(frameTypes(env, 'turn.finished')[0].payload.notify, false);
    // A one-time schedule is done after its run.
    assert.equal(schedules(env).get(s.id)!.enabled, false);
  } finally {
    env.cleanup();
    await fake.close();
  }
});

test('scheduled run: notify off records the result without asking for a notification', async () => {
  const fake = await startFakeProvider([{ text: 'Disk is 40% full.' }]);
  const env = await startReplay(new FakeRouter(fake), { schedules: true });
  try {
    const s = schedules(env).create({ id: 's-log', agentId: REPLAY_AGENT, cronExpr: '*/5 * * * *', nextRun: Date.now() - 1000, prompt: 'Check the disk.', notify: false });
    env.raw('schedule.dispatch_due', {});
    await until(() => frameTypes(env, 'turn.finished').length > 0);
    const run = runsOf(env, s.id)[0];
    assert.equal(run.status, 'completed');
    assert.equal(run.notified, 0);
    assert.equal(run.summary, 'Disk is 40% full.');
    assert.equal(frameTypes(env, 'turn.finished')[0].payload.notify, false);
  } finally {
    env.cleanup();
    await fake.close();
  }
});

test('scheduled run: a change needing approval becomes a pending approval and is denied when nobody answers', async () => {
  const fake = await startFakeProvider([
    { calls: [{ name: 'save_note', args: { text: 'remember milk' } }] },
    { text: 'I wanted to save a note, but it was not approved.' },
  ]);
  const env = await startReplay(new FakeRouter(fake), { schedules: true, extraTools: true });
  try {
    const s = schedules(env).create({ id: 's-ask', agentId: REPLAY_AGENT, cronExpr: '0 9 * * *', nextRun: Date.now() - 1000, prompt: 'Save a note.', approvalWindowMs: 1_200 });
    const before = Date.now();
    env.raw('schedule.dispatch_due', {});
    await until(() => frameTypes(env, 'approval.request').length > 0);
    const ask = frameTypes(env, 'approval.request')[0].payload;
    assert.ok(ask.expiresAt - before <= 1_200 + 500, 'the ask expires after the schedule window');
    assert.equal(ask.sessionId, runsOf(env, s.id)[0].session_id);
    await until(() => frameTypes(env, 'turn.finished').length > 0);
    assert.ok(!env.toolCalls.some((c) => c.tool === 'save_note'), 'the change never ran');
    const run = runsOf(env, s.id)[0];
    assert.equal(run.approvals_asked, 1);
    assert.equal(run.approvals_denied, 1);
    const result = (env.projectDb.query("SELECT content FROM messages WHERE session_id = ? AND role = 'tool'", run.session_id) as any[])[0];
    assert.match(result.content, /APPROVAL_EXPIRED/);
    // The ask's notification and card are cleared when it expires.
    assert.ok(frameTypes(env, 'approval.expired').some((f) => f.payload.approvalId === ask.approvalId));
  } finally {
    env.cleanup();
    await fake.close();
  }
});

test('scheduled run: the owner approving from the notification lets the change run', async () => {
  const fake = await startFakeProvider([
    { calls: [{ name: 'save_note', args: { text: 'remember milk' } }] },
    { text: 'Saved the note.' },
  ]);
  const env = await startReplay(new FakeRouter(fake), { schedules: true, extraTools: true });
  try {
    const s = schedules(env).create({ id: 's-ok', agentId: REPLAY_AGENT, cronExpr: '0 9 * * *', nextRun: Date.now() - 1000, prompt: 'Save a note.' });
    env.raw('schedule.dispatch_due', {});
    await until(() => frameTypes(env, 'approval.request').length > 0);
    const ask = frameTypes(env, 'approval.request')[0].payload;
    env.raw('approval.decide', { approvalId: ask.approvalId, decision: 'approve' });
    await until(() => frameTypes(env, 'turn.finished').length > 0);
    assert.ok(env.toolCalls.some((c) => c.tool === 'save_note'));
    const run = runsOf(env, s.id)[0];
    assert.equal(run.approvals_asked, 1);
    assert.equal(run.approvals_denied, 0);
    assert.equal(run.status, 'completed');
  } finally {
    env.cleanup();
    await fake.close();
  }
});

test('scheduled run: "always deny" refuses a change without asking', async () => {
  const fake = await startFakeProvider([
    { calls: [{ name: 'save_note', args: { text: 'x' } }] },
    { text: 'Could not save the note.' },
  ]);
  const env = await startReplay(new FakeRouter(fake), { schedules: true, extraTools: true });
  try {
    const s = schedules(env).create({ id: 's-deny', agentId: REPLAY_AGENT, cronExpr: '0 9 * * *', nextRun: Date.now() - 1000, prompt: 'Save a note.', wakePolicy: 'auto_reject' });
    env.raw('schedule.dispatch_due', {});
    await until(() => frameTypes(env, 'turn.finished').length > 0);
    assert.equal(frameTypes(env, 'approval.request').length, 0);
    assert.ok(!env.toolCalls.some((c) => c.tool === 'save_note'));
    const run = runsOf(env, s.id)[0];
    assert.equal(run.approvals_denied, 1);
    const result = (env.projectDb.query("SELECT content FROM messages WHERE session_id = ? AND role = 'tool'", run.session_id) as any[])[0];
    assert.match(result.content, /UNATTENDED_DENIED/);
    assert.ok(String(fake.requests[0].messages.find((m: any) => String(m.content).includes('scheduled run'))?.content).includes('denied in this run'));
  } finally {
    env.cleanup();
    await fake.close();
  }
});

test('scheduled run: a schedule without a task is skipped without a model call', async () => {
  const fake = await startFakeProvider([{ text: 'should never be asked' }]);
  const env = await startReplay(new FakeRouter(fake), { schedules: true });
  try {
    const s = schedules(env).create({ id: 's-old', agentId: REPLAY_AGENT, cronExpr: '0 9 * * *', nextRun: Date.now() - 1000 });
    env.raw('schedule.dispatch_due', {});
    await until(() => runsOf(env, s.id)[0]?.status === 'skipped');
    assert.equal(runsOf(env, s.id)[0].error_code, 'NO_PROMPT');
    assert.equal(fake.requests.length, 0);
    assert.equal(frameTypes(env, 'turn.finished').length, 0);
  } finally {
    env.cleanup();
    await fake.close();
  }
});

test('scheduled run: Run now starts a manual run and keeps the timetable; the next run reuses the chat', async () => {
  const fake = await startFakeProvider([{ text: 'First.' }, { text: 'Second.' }]);
  const env = await startReplay(new FakeRouter(fake), { schedules: true });
  try {
    const s = schedules(env).create({ id: 's-now', agentId: REPLAY_AGENT, cronExpr: '0 9 * * *', prompt: 'Say something.' });
    const nextRun = schedules(env).get(s.id)!.nextRun;
    env.raw('schedule.update', { action: 'run_now', id: s.id });
    await until(() => frameTypes(env, 'turn.finished').length === 1);
    env.raw('schedule.update', { action: 'run_now', id: s.id });
    await until(() => frameTypes(env, 'turn.finished').length === 2);
    const runs = runsOf(env, s.id);
    assert.deepEqual(runs.map((r) => r.trigger), ['manual', 'manual']);
    assert.equal(runs[0].session_id, runs[1].session_id);
    assert.equal(schedules(env).get(s.id)!.nextRun, nextRun);
    const answers = env.projectDb.query("SELECT content FROM messages WHERE session_id = ? AND role = 'assistant' ORDER BY seq", runs[0].session_id) as any[];
    assert.deepEqual(answers.map((a) => a.content), ['First.', 'Second.']);
  } finally {
    env.cleanup();
    await fake.close();
  }
});

test('owner chat: a finished turn is announced for the "Agent replied" notification', async () => {
  const fake = await startFakeProvider([{ text: 'Here is your answer.' }]);
  const env = await startReplay(new FakeRouter(fake));
  try {
    const out = await env.send('Hello');
    await until(() => frameTypes(env, 'turn.finished').length > 0);
    const finished = frameTypes(env, 'turn.finished')[0].payload;
    assert.equal(finished.kind, 'chat');
    assert.equal(finished.sessionId, out.sessionId);
    assert.equal(finished.notify, true);
    assert.equal(finished.status, 'completed');
    assert.equal(finished.preview, 'Here is your answer.');
  } finally {
    env.cleanup();
    await fake.close();
  }
});

test('scheduled run: schedules of every project run and sync, whichever project is open', async () => {
  const { mkdtempSync, realpathSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { WebSocket } = await import('ws');
  const { ProjectManager } = await import('../../src/projects/manager.ts');
  const { Bridge } = await import('../../src/bridge/index.ts');
  const { createTempDb, waitForFrame } = await import('../helpers/test-utils.ts');
  const net = await import('node:net');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pa-r4-')));
  process.env.DATA_DIR = root;
  const globalDb = createTempDb('global');
  const legacy = createTempDb('project');
  const projects = new ProjectManager(globalDb.db, { workspacesRoot: root });
  const a = projects.createProject({ name: 'Alpha', type: 'notes_only' });
  const b = projects.createProject({ name: 'Beta', type: 'notes_only' });
  const now = Date.now();
  globalDb.db.run(`INSERT INTO agents (id, project_id, name, description, instructions, created_at, updated_at) VALUES ('agent-b', ?, 'Beta Agent', 'd', 'Help.', ?, ?)`, b.id, now, now);
  new ScheduleManager(projects.openProjectDb(b.id), b.id).create({ id: 's-beta', agentId: 'agent-b', cronExpr: '0 9 * * *', nextRun: now - 1000, title: 'Beta news', prompt: 'Anything new?' });
  const fake = await startFakeProvider([{ text: 'Beta is fine.' }]);
  const port = await new Promise<number>((resolve) => { const srv = net.createServer(); srv.listen(0, '127.0.0.1', () => { const p = (srv.address() as any).port; srv.close(() => resolve(p)); }); });
  // Started like the app: the legacy start-up store and project Alpha open.
  const bridge = new Bridge({
    port, host: '127.0.0.1', token: 'tok-multi', router: new FakeRouter(fake), globalDb: globalDb.db, projectDb: legacy.db,
    projectManager: projects, projectId: a.id, scheduleManager: new ScheduleManager(legacy.db, a.id),
  });
  bridge.start();
  try {
    await new Promise((r) => setTimeout(r, 30));
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { 'x-token': 'tok-multi' } });
    const frames: any[] = [];
    ws.on('message', (d) => frames.push(JSON.parse(d.toString())));
    await new Promise<void>((resolve) => ws.once('open', () => resolve()));
    const sync = waitForFrame(ws, (e) => e.type === 'schedule.sync');
    ws.send(JSON.stringify({ v: 1, id: 'h', type: 'hello', ts: Date.now(), payload: { resumeFromSeq: 0 } }));
    const synced = await sync;
    assert.deepEqual(synced.payload.schedules.map((s: any) => [s.id, s.projectId]), [['s-beta', b.id]]);
    ws.send(JSON.stringify({ v: 1, id: 'd', type: 'schedule.dispatch_due', ts: Date.now(), payload: {} }));
    const finished = await waitForFrame(ws, (e) => e.type === 'turn.finished', 10_000);
    assert.equal(finished.payload.projectId, b.id);
    const bdb = projects.openProjectDb(b.id);
    const run = (bdb.query('SELECT * FROM schedule_runs') as any[])[0];
    assert.equal(run.status, 'completed');
    assert.equal((bdb.query("SELECT content FROM messages WHERE session_id = ? AND role = 'assistant'", run.session_id) as any[])[0].content, 'Beta is fine.');
    assert.equal((legacy.db.query('SELECT COUNT(*) AS n FROM schedule_runs') as any[])[0].n, 0);
    ws.close();
  } finally {
    bridge.stop();
    await fake.close();
    projects.close();
    globalDb.cleanup();
    legacy.cleanup();
    rmSync(root, { recursive: true, force: true });
  }
});
