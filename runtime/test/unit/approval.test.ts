import test from 'node:test';
import assert from 'node:assert';
import { ApprovalManager } from '../../src/approval/index.ts';

test('request creation', () => {
  const m = new ApprovalManager();
  const a = m.request({ approvalId: 'a1', kind: 'tool_call', summary: 's' });
  assert.equal(a.status, 'pending');
  assert.ok(a.expiresAt > Date.now());
  assert.equal(m.get('a1')?.status, 'pending');
});

test('decide transition approve', () => {
  const m = new ApprovalManager();
  m.request({ approvalId: 'a2', kind: 'send', summary: 's' });
  const decided = m.decide('a2', 'approve', { eventId: 'ev1' });
  assert.equal(decided.status, 'approved');
  assert.equal(decided.eventId, 'ev1');
  assert.equal(m.get('a2')?.status, 'approved');
});

test('decide transition edit', () => {
  const m = new ApprovalManager();
  m.request({ approvalId: 'a3', payload: { x: 1 }, summary: 's' });
  const decided = m.decide('a3', 'edit', { eventId: 'ev2', editedPayload: { y: 2 } });
  assert.equal(decided.status, 'edited');
  assert.deepEqual(decided.payload, { y: 2 });
});

test('decide transition reject', () => {
  const m = new ApprovalManager();
  m.request({ approvalId: 'a4', summary: 's' });
  const decided = m.decide('a4', 'reject', { eventId: 'ev3' });
  assert.equal(decided.status, 'rejected');
});

test('expired rejection past TTL', () => {
  const m = new ApprovalManager(-1);
  m.request({ approvalId: 'a5', summary: 's' });
  const decided = m.decide('a5', 'approve', { eventId: 'ev4' });
  assert.equal(decided.status, 'expired');
});

test('expire sets expired', () => {
  const m = new ApprovalManager();
  m.request({ approvalId: 'a6', summary: 's' });
  const expired = m.expire('a6', 'ev5');
  assert.equal(expired?.status, 'expired');
});

test('sweep expired', () => {
  const m = new ApprovalManager(-1);
  m.request({ approvalId: 'a7', summary: 's' });
  m.sweepExpired();
  assert.equal(m.get('a7')?.status, 'expired');
});

test('idempotent duplicate eventId does not re-execute', () => {
  const m = new ApprovalManager();
  m.request({ approvalId: 'a8', summary: 's' });
  m.decide('a8', 'approve', { eventId: 'ev6' });
  const again = m.decide('a8', 'reject', { eventId: 'ev6' });
  assert.equal(again.status, 'approved');
});

test('duplicate eventId expire is idempotent', () => {
  const m = new ApprovalManager();
  m.request({ approvalId: 'a9', summary: 's' });
  m.decide('a9', 'approve', { eventId: 'ev7' });
  const again = m.expire('a9', 'ev7');
  assert.equal(again.status, 'approved');
});

test('expire before decision wins', () => {
  const m = new ApprovalManager(0);
  m.request({ approvalId: 'a10', summary: 's' });
  m.expire('a10', 'ev8');
  assert.equal(m.decide('a10', 'approve', { eventId: 'ev9' }).status, 'expired');
});

test('not found throws', () => {
  const m = new ApprovalManager();
  assert.throws(() => m.decide('missing', 'approve', { eventId: 'ev10' }));
});

test('terminal decision is preserved even when decide called after TTL with new eventId', () => {
  const m = new ApprovalManager(100);
  m.request({ approvalId: 'a11', summary: 's' });
  m.decide('a11', 'approve', { eventId: 'ev11' });
  const a = (m as any).approvals.get('a11');
  a.expiresAt = Date.now() - 1000; // artificially age past TTL
  const late = m.decide('a11', 'reject', { eventId: 'ev12' });
  assert.equal(late.status, 'approved');
  assert.equal(m.get('a11')?.status, 'approved');
});

test('listPending excludes expired and decided approvals', () => {
  const m = new ApprovalManager();
  m.request({ approvalId: 'p1', summary: 'pending 1' });
  m.request({ approvalId: 'p2', summary: 'pending 2' });
  m.request({ approvalId: 'd1', summary: 'decided' });
  m.decide('d1', 'approve', { eventId: 'e1' });

  // Expired one
  const exp = m.request({ approvalId: 'e_old', summary: 'expired' }, -1);

  const pending = m.listPending();
  assert.equal(pending.length, 2);
  const ids = pending.map((p) => p.approvalId);
  assert.ok(ids.includes('p1'));
  assert.ok(ids.includes('p2'));
  assert.ok(!ids.includes('d1'));
  assert.ok(!ids.includes('e_old'));
});

