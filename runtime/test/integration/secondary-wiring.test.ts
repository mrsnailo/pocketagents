import test from 'node:test';
import assert from 'node:assert';
import { ScheduleManager } from '../../src/scheduler/index.ts';
import { NotesManager } from '../../src/memory/index.ts';
import { UsageManager } from '../../src/usage/index.ts';
import { McpManager, InMemorySecretStore } from '../../src/mcp/index.ts';
import { resolveApiKey } from '../../src/router/keys.ts';
import { createTestBridge, createTempDb, waitForFrame } from '../helpers/test-utils.ts';

function hello(ws: any): void {
  ws.send(JSON.stringify({ v: 1, id: 'h1', type: 'hello', ts: Date.now(), payload: { resumeFromSeq: 0 } }));
}

function send(ws: any, id: string, type: string, payload: unknown): void {
  ws.send(JSON.stringify({ v: 1, id, type, ts: Date.now(), payload }));
}

test('schedule.update supports toggle, run_now, and delete actions', async () => {
  const { db, cleanup } = createTempDb('project');
  const scheduleManager = new ScheduleManager(db, 'proj-actions');
  scheduleManager.create({
    id: 'sched-actions',
    agentId: 'agent-1',
    cronExpr: '0 9 * * *',
    enabled: true,
    wakePolicy: 'wake_and_ask',
  });

  const ctx = await createTestBridge({ token: 'tok-actions', scheduleManager });
  try {
    const ws = await ctx.connect();
    hello(ws);
    await waitForFrame(ws, (e) => e.type === 'ready');

    // toggle -> disabled
    let updated = waitForFrame(ws, (e) => e.type === 'schedule.updated');
    send(ws, 'a1', 'schedule.update', { action: 'toggle', id: 'sched-actions' });
    assert.equal((await updated).payload.enabled, false);
    assert.equal(scheduleManager.get('sched-actions')?.enabled, false);

    // toggle -> enabled
    updated = waitForFrame(ws, (e) => e.type === 'schedule.updated');
    send(ws, 'a2', 'schedule.update', { action: 'toggle', id: 'sched-actions' });
    assert.equal((await updated).payload.enabled, true);

    // run_now starts a manual run now (R4) and leaves the timetable alone
    const before = scheduleManager.get('sched-actions')!.nextRun;
    updated = waitForFrame(ws, (e) => e.type === 'schedule.updated');
    send(ws, 'a3', 'schedule.update', { action: 'run_now', id: 'sched-actions' });
    const ran = await updated;
    assert.equal(ran.payload.nextRun, before);
    assert.equal(ran.payload.lastStatus, 'manual');

    // delete removes the schedule and broadcasts an emptied sync
    const emptySync = waitForFrame(
      ws,
      (e) => e.type === 'schedule.sync' && e.payload.schedules.length === 0,
    );
    updated = waitForFrame(ws, (e) => e.type === 'schedule.updated');
    send(ws, 'a4', 'schedule.update', { action: 'delete', id: 'sched-actions' });
    assert.equal((await updated).payload.deleted, true);
    await emptySync;
    assert.equal(scheduleManager.get('sched-actions'), undefined);
  } finally {
    ctx.stop();
    cleanup();
  }
});

test('schedule.sync includes wakePolicy/cron so the Jobs UI can render it', async () => {
  const { db, cleanup } = createTempDb('project');
  const scheduleManager = new ScheduleManager(db, 'proj-sync-fields');
  scheduleManager.create({
    id: 'sched-fields',
    agentId: 'agent-fields',
    cronExpr: '*/5 * * * *',
    enabled: true,
    wakePolicy: 'scoped_preauth',
  });

  const ctx = await createTestBridge({ token: 'tok-fields', scheduleManager });
  try {
    const ws = await ctx.connect();
    const syncPromise = waitForFrame(ws, (e) => e.type === 'schedule.sync');
    hello(ws);
    const sync = await syncPromise;
    assert.equal(sync.payload.schedules.length, 1);
    const entry = sync.payload.schedules[0];
    assert.equal(entry.id, 'sched-fields');
    assert.equal(entry.wakePolicy, 'scoped_preauth');
    assert.equal(entry.cronExpr, '*/5 * * * *');
  } finally {
    ctx.stop();
    cleanup();
  }
});

test('notes.upsert accepts content and notes.supersede accepts originalId aliases', async () => {
  const { db, cleanup } = createTempDb('project');
  const notesManager = new NotesManager(db, 'proj-alias');
  const ctx = await createTestBridge({ token: 'tok-alias', notesManager });
  try {
    const ws = await ctx.connect();
    hello(ws);
    await waitForFrame(ws, (e) => e.type === 'ready');

    const upsertPromise = waitForFrame(ws, (e) => e.type === 'notes.upserted');
    send(ws, 'n1', 'notes.upsert', { title: 'Alias', content: 'body via content', tags: ['x'] });
    const note = (await upsertPromise).payload;
    assert.equal(note.body, 'body via content');

    const supersedePromise = waitForFrame(ws, (e) => e.type === 'notes.superseded');
    send(ws, 'n2', 'notes.supersede', {
      originalId: note.id,
      title: 'Alias v2',
      content: 'body via content v2',
      tags: ['x'],
    });
    const superseded = (await supersedePromise).payload;
    assert.equal(superseded.body, 'body via content v2');
    assert.equal(notesManager.getNote(note.id)?.supersededBy, superseded.id);
  } finally {
    ctx.stop();
    cleanup();
  }
});

test('usage.summary exposes provider breakdown', async () => {
  const { db, cleanup } = createTempDb('global');
  const usageManager = new UsageManager(db);
  usageManager.recordUsage({ provider: 'gemini', model: 'm', purpose: 'chat', inputTokens: 10, outputTokens: 5, costUsd: 0.001 });
  usageManager.recordUsage({ provider: 'groq', model: 'm', purpose: 'job', inputTokens: 20, outputTokens: 10, costUsd: 0.002 });

  const ctx = await createTestBridge({ token: 'tok-usage', usageManager });
  try {
    const ws = await ctx.connect();
    hello(ws);
    await waitForFrame(ws, (e) => e.type === 'ready');
    const summaryPromise = waitForFrame(ws, (e) => e.type === 'usage.summary');
    send(ws, 'u1', 'usage.query', { days: 7 });
    const summary = (await summaryPromise).payload.summary;
    assert.equal(summary.byProvider.length, 2);
    assert.equal(summary.byProvider.find((p: any) => p.provider === 'gemini').calls, 1);
    assert.equal(summary.byProvider.find((p: any) => p.provider === 'groq').calls, 1);
  } finally {
    ctx.stop();
    cleanup();
  }
});

test('provider secrets handed to McpManager remain usable without runtime disk persistence', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new McpManager(db, new InMemorySecretStore());
    mgr.setSecret('gemini_api_key', 'sk-encrypted-test');
    assert.equal(db.query('SELECT name FROM secrets WHERE name = ?', 'gemini_api_key').length, 0);
    assert.equal(resolveApiKey('gemini', db), 'sk-encrypted-test');
  } finally {
    cleanup();
  }
});
