import test from 'node:test';
import assert from 'node:assert';
import { WebSocket } from 'ws';
import { ApprovalManager } from '../../src/approval/index.ts';
import { ScheduleManager } from '../../src/scheduler/index.ts';
import { NotesManager } from '../../src/memory/index.ts';
import { MockEmbeddingProvider } from '../../src/memory/embeddings.ts';
import { createTestBridge, createTempDb, waitForFrame } from '../helpers/test-utils.ts';
import { SkillManager } from '../../src/skills/index.ts';
import { SteeringManager } from '../../src/steering/index.ts';

test('integration: bridge connection, auth handshake, sequence tracking', async () => {
  const ctx = await createTestBridge({ token: 'int-tok' });
  try {
    // unauthorized client is rejected
    const bad = new WebSocket(`ws://127.0.0.1:${ctx.port}`, { headers: { 'x-token': 'wrong' } });
    await new Promise<void>((resolve) => bad.on('close', () => resolve()));

    const ws = await ctx.connect();

    // hello handshake -> ready with serverSeq
    ws.send(JSON.stringify({ v: 1, id: 'h1', type: 'hello', ts: Date.now(), payload: { resumeFromSeq: 0 } }));
    const ready = await waitForFrame(ws, (e) => e.type === 'ready');
    assert.equal(ready.payload.ok, true);
    assert.ok(typeof ready.payload.serverSeq === 'number' && ready.payload.serverSeq >= 1);

    // sequence tracking: serverSeq increments on subsequent envelopes
    const seq1 = ready.payload.serverSeq;
    ws.send(JSON.stringify({ v: 1, id: 'p1', type: 'ping', ts: Date.now(), payload: {} }));
    const pong = await waitForFrame(ws, (e) => e.type === 'pong');
    assert.ok((pong.seq ?? 0) > seq1);

    // replay on resume
    ws.send(JSON.stringify({ v: 1, id: 'h2', type: 'hello', ts: Date.now(), payload: { resumeFromSeq: pong.seq } }));
    const ready2 = await waitForFrame(ws, (e) => e.type === 'ready');
    assert.equal(ready2.type, 'ready');
  } finally {
    ctx.stop();
  }
});

test('Bridge auth + seq + replay + error + approval dispatch', async () => {
  const approvalManager = new ApprovalManager();
  approvalManager.request({ approvalId: 'br-app-1', summary: 'test' });
  const ctx = await createTestBridge({ token: 'tok', approvalManager });

  try {
    // unauthorized client is rejected
    const bad = new WebSocket(`ws://127.0.0.1:${ctx.port}`, { headers: { 'x-token': 'wrong' } });
    await new Promise<void>((resolve) => bad.on('close', () => resolve()));

    // authorized
    const ws = await ctx.connect();
    ws.send(JSON.stringify({ v: 1, id: '1', type: 'hello', ts: Date.now(), payload: { resumeFromSeq: 0 } }));
    const ready = await waitForFrame(ws, (e) => e.type === 'ready');
    assert.equal(ready.type, 'ready');

    // ping
    ws.send(JSON.stringify({ v: 1, id: '2', type: 'ping', ts: Date.now(), payload: {} }));
    const pong = await waitForFrame(ws, (e) => e.type === 'pong');
    assert.equal(pong.type, 'pong');

    // approval.decide dispatch over bridge
    ws.send(
      JSON.stringify({
        v: 1,
        id: 'app-msg-1',
        type: 'approval.decide',
        ts: Date.now(),
        payload: { approvalId: 'br-app-1', decision: 'approve' },
      }),
    );
    const decideResp = await waitForFrame(ws, (e) => e.type === 'approval.decided');
    assert.equal(decideResp.payload.status, 'approved');

    // unknown type error
    ws.send(JSON.stringify({ v: 1, id: '3', type: 'foo', ts: Date.now(), payload: {} }));
    const err = await waitForFrame(ws, (e) => e.type === 'error');
    assert.equal(err.type, 'error');

    // invalid frame envelope (missing required fields) -> error 1004
    ws.send(JSON.stringify({ bad: 'envelope' }));
    const invalidErr = await waitForFrame(ws, (e) => e.type === 'error' && e.payload.code === 1004);
    assert.equal(invalidErr.payload.code, 1004);
  } finally {
    ctx.stop();
  }
});

test('Bridge schedule.sync handshake and schedule.update round-trip', async () => {
  const { db, cleanup } = createTempDb('project');
  const scheduleManager = new ScheduleManager(db, 'proj-sched');
  scheduleManager.create({
    id: 'sched-init-1',
    agentId: 'agent-cron',
    cronExpr: '0 9 * * *',
    enabled: true,
  });

  const ctx = await createTestBridge({ token: 'tok-sched', scheduleManager });

  try {
    const ws = await ctx.connect();

    // hello handshake -> ready AND schedule.sync received
    const readyPromise = waitForFrame(ws, (e) => e.type === 'ready');
    const syncPromise = waitForFrame(ws, (e) => e.type === 'schedule.sync');
    ws.send(JSON.stringify({ v: 1, id: 'h1', type: 'hello', ts: Date.now(), payload: { resumeFromSeq: 0 } }));

    const [ready, sync] = await Promise.all([readyPromise, syncPromise]);
    assert.equal(ready.payload.ok, true);
    assert.equal(sync.payload.schedules.length, 1);
    assert.equal(sync.payload.schedules[0].id, 'sched-init-1');
    assert.ok(sync.payload.nextWake > 0);

    // Send schedule.update to add a one-time schedule
    const runAtFuture = Date.now() + 600000;
    const updatedPromise = waitForFrame(ws, (e) => e.type === 'schedule.updated');
    const broadcastSyncPromise = waitForFrame(
      ws,
      (e) => e.type === 'schedule.sync' && e.payload.schedules.length === 2,
    );

    ws.send(
      JSON.stringify({
        v: 1,
        id: 'upd-1',
        type: 'schedule.update',
        ts: Date.now(),
        payload: {
          schedule: {
            id: 'sched-onetime-2',
            projectId: 'proj-sched',
            agentId: 'agent-once',
            runAt: runAtFuture,
            enabled: true,
          },
        },
      }),
    );

    const [updatedResp, broadcastSync] = await Promise.all([updatedPromise, broadcastSyncPromise]);
    assert.equal(updatedResp.payload.id, 'sched-onetime-2');
    assert.equal(broadcastSync.payload.schedules.length, 2);

    // Verify durable SQLite persistence
    const saved = scheduleManager.get('sched-onetime-2');
    assert.ok(saved);
    assert.equal(saved.agentId, 'agent-once');
    assert.equal(saved.runAt, runAtFuture);
  } finally {
    ctx.stop();
    cleanup();
  }
});

test('Bridge notes.upsert, notes.search, and notes.supersede round-trip', async () => {
  const { db, cleanup } = createTempDb('project');
  const embeddingProvider = new MockEmbeddingProvider(16);
  const notesManager = new NotesManager(db, 'proj-notes', embeddingProvider);

  const ctx = await createTestBridge({ token: 'tok-notes', notesManager });

  try {
    const ws = await ctx.connect();

    // Handshake
    ws.send(JSON.stringify({ v: 1, id: 'h1', type: 'hello', ts: Date.now(), payload: { resumeFromSeq: 0 } }));
    const ready = await waitForFrame(ws, (e) => e.type === 'ready');
    assert.equal(ready.payload.ok, true);

    // 1. notes.upsert
    const upsertPromise = waitForFrame(ws, (e) => e.type === 'notes.upserted');
    ws.send(
      JSON.stringify({
        v: 1,
        id: 'n-up-1',
        type: 'notes.upsert',
        ts: Date.now(),
        payload: {
          title: 'Architecture Blueprint',
          body: 'On-phone Node 24 supervisor model with SQLite WAL',
          tags: ['arch', 'p2'],
          source: 'agent',
        },
      }),
    );
    const upserted = await upsertPromise;
    assert.equal(upserted.payload.title, 'Architecture Blueprint');
    assert.ok(upserted.payload.id);
    const noteId = upserted.payload.id;

    // 2. notes.search via FTS5
    const searchPromise = waitForFrame(ws, (e) => e.type === 'notes.results');
    ws.send(
      JSON.stringify({
        v: 1,
        id: 'n-search-1',
        type: 'notes.search',
        ts: Date.now(),
        payload: { query: 'Architecture' },
      }),
    );
    const searchResult = await searchPromise;
    assert.equal(searchResult.payload.results.length, 1);
    assert.equal(searchResult.payload.results[0].id, noteId);

    // 3. notes.supersede
    const supersedePromise = waitForFrame(ws, (e) => e.type === 'notes.superseded');
    ws.send(
      JSON.stringify({
        v: 1,
        id: 'n-super-1',
        type: 'notes.supersede',
        ts: Date.now(),
        payload: {
          oldId: noteId,
          title: 'Architecture Blueprint v2',
          body: 'Updated with FTS5 search and note supersede',
        },
      }),
    );
    const superseded = await supersedePromise;
    assert.equal(superseded.payload.originalId, noteId);
    assert.equal(superseded.payload.title, 'Architecture Blueprint v2');
    assert.notEqual(superseded.payload.id, noteId);

    // Verify old note is superseded and excluded from search
    const oldNote = notesManager.getNote(noteId);
    assert.equal(oldNote?.supersededBy, superseded.payload.id);

    const searchAfterPromise = waitForFrame(ws, (e) => e.type === 'notes.results');
    ws.send(
      JSON.stringify({
        v: 1,
        id: 'n-search-2',
        type: 'notes.search',
        ts: Date.now(),
        payload: { query: 'Blueprint' },
      }),
    );
    const searchAfter = await searchAfterPromise;
    assert.equal(searchAfter.payload.results.length, 1);
    assert.equal(searchAfter.payload.results[0].title, 'Architecture Blueprint v2');

    // Ensure embedding is indexed for semantic retrieval
    await notesManager.indexNote(superseded.payload.id, 'Architecture Blueprint v2');

    // 4. notes.search mode: 'semantic'
    const semanticPromise = waitForFrame(ws, (e) => e.type === 'notes.results');
    ws.send(
      JSON.stringify({
        v: 1,
        id: 'n-search-3',
        type: 'notes.search',
        ts: Date.now(),
        payload: { query: 'Architecture', mode: 'semantic' },
      }),
    );
    const semanticResult = await semanticPromise;
    assert.equal(semanticResult.payload.mode, 'semantic');
    assert.ok(semanticResult.payload.results.length >= 1);
    assert.equal(semanticResult.payload.results[0].title, 'Architecture Blueprint v2');

    // 5. notes.search mode: 'hybrid'
    const hybridPromise = waitForFrame(ws, (e) => e.type === 'notes.results');
    ws.send(
      JSON.stringify({
        v: 1,
        id: 'n-search-4',
        type: 'notes.search',
        ts: Date.now(),
        payload: { query: 'Blueprint', mode: 'hybrid' },
      }),
    );
    const hybridResult = await hybridPromise;
    assert.equal(hybridResult.payload.mode, 'hybrid');
    assert.ok(hybridResult.payload.results.length >= 1);
    assert.equal(hybridResult.payload.results[0].title, 'Architecture Blueprint v2');
  } finally {
    ctx.stop();
    cleanup();
  }
});

test('Bridge broadcast sustains ~30 updates/s to multiple clients without drops', async () => {
  const { db, cleanup } = createTempDb('project');
  const scheduleManager = new ScheduleManager(db, 'proj-bcast');
  const ctx = await createTestBridge({ token: 'tok-bcast', scheduleManager });

  try {
    const clientA = await ctx.connect();
    const clientB = await ctx.connect();

    // Perform hello handshake on both clients (server sends ready + initial schedule.sync)
    await clientA.send(
      JSON.stringify({ v: 1, id: 'hA', type: 'hello', ts: Date.now(), payload: { resumeFromSeq: 0 } }),
    );
    await clientB.send(
      JSON.stringify({ v: 1, id: 'hB', type: 'hello', ts: Date.now(), payload: { resumeFromSeq: 0 } }),
    );
    await waitForFrame(clientA, (e) => e.type === 'ready');
    await waitForFrame(clientB, (e) => e.type === 'ready');

    const receivedA: string[] = [];
    const receivedB: string[] = [];

    clientA.on('message', (data) => {
      try {
        const env = JSON.parse(data.toString());
        if (env.type === 'schedule.sync') receivedA.push(String(env.payload.schedules.length));
      } catch {
        /* ignore */
      }
    });
    clientB.on('message', (data) => {
      try {
        const env = JSON.parse(data.toString());
        if (env.type === 'schedule.sync') receivedB.push(String(env.payload.schedules.length));
      } catch {
        /* ignore */
      }
    });

    // Fire ~30 schedule updates in rapid succession (~30 updates/s simulation)
    const updateCount = 30;
    const runAtBase = Date.now() + 600000;
    for (let i = 0; i < updateCount; i++) {
      const schedule = {
        id: `sched-bcast-${i}`,
        projectId: 'proj-bcast',
        agentId: 'agent-stream',
        runAt: runAtBase + i * 1000,
        enabled: true,
      };
      clientA.send(
        JSON.stringify({
          v: 1,
          id: `bcast-msg-${i}`,
          type: 'schedule.update',
          ts: Date.now(),
          payload: { schedule },
        }),
      );
    }

    // Wait for both clients to observe all updates
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (receivedA.length >= updateCount && receivedB.length >= updateCount) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    assert.equal(receivedA.length, updateCount, `clientA missed updates: got ${receivedA.length}/${updateCount}`);
    assert.equal(receivedB.length, updateCount, `clientB missed updates: got ${receivedB.length}/${updateCount}`);
    assert.equal(receivedA[receivedA.length - 1], String(updateCount));
    assert.equal(receivedB[receivedB.length - 1], String(updateCount));

    // Verify durable persistence matches the broadcast count
    const all = scheduleManager.list();
    assert.equal(all.length, updateCount);
  } finally {
    ctx.stop();
    cleanup();
  }
});

test('Bridge: browser.action read-only returns pending and browser.result round-trips', async () => {
  const ctx = await createTestBridge({ token: 'tok-br' });
  try {
    const ws = await ctx.connect();
    await new Promise<void>((resolve) => {
      ws.send(JSON.stringify({ v: 1, id: 'h1', type: 'hello', ts: Date.now(), payload: { resumeFromSeq: 0 } }));
      ws.once('message', () => resolve());
    });

    const resultPromise = waitForFrame(ws, (e) => e.type === 'browser.result');
    ws.send(
      JSON.stringify({
        v: 1,
        id: 'b1',
        type: 'browser.action',
        ts: Date.now(),
        payload: { actionId: 'b1', action: 'extract', selector: 'h1', needsApproval: false, visible: true },
      }),
    );
    const result = await resultPromise;
    assert.equal(result.payload.actionId, 'b1');
    assert.equal(result.payload.status, 'waiting_browser');
  } finally {
    ctx.stop();
  }
});

test('Bridge: browser.action side-effecting requires approval', async () => {
  const am = new ApprovalManager();
  const ctx = await createTestBridge({ token: 'tok-br2', approvalManager: am });
  try {
    const ws = await ctx.connect();
    await new Promise<void>((resolve) => {
      ws.send(JSON.stringify({ v: 1, id: 'h1', type: 'hello', ts: Date.now(), payload: { resumeFromSeq: 0 } }));
      ws.once('message', () => resolve());
    });

    const resultPromise = waitForFrame(ws, (e) => e.type === 'browser.result');
    ws.send(
      JSON.stringify({
        v: 1,
        id: 'b2',
        type: 'browser.action',
        ts: Date.now(),
        payload: { action: 'click', selector: '.btn', needsApproval: false, visible: true },
      }),
    );
    const result = await resultPromise;
    assert.equal(result.payload.ok, false);
    assert.equal(result.payload.status, 'waiting_browser');
  } finally {
    ctx.stop();
  }
});

async function helloClient(ctx: { connect: () => Promise<any> }) {
  const ws = await ctx.connect();
  await new Promise<void>((resolve) => {
    ws.send(JSON.stringify({ v: 1, id: 'h1', type: 'hello', ts: Date.now(), payload: { resumeFromSeq: 0 } }));
    ws.once('message', () => resolve());
  });
  return ws;
}

function frame(id: string, type: string, payload: unknown) {
  return JSON.stringify({ v: 1, id, type, ts: Date.now(), payload });
}

test('Bridge: approved browser action is dispatched once with its approvalId', async () => {
  const am = new ApprovalManager();
  const ctx = await createTestBridge({ token: 'tok-br3', approvalManager: am });
  try {
    const ws = await helloClient(ctx);
    const ack = waitForFrame(ws, (e) => e.type === 'browser.result' && e.payload.actionId === 'nav-1');
    const ask = waitForFrame(ws, (e) => e.type === 'approval.request' && e.payload.kind === 'browser_action');
    ws.send(frame('b3', 'browser.action', { actionId: 'nav-1', action: 'navigate', url: 'https://example.com' }));
    assert.equal((await ack).payload.error, 'APPROVAL_REQUIRED');
    assert.equal((await ask).payload.payload.actionId, 'nav-1', 'owner must be asked');

    const approval = [...(am as any).approvals.values()].find((a: any) => a.kind === 'browser_action');
    assert.ok(approval, 'browser approval should be recorded');

    const dispatched: any[] = [];
    ws.on('message', (raw: any) => {
      const env = JSON.parse(raw.toString());
      if (env.type === 'browser.action') dispatched.push(env.payload);
    });
    ws.send(frame('d1', 'approval.decide', { approvalId: approval.approvalId, decision: 'approve', eventId: 'ev-1' }));
    // Replay of the same decision (notification + UI) must not re-dispatch.
    ws.send(frame('d2', 'approval.decide', { approvalId: approval.approvalId, decision: 'approve', eventId: 'ev-2' }));
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].actionId, 'nav-1');
    assert.equal(dispatched[0].approvalId, approval.approvalId);

    const final = waitForFrame(ws, (e) => e.type === 'browser.result' && e.payload.status === 'ok');
    ws.send(frame('r1', 'browser.result', { actionId: 'nav-1', ok: true, status: 'ok', resultText: 'Example Domain' }));
    assert.equal((await final).payload.resultText, 'Example Domain');
  } finally {
    ctx.stop();
  }
});

test('Bridge: rejected browser action resolves as REJECTED without dispatch', async () => {
  const am = new ApprovalManager();
  const ctx = await createTestBridge({ token: 'tok-br4', approvalManager: am });
  try {
    const ws = await helloClient(ctx);
    const ack = waitForFrame(ws, (e) => e.type === 'browser.result' && e.payload.actionId === 'nav-2');
    ws.send(frame('b4', 'browser.action', { actionId: 'nav-2', action: 'navigate', url: 'https://example.com' }));
    await ack;
    const approval = [...(am as any).approvals.values()].find((a: any) => a.kind === 'browser_action');
    let dispatched = false;
    ws.on('message', (raw: any) => {
      if (JSON.parse(raw.toString()).type === 'browser.action') dispatched = true;
    });
    const rejected = waitForFrame(ws, (e) => e.type === 'browser.result' && e.payload.error === 'REJECTED');
    ws.send(frame('d3', 'approval.decide', { approvalId: approval.approvalId, decision: 'reject' }));
    assert.equal((await rejected).payload.actionId, 'nav-2');
    assert.equal(dispatched, false);
  } finally {
    ctx.stop();
  }
});

test('Bridge: screenshot is read-only and dispatches without approval', async () => {
  const am = new ApprovalManager();
  const ctx = await createTestBridge({ token: 'tok-br5', approvalManager: am });
  try {
    const ws = await helloClient(ctx);
    const dispatched = waitForFrame(ws, (e) => e.type === 'browser.action' && e.payload.actionId === 'shot-1');
    ws.send(frame('b5', 'browser.action', { actionId: 'shot-1', action: 'screenshot' }));
    assert.equal((await dispatched).payload.action, 'screenshot');
    assert.equal((am as any).approvals.size, 0);
  } finally {
    ctx.stop();
  }
});

test('Bridge: chat.steer queued on active run, rejected on inactive run', async () => {
  const steeringManager = new SteeringManager();
  steeringManager.setActive('run-active');
  const ctx = await createTestBridge({ token: 'tok-steer', steeringManager });
  try {
    const ws = await ctx.connect();
    await new Promise<void>((resolve) => {
      ws.send(JSON.stringify({ v: 1, id: 'h1', type: 'hello', ts: Date.now(), payload: { resumeFromSeq: 0 } }));
      ws.once('message', () => resolve());
    });

    const steeredPromise = waitForFrame(ws, (e) => e.type === 'chat.steered');
    ws.send(
      JSON.stringify({ v: 1, id: 'st1', type: 'chat.steer', ts: Date.now(), payload: { runId: 'run-active', instruction: 'focus on quality' } }),
    );
    const steered = await steeredPromise;
    assert.equal(steered.payload.queued, true);
    assert.equal(steered.payload.runId, 'run-active');

    // inactive run is rejected
    const rejectedPromise = waitForFrame(ws, (e) => e.type === 'chat.steered');
    ws.send(
      JSON.stringify({ v: 1, id: 'st2', type: 'chat.steer', ts: Date.now(), payload: { runId: 'run-inactive', instruction: 'x' } }),
    );
    const rejected = await rejectedPromise;
    assert.equal(rejected.payload.queued, false);
    assert.equal(rejected.payload.reason, 'RUN_NOT_ACTIVE');
  } finally {
    ctx.stop();
  }
});

test('Bridge: skills.rollback restores a previous version', async () => {
  const { db, cleanup } = createTempDb('global');
  const skillManager = new SkillManager(db);
  const id = skillManager.importSkill({ name: 'Roll Skill', description: 'd', source: 'local', content: 'v1', testInput: JSON.stringify({ a: 1 }) }).skillId;
  skillManager.importSkill({ name: 'Roll Skill', description: 'd2', source: 'local', content: 'v2' }); // version 2
  const ctx = await createTestBridge({ token: 'tok-rollback', skillManager });
  try {
    const ws = await ctx.connect();
    await new Promise<void>((resolve) => {
      ws.send(JSON.stringify({ v: 1, id: 'h1', type: 'hello', ts: Date.now(), payload: { resumeFromSeq: 0 } }));
      ws.once('message', () => resolve());
    });

    const rolledPromise = waitForFrame(ws, (e) => e.type === 'skills.rolled_back');
    ws.send(
      JSON.stringify({ v: 1, id: 'rb1', type: 'skills.rollback', ts: Date.now(), payload: { skillId: id, version: 1 } }),
    );
    const rolled = await rolledPromise;
    assert.equal(rolled.payload.ok, true);
    assert.equal(rolled.payload.restoredVersion, 1);
    assert.ok(rolled.payload.version > 1);
  } finally {
    ctx.stop();
    cleanup();
  }
});


test('Bridge run_now dispatches one manual run and keeps the timetable (R4)', async () => {
  const { db, cleanup } = createTempDb('project');
  const scheduleManager = new ScheduleManager(db, 'proj-now');
  const future = Date.now() + 3600000;
  scheduleManager.create({ id: 'now', agentId: 'agent-1', runAt: future });
  scheduleManager.create({ id: 'cron', agentId: 'agent-1', cronExpr: '0 9 * * *', nextRun: future });
  const ctx = await createTestBridge({ scheduleManager });
  try {
    const ws = await ctx.connect();
    const observer = await ctx.connect();
    for (const client of [ws, observer]) {
      const sync = waitForFrame(client, (e) => e.type === 'schedule.sync');
      client.send(JSON.stringify({ v: 1, id: 'hello', type: 'hello', ts: Date.now(), payload: {} }));
      await sync;
    }
    for (const id of ['now', 'cron']) {
      const dispatched = waitForFrame(ws, (e) => e.type === 'schedule.dispatched');
      const sync = waitForFrame(observer, (e) => e.type === 'schedule.sync');
      ws.send(JSON.stringify({ v: 1, id: `run-${id}`, type: 'schedule.update', ts: Date.now(),
        payload: { action: 'run_now', id } }));
      const result = await dispatched;
      assert.equal(result.payload.count, 1);
      assert.equal(result.payload.due[0].id, id);
      assert.equal(result.payload.trigger, 'manual');
      const updated = scheduleManager.get(id)!;
      assert.ok(updated.lastRunAt != null);
      // A manual run is extra: the schedule keeps its next time and stays on.
      assert.equal(updated.enabled, true);
      assert.equal(updated.nextRun, future);
      const snapshot = await sync;
      assert.equal(snapshot.payload.schedules.find((s: { id: string }) => s.id === id).enabled, updated.enabled);
      assert.deepEqual(scheduleManager.advanceDueSchedules(updated.lastRunAt!), []);
    }
  } finally {
    ctx.stop();
    cleanup();
  }
});

test('Bridge approvals.list and approvals.recent RPCs', async () => {
  const approvalManager = new ApprovalManager();
  approvalManager.request({
    approvalId: 'req-1',
    taskId: 'lead-gen',
    kind: 'ext',
    toolName: 'web_fetch',
    summary: 'Fetch customer site',
    payload: { url: 'https://example.com', sessionId: 'sess-1', title: 'Fetch customer' },
  });
  approvalManager.request({
    approvalId: 'req-2',
    taskId: 'inbox-triage',
    kind: 'write',
    toolName: 'save_note',
    summary: 'Save memory note',
    payload: { title: 'Note 1' },
  });

  const ctx = await createTestBridge({ approvalManager });
  try {
    const ws = await ctx.connect();
    ws.send(JSON.stringify({ v: 1, id: 'h1', type: 'hello', ts: Date.now(), payload: {} }));
    await waitForFrame(ws, (e) => e.type === 'ready');

    // approvals.list returns pending approvals
    ws.send(JSON.stringify({ v: 1, id: 'list-1', type: 'approvals.list', ts: Date.now(), payload: {} }));
    const listFrame = await waitForFrame(ws, (e) => e.type === 'approvals.list');
    assert.equal(listFrame.payload.approvals.length, 2);
    const ids = listFrame.payload.approvals.map((a: any) => a.approvalId);
    assert.ok(ids.includes('req-1'));
    assert.ok(ids.includes('req-2'));

    // Decide req-1
    ws.send(JSON.stringify({
      v: 1, id: 'dec-1', type: 'approval.decide', ts: Date.now(),
      payload: { approvalId: 'req-1', decision: 'approve' }
    }));
    await waitForFrame(ws, (e) => e.type === 'approval.decided');

    // approvals.list now only returns req-2
    ws.send(JSON.stringify({ v: 1, id: 'list-2', type: 'approvals.list', ts: Date.now(), payload: {} }));
    const listFrame2 = await waitForFrame(ws, (e) => e.type === 'approvals.list');
    assert.equal(listFrame2.payload.approvals.length, 1);
    assert.equal(listFrame2.payload.approvals[0].approvalId, 'req-2');

    // approvals.recent returns recent decisions
    ws.send(JSON.stringify({ v: 1, id: 'rec-1', type: 'approvals.recent', ts: Date.now(), payload: { limit: 10 } }));
    const recentFrame = await waitForFrame(ws, (e) => e.type === 'approvals.recent');
    assert.ok(Array.isArray(recentFrame.payload.decisions));
  } finally {
    ctx.stop();
  }
});

