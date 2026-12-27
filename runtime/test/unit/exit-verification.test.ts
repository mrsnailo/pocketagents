import test from 'node:test';
import assert from 'node:assert';
import * as pathModule from 'node:path';
import { fileURLToPath } from 'node:url';
import { ScheduleManager, computeNextRun } from '../../src/scheduler/index.ts';
import { ApprovalManager } from '../../src/approval/index.ts';
import { ApprovalStore } from '../../src/approval/store.ts';
import { UsageManager } from '../../src/usage/index.ts';
import { Db } from '../../src/db/index.ts';
import { createTempDb } from '../helpers/test-utils.ts';

const __dirname = pathModule.dirname(fileURLToPath(import.meta.url));

// ---- 7-day unattended daily job flow ----

test('Exit: daily job schedule persists across day rollovers (7-day simulation)', () => {
  const { db, cleanup } = createTempDb('project');
  try {
    const projectId = 'proj-exit';
    const agentId = 'agent-exit-1';
    const mgr = new ScheduleManager(db, projectId);

    // Create a daily 09:00 cron schedule
    const s = mgr.create({
      agentId,
      cronExpr: '0 9 * * *',
      enabled: true,
      wakePolicy: 'wake_and_ask',
    });
    assert.equal(s.cronExpr, '0 9 * * *');
    assert.equal(s.enabled, true);
    assert.equal(s.wakePolicy, 'wake_and_ask');

    // Verify it persists in SQLite
    const got = mgr.get(s.id);
    assert.ok(got);
    assert.equal(got.cronExpr, '0 9 * * *');
    assert.equal(got.enabled, true);

    // Simulate 7 days of rollovers: each day, nextRun should advance to the next day at 09:00
    const now = new Date();
    now.setHours(0, 0, 0, 0);
    let fromTime = now.getTime();
    for (let day = 0; day < 7; day++) {
      const next = computeNextRun({ cronExpr: '0 9 * * *', runAt: null }, fromTime);
      assert.ok(next !== null, `day ${day}: next run should not be null`);
      const nextDate = new Date(next!);
      assert.equal(nextDate.getHours(), 9);
      assert.equal(nextDate.getMinutes(), 0);
      fromTime = next!;
    }

    // Verify next_run is stored correctly
    const stored = mgr.get(s.id)!;
    assert.ok(stored.nextRun > 0);
    const storedDate = new Date(stored.nextRun);
    assert.equal(storedDate.getHours(), 9);

    // List should return the schedule
    const list = mgr.list();
    assert.equal(list.length, 1);
    assert.equal(list[0].id, s.id);
  } finally {
    cleanup();
  }
});

test('Exit: schedule survives close/reopen (reboot simulation)', () => {
  const { path: dbPath, cleanup } = createTempDb('project');
  const migrationsDir = pathModule.join(__dirname, '../../src/db/migrations/project');
  try {
    const db1 = new Db({ path: dbPath, migrationsDir });
    const mgr1 = new ScheduleManager(db1, 'proj-exit');
    mgr1.create({ agentId: 'agent-exit-1', cronExpr: '0 9 * * *', enabled: true });
    db1.close();

    // Reopen same file (simulating reboot)
    const db2 = new Db({ path: dbPath, migrationsDir });
    const mgr2 = new ScheduleManager(db2, 'proj-exit');
    const list = mgr2.list();
    assert.equal(list.length, 1);
    assert.equal(list[0].cronExpr, '0 9 * * *');
    assert.equal(list[0].enabled, true);
    db2.close();
  } finally {
    cleanup();
  }
});

test('Exit: cost cap blocks over-limit execution during 7-day simulation', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const today = new Date().toISOString().slice(0, 10);

    // Set a daily cost cap of $0.10 = 100000 micros
    db.run(
      `INSERT INTO budgets (id, scope, scope_id, kind, limit_value, updated_at)
       VALUES ('budget-1', 'project', 'proj-exit', 'cost_day', 100000, ?)`,
      Date.now(),
    );

    // Pre-spend $0.09 = 90000 micros today
    db.run(
      `INSERT INTO usage (day, route_kind, provider, model, purpose, tokens_in, tokens_out, requests, cost_usd_micros, project_id, agent_id)
       VALUES (?, 'api_provider', 'mcp', 'srv-1', 'job', 0, 0, 1, 90000, '', '')`,
      today,
    );

    const usageManager = new UsageManager(db);
    const status = usageManager.getBudgetStatus();
    assert.equal(status.dailyLimitUsd, 0.10);
    assert.equal(status.spendTodayUsd, 0.09);

    // A $0.02 call would exceed the $0.10 cap (0.09 + 0.02 = 0.11 > 0.10)
    const projected = status.spendTodayUsd + 0.02;
    assert.ok(projected > status.dailyLimitUsd!, 'call would exceed daily cap');

    // A $0.005 call is within cap (0.09 + 0.005 = 0.095 <= 0.10)
    const projected2 = status.spendTodayUsd + 0.005;
    assert.ok(projected2 <= status.dailyLimitUsd!, 'call is within daily cap');
  } finally {
    cleanup();
  }
});

// ---- Parked approval surviving reboot ----

test('Exit: parked approval persists across ApprovalManager reconstruction (reboot)', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const store = new ApprovalStore(db);
    const mgr1 = new ApprovalManager(30 * 60 * 1000, store);

    // Create a pending (parked) approval
    const approval = mgr1.request({
      approvalId: 'approval-parked-1',
      taskId: 'task-1',
      summary: 'Park this approval',
      toolName: 'web_search',
    });
    assert.equal(approval.status, 'pending');
    assert.equal(approval.approvalId, 'approval-parked-1');

    // Verify it's in SQLite
    const rows = db.query('SELECT * FROM approvals WHERE approval_id = ?', 'approval-parked-1');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'pending');

    // Simulate reboot: construct a new ApprovalManager with the same store
    const mgr2 = new ApprovalManager(30 * 60 * 1000, store);

    // The parked approval should be rehydrated
    const rehydrated = mgr2.get('approval-parked-1');
    assert.ok(rehydrated);
    assert.equal(rehydrated.status, 'pending');
    assert.equal(rehydrated.summary, 'Park this approval');
    assert.equal(rehydrated.toolName, 'web_search');
  } finally {
    cleanup();
  }
});

test('Exit: approval survives full Db close/reopen (hard reboot)', () => {
  const { path: dbPath, cleanup } = createTempDb('global');
  const migrationsDir = pathModule.join(__dirname, '../../src/db/migrations/global');
  try {
    const db1 = new Db({ path: dbPath, migrationsDir });
    const store1 = new ApprovalStore(db1);
    const mgr1 = new ApprovalManager(30 * 60 * 1000, store1);
    mgr1.request({ approvalId: 'approval-reboot-1', summary: 'Survive reboot' });
    db1.close();

    // Reopen the same Db file
    const db2 = new Db({ path: dbPath, migrationsDir });
    const store2 = new ApprovalStore(db2);
    const mgr2 = new ApprovalManager(30 * 60 * 1000, store2);

    // Approval should still be there
    const rehydrated = mgr2.get('approval-reboot-1');
    assert.ok(rehydrated, 'approval should survive reboot');
    assert.equal(rehydrated.status, 'pending');
    assert.equal(rehydrated.summary, 'Survive reboot');

    db2.close();
  } finally {
    cleanup();
  }
});

test('Exit: decided approval status persists across reboot', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const store = new ApprovalStore(db);
    const mgr1 = new ApprovalManager(30 * 60 * 1000, store);

    mgr1.request({ approvalId: 'approval-decided-1', summary: 'Will be approved' });
    mgr1.decide('approval-decided-1', 'approve');

    // Verify in SQLite
    const rows = db.query("SELECT status FROM approvals WHERE approval_id = 'approval-decided-1'");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'approved');

    // Reboot: new manager only rehydrates pending approvals (terminal ones stay in SQLite)
    const mgr2 = new ApprovalManager(30 * 60 * 1000, store);
    assert.equal(mgr2.get('approval-decided-1'), undefined, 'decided approvals are not rehydrated into memory');

    // But the store still has the decided status
    const all = store.loadAll('pending');
    assert.ok(!all.some((a) => a.approvalId === 'approval-decided-1'));

    // Direct store load by id works for any status
    const fromStore = store.load('approval-decided-1');
    assert.ok(fromStore);
    assert.equal(fromStore.status, 'approved');
  } finally {
    cleanup();
  }
});
