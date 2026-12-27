import assert from 'node:assert';
import { BrowserTunnel, type BrowserAction } from '../../src/browser/index.ts';
import { ApprovalManager } from '../../src/approval/index.ts';

async function main() {
  const bt = new BrowserTunnel();
  const action: BrowserAction = { actionId: 'a1', action: 'navigate', url: 'https://example.com', needsApproval: false, visible: true };
  const raw = bt.serializeAction(action);
  const parsed = bt.parseAction(raw);
  assert.strictEqual(parsed.actionId, action.actionId);
  assert.strictEqual(parsed.action, 'navigate');
  assert.strictEqual(parsed.url, action.url);

  // side-effecting without approval manager -> APPROVAL_REQUIRED
  const side: BrowserAction = { actionId: 'a2', action: 'act', kind: 'click', ref: 'e1', needsApproval: false, visible: false };
  const resp = await bt.sendAction(side);
  assert.strictEqual(resp.ok, false);
  assert.strictEqual(resp.status, 'error');
  assert.strictEqual(resp.error, 'APPROVAL_REQUIRED');

  // requestAction without manager signals requiresApproval
  const req = bt.requestAction(side);
  assert.ok(req.requiresApproval);
  assert.strictEqual(req.error, 'APPROVAL_REQUIRED');

  // with approval manager: side-effecting -> waiting_browser APPROVAL_REQUIRED
  const am = new ApprovalManager(60_000);
  const bt3 = new BrowserTunnel({ approvalManager: am });
  const resp3 = await bt3.sendAction(side);
  assert.strictEqual(resp3.ok, false);
  assert.strictEqual(resp3.status, 'waiting_browser');
  assert.strictEqual(resp3.error, 'APPROVAL_REQUIRED');
  assert.ok(resp3.actionId);

  // requestAction with manager creates an approval
  const req3 = bt3.requestAction(side);
  assert.ok(req3.requiresApproval);
  assert.ok(req3.approvalId);

  // eval MUST require approval (P1 finding: no bypass for arbitrary evaluation)
  const evalAction: BrowserAction = {
    actionId: 'eval-1',
    action: 'eval',
    value: "document.querySelector('button').click()",
  };
  const reqEval = bt3.requestAction(evalAction);
  assert.ok(reqEval.requiresApproval, 'eval must require approval');
  const respEval = await bt3.sendAction(evalAction);
  assert.strictEqual(respEval.status, 'waiting_browser');
  assert.strictEqual(respEval.error, 'APPROVAL_REQUIRED');

  // navigate is side-effecting -> requires approval
  const nav: BrowserAction = { actionId: 'a4', action: 'navigate', url: 'https://example.com', needsApproval: false, visible: true };
  const resp5 = await bt3.sendAction(nav);
  assert.strictEqual(resp5.status, 'waiting_browser');
  assert.strictEqual(resp5.error, 'APPROVAL_REQUIRED');

  // read-only snapshot -> registers in pending and resolves when deliverResult arrives
  const read: BrowserAction = { actionId: 'a3', action: 'snapshot', needsApproval: false, visible: true };
  const sendPromise = bt3.sendAction(read, 5000);
  assert.strictEqual(bt3.pendingCount(), 1);

  // deliverResult resolves the pending action
  const delivered = bt3.deliverResult({ actionId: 'a3', ok: true, resultText: 'Hello World', status: 'ok' });
  assert.ok(delivered);
  assert.strictEqual(bt3.pendingCount(), 0);
  const result = await sendPromise;
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.resultText, 'Hello World');
  assert.strictEqual(result.status, 'ok');

  // timeout on unfulfilled read-only action
  const timeoutAction: BrowserAction = { actionId: 'a-timeout', action: 'snapshot' };
  const timeoutPromise = bt3.sendAction(timeoutAction, 50);
  const timeoutRes = await timeoutPromise;
  assert.strictEqual(timeoutRes.ok, false);
  assert.strictEqual(timeoutRes.status, 'timeout');
  assert.strictEqual(timeoutRes.error, 'TIMEOUT');

  // deliverResult returns false when no pending tracked
  assert.ok(!bt3.deliverResult({ actionId: 'nope', ok: false, error: 'X' }));

  console.log('browser tests passed');
}

main().catch((e) => { console.error(e); process.exit(1); });
