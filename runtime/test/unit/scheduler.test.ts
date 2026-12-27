import test from 'node:test';
import assert from 'node:assert';
import { ScheduleManager, computeNextRun } from '../../src/scheduler/index.ts';
import { createTempDb } from '../helpers/test-utils.ts';

test('ScheduleManager: create + get + list', () => {
  const { db, cleanup } = createTempDb('project');
  try {
    const mgr = new ScheduleManager(db, 'proj-1');
    const s = mgr.create({
      agentId: 'agent-1',
      cronExpr: '0 9 * * *',
      enabled: true,
    });
    assert.equal(s.projectId, 'proj-1');
    assert.equal(s.agentId, 'agent-1');
    assert.equal(s.cronExpr, '0 9 * * *');
    assert.equal(s.enabled, true);
    assert.ok(s.id);
    assert.ok(s.createdAt);
    assert.ok(s.nextRun > 0);

    const got = mgr.get(s.id);
    assert.ok(got);
    assert.equal(got.nextRun, s.nextRun);

    const list = mgr.list();
    assert.equal(list.length, 1);
  } finally {
    cleanup();
  }
});

test('ScheduleManager: update + delete', () => {
  const { db, cleanup } = createTempDb('project');
  try {
    const mgr = new ScheduleManager(db, 'proj-1');
    const s = mgr.create({ agentId: 'a', cronExpr: '0 9 * * *', enabled: true });

    const updated = mgr.update({ id: s.id, enabled: false, wakePolicy: 'auto_reject' });
    assert.equal(updated.enabled, false);
    assert.equal(updated.wakePolicy, 'auto_reject');

    const deleted = mgr.delete(s.id);
    assert.equal(deleted, true);
    assert.equal(mgr.get(s.id), undefined);
    assert.equal(mgr.list().length, 0);
  } finally {
    cleanup();
  }
});

test('ScheduleManager: upsert creates missing and updates existing', () => {
  const { db, cleanup } = createTempDb('project');
  try {
    const mgr = new ScheduleManager(db, 'proj-1');
    const created = mgr.upsert({ agentId: 'a', cronExpr: '0 9 * * *', enabled: true });
    assert.ok(created.id);

    const updated = mgr.upsert({ id: created.id, agentId: 'a', enabled: false });
    assert.equal(updated.enabled, false);
    assert.equal(updated.id, created.id);

    const got = mgr.get(created.id);
    assert.equal(got!.enabled, false);
  } finally {
    cleanup();
  }
});

test('computeNextRun: one-time runAt', () => {
  const now = Date.now();
  const future = now + 3600000; // +1 hour
  const past = now - 3600000;

  assert.equal(computeNextRun({ cronExpr: null, runAt: future }, now), future);
  assert.equal(computeNextRun({ cronExpr: null, runAt: past }, now), null);
  assert.equal(computeNextRun({ cronExpr: null, runAt: null }, now), null);
});

test('computeNextRun: cron daily at 09:00', () => {
  const now = new Date();
  // Set fromTime to 08:00 today -> next run 09:00 today
  const fromTime = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 8, 0, 0).getTime();
  const next = computeNextRun({ cronExpr: '0 9 * * *', runAt: null }, fromTime);
  assert.ok(next !== null);
  const nextDate = new Date(next!);
  assert.equal(nextDate.getHours(), 9);
  assert.equal(nextDate.getMinutes(), 0);
});

test('computeNextRun: cron hourly at minute 30', () => {
  const now = new Date(nowHour().getTime() + 15 * 60000); // 15 min past hour
  const fromTime = now.getTime();
  const next = computeNextRun({ cronExpr: '30 * * * *', runAt: null }, fromTime);
  assert.ok(next !== null);
  const nextDate = new Date(next!);
  assert.equal(nextDate.getMinutes(), 30);
  assert.ok(nextDate.getTime() > fromTime);
});

test('computeNextRun: cron weekly Monday at 08:00', () => {
  const now = new Date();
  const fromTime = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0).getTime();
  const next = computeNextRun({ cronExpr: '0 8 * * 1', runAt: null }, fromTime);
  assert.ok(next !== null);
  const nextDate = new Date(next!);
  assert.equal(nextDate.getDay(), 1); // Monday
  assert.equal(nextDate.getHours(), 8);
  assert.equal(nextDate.getMinutes(), 0);
});

test('computeNextRun: cron monthly first day at midnight', () => {
  const now = new Date();
  // fromTime mid-month -> next run should be 1st of next month
  const midMonth = new Date(now.getFullYear(), now.getMonth(), 15, 12, 0, 0).getTime();
  const next = computeNextRun({ cronExpr: '0 0 1 * *', runAt: null }, midMonth);
  assert.ok(next !== null);
  const nextDate = new Date(next!);
  assert.equal(nextDate.getDate(), 1);
  assert.equal(nextDate.getHours(), 0);
  assert.equal(nextDate.getMinutes(), 0);
});

test('ScheduleManager: enable/disable filtering', () => {
  const { db, cleanup } = createTempDb('project');
  try {
    const mgr = new ScheduleManager(db, 'proj-1');
    mgr.create({ agentId: 'a', cronExpr: '0 9 * * *', enabled: true });
    mgr.create({ agentId: 'a', cronExpr: '0 10 * * *', enabled: false });

    const all = mgr.list();
    assert.equal(all.length, 2);
    const enabled = mgr.list({ enabledOnly: true });
    assert.equal(enabled.length, 1);
    assert.equal(enabled[0].enabled, true);
  } finally {
    cleanup();
  }
});

test('ScheduleManager: getSyncPayload', () => {
  const { db, cleanup } = createTempDb('project');
  try {
    const mgr = new ScheduleManager(db, 'proj-1');
    mgr.create({ agentId: 'a', cronExpr: '0 9 * * *', enabled: true });
    mgr.create({ agentId: 'b', cronExpr: '0 10 * * *', enabled: false });

    const payload = mgr.getSyncPayload();
    assert.equal(payload.length, 2);
    for (const e of payload) {
      assert.ok(e.id);
      assert.equal(e.projectId, 'proj-1');
      assert.ok(typeof e.agentId === 'string');
      assert.ok(typeof e.nextRun === 'number');
      assert.ok(typeof e.enabled === 'boolean');
    }
    const enabledIds = payload.filter((e) => e.enabled).map((e) => e.agentId);
    assert.deepEqual(enabledIds, ['a']);
  } finally {
    cleanup();
  }
});

test('ScheduleManager: getEarliestNextRun', () => {
  const { db, cleanup } = createTempDb('project');
  try {
    const mgr = new ScheduleManager(db, 'proj-1');
    assert.equal(mgr.getEarliestNextRun(), null);

    const now = Date.now();
    mgr.create({ agentId: 'a', cronExpr: '0 9 * * *', enabled: true });
    mgr.create({ agentId: 'b', cronExpr: '0 8 * * *', enabled: true });

    const earliest = mgr.getEarliestNextRun();
    assert.ok(earliest !== null);
    assert.ok(earliest! >= now);
  } finally {
    cleanup();
  }
});

function nowHour() {
  const d = new Date();
  d.setMinutes(0, 0, 0);
  return d;
}
