/**
 * Browser task reconciliation over the real bridge socket: after a runtime
 * restart, connecting clients are told which tasks were closed (and their
 * surviving WebViews torn down); owner-held tasks are probed and closed when
 * the device no longer has them.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import net from 'node:net';
import { ApprovalManager } from '../../src/approval/index.ts';
import { Bridge } from '../../src/bridge/index.ts';
import { PersistentBrowserTaskStore, type BrowserTask } from '../../src/browser/tasks.ts';
import { createTempDb, waitForFrame } from '../helpers/test-utils.ts';

const TOKEN = 'stale-token';

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

function task(overrides: Partial<BrowserTask>): BrowserTask {
  return {
    taskId: 't', agentId: 'agent-a', sessionId: 'sess-a', goal: 'sell on fiverr', domains: ['fiverr.com'],
    space: 'owner', spaceKey: null, status: 'active', approvalId: 'ap', createdAt: Date.now(),
    expiresAt: Date.now() + 600_000, lastSnapshot: null, mode: 'AGENT', httpHosts: [], ...overrides,
  } as BrowserTask;
}

function send(ws: WebSocket, type: string, payload: unknown): void {
  ws.send(JSON.stringify({ v: 1, id: `${type}-${Math.random()}`, type, ts: Date.now(), payload }));
}

test('restart: hello re-announces boot-closed tasks and closes an owner-held task the device lost', async () => {
  const g = createTempDb('global');
  // Previous runtime died mid-turn with one agent-driven and one owner-held (Fiverr) task.
  const prev = new PersistentBrowserTaskStore(g.db);
  prev.set(task({ taskId: 'cut-off', approvalId: 'ap-1' }));
  prev.set(task({ taskId: 'fiverr', mode: 'HUMAN', approvalId: 'ap-2' }));

  const store = new PersistentBrowserTaskStore(g.db);
  const port = await freePort();
  const bridge = new Bridge({ port, host: '127.0.0.1', token: TOKEN, globalDb: g.db, approvalManager: new ApprovalManager(), browserTaskStore: store } as any);
  bridge.reconcileBrowserTasksOnBoot();
  bridge.start();
  await new Promise((r) => setTimeout(r, 50));
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { 'x-token': TOKEN } });
  try {
    await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    const frames: any[] = [];
    ws.on('message', (d) => {
      const env = JSON.parse(d.toString());
      frames.push(env);
      // Fresh supervisor after a reinstall: it knows nothing about the old tasks.
      if (env.type === 'browser.action' && env.payload.action === 'snapshot') {
        send(ws, 'browser.result', { actionId: env.payload.actionId, ok: false, status: 'error', error: 'NO_PAGE' });
      }
    });
    send(ws, 'hello', { resumeFromSeq: 0 });
    await waitForFrame(ws, (e) => e.type === 'browser.task' && e.payload.op === 'close' && e.payload.taskId === 'fiverr', 5_000);

    const closeAction = frames.find((f) => f.type === 'browser.action' && f.payload.action === 'close');
    assert.equal(closeAction?.payload.taskId, 'cut-off', 'surviving WebView of the cut-off turn is torn down');
    assert.ok(frames.some((f) => f.type === 'browser.task' && f.payload.op === 'close' && f.payload.taskId === 'cut-off'));
    assert.ok(!frames.some((f) => f.type === 'browser.task' && f.payload.op === 'open' && f.payload.taskId === 'cut-off'), 'never re-opened');
    assert.ok(frames.some((f) => f.type === 'browser.mode' && f.payload.taskId === 'fiverr' && f.payload.mode === 'CLOSED'));
    assert.equal(store.get('fiverr')!.status, 'closed');
    assert.equal(store.get('fiverr')!.closeReason, 'stale');
    assert.deepEqual(new PersistentBrowserTaskStore(g.db).loadNonClosed(), [], 'nothing left owner-held across restarts');
  } finally {
    ws.close();
    bridge.stop();
    g.cleanup();
  }
});

test('reconnect: an owner-held task whose WebView is still alive is kept', async () => {
  const g = createTempDb('global');
  const store = new PersistentBrowserTaskStore(g.db);
  store.set(task({ taskId: 'live', mode: 'HUMAN' }));
  const port = await freePort();
  const bridge = new Bridge({ port, host: '127.0.0.1', token: TOKEN, globalDb: g.db, approvalManager: new ApprovalManager(), browserTaskStore: store } as any);
  bridge.reconcileBrowserTasksOnBoot();
  bridge.start();
  await new Promise((r) => setTimeout(r, 50));
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { 'x-token': TOKEN } });
  try {
    await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    let probed = false;
    ws.on('message', (d) => {
      const env = JSON.parse(d.toString());
      if (env.type === 'browser.action' && env.payload.action === 'snapshot') {
        probed = true;
        // The supervisor registry still holds the takeover.
        send(ws, 'browser.result', { actionId: env.payload.actionId, ok: false, status: 'error', error: 'TAKEOVER_ACTIVE' });
      }
    });
    send(ws, 'hello', { resumeFromSeq: 0 });
    await waitForFrame(ws, (e) => e.type === 'browser.result' && e.payload.error === 'TAKEOVER_ACTIVE', 5_000);
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(probed);
    assert.equal(store.get('live')!.status, 'active');
    assert.equal(store.get('live')!.mode, 'HUMAN');
  } finally {
    ws.close();
    bridge.stop();
    g.cleanup();
  }
});
