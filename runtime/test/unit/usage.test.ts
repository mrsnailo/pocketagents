import test from 'node:test';
import assert from 'node:assert';
import { UsageManager } from '../../src/usage/index.ts';
import { HealthManager } from '../../src/health/index.ts';
import { createTempDb } from '../helpers/test-utils.ts';

function insertBudget(db: any, kind: string, limitValue: number): void {
  db.run(
    `INSERT INTO budgets (id, scope, scope_id, kind, limit_value, updated_at)
     VALUES (?, 'project', 'proj-1', ?, ?, ?)`,
    `budget-${kind}`,
    kind,
    limitValue,
    Date.now(),
  );
}

test('UsageManager: daily rollup insert then increment on same day', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new UsageManager(db);
    mgr.recordUsage({ provider: 'openai', model: 'gpt-4', purpose: 'chat', inputTokens: 100, outputTokens: 50, costUsd: 0.01 });
    mgr.recordUsage({ provider: 'openai', model: 'gpt-4', purpose: 'chat', inputTokens: 50, outputTokens: 25, costUsd: 0.005 });

    const summary = mgr.getSummary({ days: 30 });
    assert.equal(summary.totalCalls, 2);
    assert.equal(summary.totalInputTokens, 150);
    assert.equal(summary.totalOutputTokens, 75);
    assert.equal(summary.totalCostUsd, 0.015);
    assert.equal(summary.byPurpose.length, 1);
    assert.equal(summary.byPurpose[0].purpose, 'chat');
    assert.equal(summary.byPurpose[0].calls, 2);
    assert.equal(summary.byPurpose[0].inputTokens, 150);
  } finally {
    cleanup();
  }
});

test('UsageManager: aggregates across multiple purposes and providers', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new UsageManager(db);
    mgr.recordUsage({ provider: 'openai', model: 'gpt-4', purpose: 'chat', inputTokens: 100, outputTokens: 50, costUsd: 0.01 });
    mgr.recordUsage({ provider: 'gemini', model: 'gemini-pro', purpose: 'job', inputTokens: 200, outputTokens: 100, costUsd: 0.02 });
    mgr.recordUsage({ provider: 'openai', model: 'gpt-4', purpose: 'chat', inputTokens: 50, outputTokens: 25, costUsd: 0.005 });

    const summary = mgr.getSummary({ days: 30 });
    assert.equal(summary.totalCalls, 3);
    assert.equal(summary.totalInputTokens, 350);
    assert.equal(summary.totalOutputTokens, 175);
    assert.equal(summary.totalCostUsd, 0.035);
    assert.equal(summary.byPurpose.length, 2);
    const chat = summary.byPurpose.find((p) => p.purpose === 'chat');
    const job = summary.byPurpose.find((p) => p.purpose === 'job');
    assert.ok(chat);
    assert.ok(job);
    assert.equal(chat!.calls, 2);
    assert.equal(chat!.inputTokens, 150);
    assert.equal(job!.calls, 1);
    assert.equal(job!.inputTokens, 200);
  } finally {
    cleanup();
  }
});

test('UsageManager: getSummary respects days window', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new UsageManager(db);
    mgr.recordUsage({ provider: 'openai', model: 'gpt-4', purpose: 'chat', inputTokens: 100, outputTokens: 50, costUsd: 0.01 });

    const recent = mgr.getSummary({ days: 30 });
    assert.equal(recent.totalCalls, 1);

    const none = mgr.getSummary({ days: 0 });
    assert.equal(none.totalCalls, 0);
  } finally {
    cleanup();
  }
});

test('UsageManager: getBudgetStatus daily limit and hard cap', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new UsageManager(db);

    // No budget configured -> null limit, no hard cap
    let status = mgr.getBudgetStatus();
    assert.equal(status.dailyLimitUsd, null);
    assert.equal(status.isHardCapExceeded, false);

    // Spend today below limit
    mgr.recordUsage({ provider: 'openai', model: 'gpt-4', purpose: 'chat', inputTokens: 100, outputTokens: 50, costUsd: 0.01 });
    insertBudget(db, 'cost_day', 1_000_000); // $1.00
    status = mgr.getBudgetStatus();
    assert.equal(status.spendTodayUsd, 0.01);
    assert.equal(status.dailyLimitUsd, 1.0);
    assert.equal(status.isHardCapExceeded, false);

    // Spend today exceeds limit -> hard cap exceeded
    mgr.recordUsage({ provider: 'openai', model: 'gpt-4', purpose: 'chat', inputTokens: 1000, outputTokens: 500, costUsd: 2.00 });
    status = mgr.getBudgetStatus();
    assert.ok(status.isHardCapExceeded);
    assert.ok(status.spendTodayUsd >= 1.0);
  } finally {
    cleanup();
  }
});

test('UsageManager: missing usage/budgets default safely to zero', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new UsageManager(db);
    const summary = mgr.getSummary({ days: 30 });
    assert.equal(summary.totalCalls, 0);
    assert.equal(summary.totalCostUsd, 0);
    assert.equal(summary.byPurpose.length, 0);

    const status = mgr.getBudgetStatus();
    assert.equal(status.spendTodayUsd, 0);
    assert.equal(status.spendMonthUsd, 0);
    assert.equal(status.dailyLimitUsd, null);
    assert.equal(status.isHardCapExceeded, false);
  } finally {
    cleanup();
  }
});

test('HealthManager: reports memory telemetry and db size', () => {
  const { db, path, cleanup } = createTempDb('global');
  try {
    const mgr = new HealthManager(path);
    const status = mgr.status();
    assert.ok(typeof status.rssBytes === 'number' && status.rssBytes >= 0);
    assert.ok(typeof status.heapUsedBytes === 'number' && status.heapUsedBytes >= 0);
    assert.ok(typeof status.heapTotalBytes === 'number' && status.heapTotalBytes >= 0);
    assert.ok(typeof status.uptimeSec === 'number' && status.uptimeSec >= 0);
    assert.ok(status.dbSizeBytes > 0);
    assert.ok(typeof status.walSizeBytes === 'number' && status.walSizeBytes >= 0);
    assert.equal(status.isPaused, false);
  } finally {
    cleanup();
  }
});

test('HealthManager: F35 pause toggle persistence in memory', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new HealthManager(db.path);
    assert.equal(mgr.isPaused(), false);

    mgr.setPaused(true);
    assert.equal(mgr.isPaused(), true);
    assert.equal(mgr.status().isPaused, true);

    mgr.setPaused(false);
    assert.equal(mgr.isPaused(), false);
    assert.equal(mgr.status().isPaused, false);
  } finally {
    cleanup();
  }
});
