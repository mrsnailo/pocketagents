import assert from 'node:assert/strict';
import { describe, it, afterEach, mock } from 'node:test';
import {
  createBrowserTools, commitDoneText, commitFailureText, actFailureText, ACT_DEVICE_TIMEOUT_MS,
} from '../../src/browser/tools.ts';
import { InMemoryBrowserTaskStore, type BrowserTask } from '../../src/browser/tasks.ts';
import type { BrowserAction, BrowserResult } from '../../src/browser/index.ts';
import { NotesManager } from '../../src/memory/index.ts';
import { DbConfigManager } from '../../src/config/index.ts';
import { ApprovalManager } from '../../src/approval/index.ts';
import { Bridge } from '../../src/bridge/index.ts';
import { createTempDb } from '../helpers/test-utils.ts';

const cleanups: Array<() => void> = [];
afterEach(() => {
  mock.timers.reset();
  while (cleanups.length) cleanups.pop()!();
});

const FORM_URL = 'https://support.example.com/hc/en-us/requests/new';

function makeBridge() {
  const g = createTempDb('global');
  const p = createTempDb('project');
  cleanups.push(g.cleanup, p.cleanup);
  const store = new InMemoryBrowserTaskStore();
  const approvalManager = new ApprovalManager();
  const bridge = new Bridge({
    port: 0, host: '127.0.0.1', token: 't', projectDb: p.db, globalDb: g.db,
    configManager: new DbConfigManager(g.db), approvalManager, browserTaskStore: store, projectId: 'p1',
  } as any);
  return { bridge, store, approvalManager, notesManager: new NotesManager(p.db, 'p1'), configManager: new DbConfigManager(g.db) };
}

function formTask(): BrowserTask {
  return {
    taskId: 'task-1', agentId: 'agent-a', sessionId: 'sess-a', goal: 'contact support',
    domains: ['support.example.com'], space: 'ephemeral', spaceKey: 'task-1', status: 'active',
    approvalId: 'ap-1', createdAt: Date.now(), expiresAt: Date.now() + 3_600_000,
    lastSnapshot: {
      id: 's1', snapshotId: 's1', url: FORM_URL, source: 'support.example.com', title: 'Submit a request', text: '',
      elements: [{ ref: 'e17', role: 'button', name: 'Submit' }], authWall: false,
    } as any,
    mode: 'AGENT', httpHosts: [], flowHintShown: true,
  } as BrowserTask;
}

/** Let promise chains and setImmediate callbacks run (mocked timers only cover setTimeout). */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}

describe('browser act deadlines', () => {
  it('the bridge waits past the device deadline, so the device answer (not a bare TIMEOUT) reaches the agent', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const { bridge } = makeBridge();
    (bridge as any).broadcastFrame = () => {};
    const pending = bridge.sendBrowserAction({ actionId: 'a1', action: 'act', taskId: 'task-1', kind: 'fill', ref: 'e16', timeoutMs: ACT_DEVICE_TIMEOUT_MS });
    let settled: BrowserResult | undefined;
    void pending.then((r) => { settled = r; });
    // The old bridge gave up at exactly 30 s while the device (and its own deadline) was still working.
    mock.timers.tick(30_000);
    await flush();
    assert.equal(settled, undefined, 'still waiting for the device at 30 s');
    (bridge as any).browserTunnel.deliverResult({
      actionId: 'a1', ok: false, status: 'error', error: 'PAGE_UNRESPONSIVE',
      resultJson: { ran: 'yes', detail: 'the action ran, but the page then did not finish loading or answer' },
    });
    const res = await pending;
    assert.equal(res.error, 'PAGE_UNRESPONSIVE');

    const silent = bridge.sendBrowserAction({ actionId: 'a2', action: 'act', taskId: 'task-1', kind: 'click', ref: 'e1', timeoutMs: ACT_DEVICE_TIMEOUT_MS });
    mock.timers.tick(ACT_DEVICE_TIMEOUT_MS + 10_000);
    assert.equal((await silent).error, 'TIMEOUT', 'a device that never answers still ends in TIMEOUT');
  });

  it('a commit whose owner decision takes longer than the device deadline is not reported as TIMEOUT', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    const { bridge, store, approvalManager, notesManager, configManager } = makeBridge();
    store.set(formTask());
    const sent: BrowserAction[] = [];
    // Fake supervisor: answers each action on the next turn of the event loop.
    (bridge as any).broadcastFrame = (type: string, payload: any) => {
      if (type !== 'browser.action') return;
      const a = payload as BrowserAction;
      sent.push(a);
      const answer = (): BrowserResult => {
        if (a.action === 'snapshot') {
          return { actionId: a.actionId, ok: true, status: 'ok', resultText: '', resultJson: { snapshotId: 's2', url: FORM_URL, elements: [{ ref: 'e17', role: 'button', name: 'Submit' }] } };
        }
        if (!(a.options as any)?.allowCommit) {
          return { actionId: a.actionId, ok: false, status: 'error', error: 'COMMIT_REQUIRES_APPROVAL', resultJson: { ref: 'e17', name: 'Submit' } };
        }
        return {
          actionId: a.actionId, ok: true, status: 'ok',
          resultJson: { act: { ref: 'e17' }, after: { id: 's3', url: 'https://support.example.com/hc/en-us/requests/42', source: 'support.example.com', title: 'Request received', text: '', elements: [], authWall: false } },
        };
      };
      setImmediate(() => (bridge as any).browserTunnel.deliverResult(answer()));
    };
    const request = async (input: any) => bridge.requestApproval(input);
    const tools = createBrowserTools(
      { dispatchAction: (a) => bridge.sendBrowserAction(a), requestApproval: request },
      store, request, () => {}, () => {}, notesManager, configManager,
      {
        awaitDecision: (id, signal) => bridge.awaitApprovalDecision(id, signal),
        awaitCommitResult: (id, ms) => bridge.awaitCommitResult(id, ms),
      },
    );

    let result: any;
    void tools.browser_act({ taskId: 'task-1', ref: 'e17', kind: 'click' } as any, { agentId: 'agent-a', sessionId: 'sess-a' } as any)
      .then((r) => { result = r; });
    await flush();
    const ask = approvalManager.listPending().find((x) => x.kind === 'browser_commit');
    assert.ok(ask, 'a commit approval was raised');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].timeoutMs, ACT_DEVICE_TIMEOUT_MS, 'the act carries the device budget');

    // The owner takes 45 s to decide: longer than any device or tunnel deadline.
    for (let t = 0; t < 45_000; t += 400) {
      mock.timers.tick(400);
      await flush();
    }
    assert.equal(result, undefined, 'still waiting for the owner, not timed out');
    await (bridge as any).handleMessage(
      { send: () => {} },
      { v: 1, id: 'm1', type: 'approval.decide', ts: Date.now(), payload: { approvalId: ask!.approvalId, decision: 'approve' } },
    );
    for (let i = 0; i < 20 && result === undefined; i++) {
      mock.timers.tick(400);
      await flush();
    }
    assert.ok(result, 'the act answered after the decision');
    assert.equal(result.ok, true, result.text);
    assert.doesNotMatch(result.text, /TIMEOUT/);
    assert.match(result.text, /Approved and committed\. The click on "Submit" went through once; this step is done\. Do not click "Submit" again unless the page below shows an error\./);
    assert.deepEqual(sent.map((a) => `${a.action}${(a.options as any)?.allowCommit ? ':commit' : ''}`), ['act', 'snapshot', 'act:commit']);
  });
});

describe('browser act result text', () => {
  it('says a committed step is done and must not be repeated', () => {
    assert.equal(
      commitDoneText('click', 'Submit'),
      'Approved and committed. The click on "Submit" went through once; this step is done. Do not click "Submit" again unless the page below shows an error.',
    );
    assert.match(commitDoneText('press', 'Message'), /key press in the form went through once.*Do not press it again/);
  });

  it('tells the agent whether a failed commit replay may have run', () => {
    const base = { actionId: 'x', ok: false };
    assert.match(commitFailureText({ ...base, error: 'NEEDS_BROWSER' }, 'click', 'Submit'), /did not run: the phone screen is off or locked/);
    assert.match(commitFailureText({ ...base, error: 'PAGE_UNRESPONSIVE', resultJson: { ran: 'yes' } }, 'click', 'Submit'), /approved and the click on "Submit" ran.*do not repeat it/);
    assert.match(commitFailureText({ ...base, error: 'PAGE_UNRESPONSIVE', resultJson: { ran: 'no' } }, 'click', 'Submit'), /did not run: the page did not answer/);
    assert.match(commitFailureText({ ...base, error: 'TIMEOUT' }, 'click', 'Submit'), /may or may not have gone through.*browser_snapshot/);
    assert.match(commitFailureText({ ...base, error: 'COMMIT_CONTEXT_CHANGED', text: 'The page changed since approval; request the action again.' } as any, 'click', 'Submit'), /^Approved commit did not run: The page changed/);
  });

  it('explains NEEDS_BROWSER, PAGE_UNRESPONSIVE and TIMEOUT for an act', () => {
    assert.match(actFailureText('NEEDS_BROWSER', { ref: 'e16', kind: 'fill' }, 'Details', 'the phone screen is off or locked, so the action did not run'), /Could not fill in \[e16\] "Details": the phone screen is off or locked, so the action did not run/);
    assert.match(actFailureText('PAGE_UNRESPONSIVE', { ref: 'e17', kind: 'click' }, 'Submit', 'the action ran, but the page then did not finish loading'), /the action ran/);
    assert.match(actFailureText('TIMEOUT', { ref: 'e17', kind: 'click' }), /may or may not have run\. Take a browser_snapshot/);
  });
});
