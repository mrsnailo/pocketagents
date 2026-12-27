import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UsageManager } from '../../src/usage/index.ts';
import { effectiveTurnTokenBudget } from '../../src/chat/tool-loop.ts';
import { createTempDb, createTestBridge, waitForFrame } from '../helpers/test-utils.ts';

/** Seed one turn's rounds with distinct providers/models/agents. */
function seed(mgr: UsageManager, turn: string, opts: {
  agentId: string; session: string; provider: string; model: string; purpose: string;
  round: number; tokensIn: number; tokensOut: number; costMicros: number;
  free?: 0 | 1; estimated?: 0 | 1; ok?: 0 | 1; latency: number; ts: number;
  turnId?: string; stopReason?: string;
}) {
  mgr.recordEvent({
    ts: opts.ts,
    projectId: 'proj-1',
    agentId: opts.agentId,
    sessionId: opts.session,
    turnId: opts.turnId ?? turn,
    round: opts.round,
    routeKind: 'api_provider',
    provider: opts.provider,
    model: opts.model,
    purpose: opts.purpose as any,
    tokensIn: opts.tokensIn,
    tokensOut: opts.tokensOut,
    tokensCached: 0,
    tokensReasoning: 0,
    estimated: opts.estimated ?? 0,
    costUsdMicros: opts.costMicros,
    free: opts.free ?? 0,
    latencyMs: opts.latency,
    ok: opts.ok ?? 1,
    stopReason: opts.stopReason,
  });
}

async function fixture(opts: { usageManager?: UsageManager; globalDb?: any } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pa-usage-int-'));
  const previous = process.env.DATA_DIR;
  process.env.DATA_DIR = dir;
  const global = createTempDb('global');
  const usage = opts.usageManager ?? new UsageManager(global.db);
  const bridge = await createTestBridge({ projectId: 'proj-1', globalDb: global.db, usageManager: usage });
  const ws = await bridge.connect();
  ws.send(JSON.stringify({ v: 1, id: 'hello', type: 'hello', ts: Date.now(), payload: {} }));
  await waitForFrame(ws, (e) => e.type === 'ready');
  return {
    usage,
    global: global.db,
    async request(type: string, payload: Record<string, unknown>, reply: string) {
      const result = waitForFrame(ws, (e) => e.type === reply);
      ws.send(JSON.stringify({ v: 1, id: 'r1', type, ts: Date.now(), payload }));
      return (await result).payload;
    },
    cleanup() {
      bridge.stop();
      global.cleanup();
      if (previous === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = previous;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const NOW = Date.now();
const DAY = 86_400_000;

test('usage.query v2: every groupBy returns its own key and totals', async () => {
  const f = await fixture();
  try {
    const usage = new UsageManager(f.global);
    seed(usage, 'turn-1', { agentId: 'agent-a', session: 's1', provider: 'gemini', model: 'gemini-3-flash', purpose: 'chat', round: 1, tokensIn: 100, tokensOut: 40, costMicros: 1000, latency: 500, ts: NOW - 1000 });
    seed(usage, 'turn-2', { agentId: 'agent-b', session: 's2', provider: 'kilo', model: 'nemotron-3-nano-omni:free', purpose: 'chat', round: 1, tokensIn: 200, tokensOut: 60, costMicros: 0, free: 1, latency: 800, ts: NOW - 2000 });

    const cases: Array<[string, (key: string) => boolean]> = [
      ['day', (k) => /^\d{4}-\d{2}-\d{2}$/.test(k)],
      ['hour', (k) => /^\d{4}-\d{2}-\d{2}T\d{2}$/.test(k)],
      ['model', (k) => ['gemini-3-flash', 'nemotron-3-nano-omni:free'].includes(k)],
      ['provider', (k) => ['gemini', 'kilo'].includes(k)],
      ['agent', (k) => ['agent-a', 'agent-b'].includes(k)],
      ['purpose', (k) => ['chat', 'tool_round'].includes(k)],
    ];
    for (const [groupBy, keyOk] of cases) {
      const payload = await f.request('usage.query', { range: '7d', groupBy, queryId: 'query-' + groupBy }, 'usage.summary');
      const summary = payload.summary;
      assert.ok(summary, `summary missing for groupBy=${groupBy}`);
      assert.equal(summary.groupBy, groupBy);
      assert.equal(payload.queryId, 'query-' + groupBy);
      assert.equal(summary.totals.calls, 2);
      assert.equal(summary.totals.inputTokens, 300);
      assert.ok(summary.totals.costUsd >= 0);
      for (const row of summary.breakdown) {
        assert.ok(keyOk(row.key), `groupBy=${groupBy} unexpected key ${row.key}`);
      }
      assert.ok(summary.budgetStatus, 'budgetStatus missing');
      // Series buckets exist for every contributing bucket.
      assert.ok(summary.series.length >= 1);
    }
  } finally { f.cleanup(); }
});

test('usage.query v2: filters isolate their own slice', async () => {
  const f = await fixture();
  try {
    const usage = new UsageManager(f.global);
    seed(usage, 't1', { agentId: 'agent-a', session: 's1', provider: 'gemini', model: 'gemini-3-flash', purpose: 'chat', round: 1, tokensIn: 100, tokensOut: 10, costMicros: 1000, latency: 500, ts: NOW - 1000 });
    seed(usage, 't2', { agentId: 'agent-b', session: 's2', provider: 'kilo', model: 'kilo-auto/free', purpose: 'tool_round', round: 2, tokensIn: 44, tokensOut: 4, costMicros: 500, latency: 20, ts: NOW - 5000 });

    const agentOnly = await f.request('usage.query', { range: '7d', groupBy: 'day', filter: { agentId: 'agent-a' } }, 'usage.summary');
    assert.equal(agentOnly.summary.totals.calls, 1);
    assert.equal(agentOnly.summary.totals.inputTokens, 100);

    const providerOnly = await f.request('usage.query', { range: '7d', groupBy: 'day', filter: { provider: 'kilo' } }, 'usage.summary');
    assert.equal(providerOnly.summary.totals.calls, 1);

    const modelOnly = await f.request('usage.query', { range: '7d', groupBy: 'day', filter: { model: 'gemini-3-flash' } }, 'usage.summary');
    assert.equal(modelOnly.summary.totals.calls, 1);

    const purposeOnly = await f.request('usage.query', { range: '7d', groupBy: 'day', filter: { purpose: 'tool_round' } }, 'usage.summary');
    assert.equal(purposeOnly.summary.totals.calls, 1);
    assert.equal(purposeOnly.summary.totals.inputTokens, 44);

    // Previous period totals stay empty for a 7d filter with no older events.
    assert.equal(agentOnly.summary.previousTotals.calls, 0);
  } finally { f.cleanup(); }
});

test('usage.query v1 {days} stays backward compatible', async () => {
  const f = await fixture();
  try {
    const payload = await f.request('usage.query', { days: 7 }, 'usage.summary');
    assert.ok(payload.summary.totalInputTokens !== undefined, 'v1 fields missing');
    assert.ok(payload.summary.byPurpose !== undefined);
    assert.ok(payload.budgetStatus, 'v1 budgetStatus missing');
    assert.equal(payload.summary.byPurpose.length, 0);
  } finally { f.cleanup(); }
});

test('usage.events pages with a numeric cursor and reports hasMore correctly', async () => {
  const f = await fixture();
  try {
    const usage = new UsageManager(f.global);
    for (let i = 1; i <= 5; i++) {
      seed(usage, `t${i}`, { agentId: 'agent-a', session: 's1', provider: 'gemini', model: 'm', purpose: 'chat', round: 1, tokensIn: i, tokensOut: 1, costMicros: 10, latency: 10, ts: NOW - i * 1000 });
    }
    const page1 = await f.request('usage.events', { range: { from: NOW - 30_000, to: NOW }, limit: 2 }, 'usage.events');
    assert.equal(page1.rows.length, 2);
    assert.strictEqual(page1.nextCursor, page1.rows[1].id);

    const page2 = await f.request('usage.events', { range: { from: NOW - 30_000, to: NOW }, cursor: page1.nextCursor, limit: 2 }, 'usage.events');
    assert.equal(page2.rows.length, 2);
    const ids = new Set([...page1.rows, ...page2.rows].map((r: any) => r.id));
    assert.equal(ids.size, 4);

    const page3 = await f.request('usage.events', { range: { from: NOW - 30_000, to: NOW }, cursor: page2.nextCursor, limit: 2 }, 'usage.events');
    assert.equal(page3.rows.length, 1);
    assert.equal(page3.nextCursor, null);
  } finally { f.cleanup(); }
});

test('usage.turns groups rounds per turn, newest first, cursor paged', async () => {
  const f = await fixture();
  try {
    const usage = new UsageManager(f.global);
    // Two turns in reverse chronological order, three rounds in the first.
    seed(usage, 'turn-A', { agentId: 'agent-a', session: 's1', provider: 'gemini', model: 'gemini-3-flash', purpose: 'chat', round: 0, tokensIn: 1000, tokensOut: 400, costMicros: 4000, free: 0, latency: 1500, ts: NOW - 2000, stopReason: 'ok' });
    seed(usage, 'turn-A', { agentId: 'agent-a', session: 's1', provider: 'gemini', model: 'gemini-3-flash', purpose: 'tool_round', round: 1, tokensIn: 800, tokensOut: 60, costMicros: 1000, latency: 900, ts: NOW - 1500 });
    seed(usage, 'turn-A', { agentId: 'agent-a', session: 's1', provider: 'gemini', model: 'gemini-3-flash', purpose: 'tool_round', round: 2, tokensIn: 900, tokensOut: 70, costMicros: 1000, latency: 1100, ts: NOW - 1000, ok: 0 });
    seed(usage, 'turn-B', { agentId: 'agent-a', session: 's1', provider: 'kilo', model: 'kilo-auto/free', purpose: 'chat', round: 0, tokensIn: 2000, tokensOut: 900, costMicros: 0, free: 1, latency: 2000, ts: NOW - 5000, stopReason: 'paused' });

    const page1 = await f.request('usage.turns', { range: { from: NOW - DAY, to: NOW }, limit: 1 }, 'usage.turns');
    assert.equal(page1.rows.length, 1);
    const top = page1.rows[0];
    assert.equal(top.turnId, 'turn-A');
    assert.equal(top.requestCount, 3);
    assert.equal(top.tokensIn, 2700);
    assert.equal(top.tokensOut, 530);
    assert.equal(top.tokensCached + top.tokensCached, 0);
    assert.equal(top.costUsd > 0, true);
    // Any failing round keeps the turn visibly failed (ok = MIN(ok)), while
    // round 0's stop_reason is surfaced as the turn status.
    assert.equal(top.ok, 0);
    assert.ok(page1.nextCursor, 'hasMore cursor missing');

    const page2 = await f.request('usage.turns', { range: { from: NOW - DAY, to: NOW }, cursor: page1.nextCursor, limit: 1 }, 'usage.turns');
    assert.equal(page2.rows[0].turnId, 'turn-B');
    assert.equal(page2.rows[0].freeCount, 1);
    assert.equal(page2.rows[0].stopReason, 'paused');
    assert.equal(page2.nextCursor, null);

    // Agent name resolves through the agents table (or falls back to the id).
    f.global.run('INSERT OR IGNORE INTO projects (id, name, created_at) VALUES (?, ?, ?)', 'proj-1', 'Project', Date.now());
    f.global.run(
      'INSERT INTO agents (id, project_id, name, description, instructions, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      'agent-a', 'proj-1', 'Research Scout', '', 'i', Date.now(), Date.now(),
    );
    const named = new UsageManager(f.global);
    const rows = named.queryTurns({ range: { from: NOW - DAY, to: NOW } });
    assert.equal(rows.rows[0].agentName, 'Research Scout');
  } finally { f.cleanup(); }
});

test('usage.turn returns every round ordered and names agents', async () => {
  const f = await fixture();
  try {
    const usage = new UsageManager(f.global);
    seed(usage, 'turn-X', { agentId: 'agent-a', session: 's1', provider: 'gemini', model: 'm', purpose: 'chat', round: 0, tokensIn: 100, tokensOut: 10, costMicros: 10, latency: 10, ts: NOW - 3000 });
    f.global.run('INSERT OR IGNORE INTO projects (id, name, created_at) VALUES (?, ?, ?)', 'proj-1', 'Project', Date.now());
    f.global.run(
      'INSERT INTO agents (id, project_id, name, description, instructions, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      'agent-a', 'proj-1', 'Lead Gen', '', 'Lead Gen agent', Date.now(), Date.now(),
    );
    const payload = await f.request('usage.turn', { turnId: 'turn-X' }, 'usage.turn');
    assert.equal(payload.rows.length, 1);
    assert.equal(payload.rows[0].agentName, 'Lead Gen');
    assert.equal(payload.rows[0].round, 0);
  } finally { f.cleanup(); }
});

test('budgets.set/list round-trip: set, idempotent no-op, delete; loop uses tokens_turn precedence', async () => {
  const f = await fixture();
  try {
    const set = await f.request('budgets.set', { scope: 'agent', scopeId: 'agent-a', kind: 'tokens_turn', limit: 1_500_000 }, 'budgets.set');
    assert.equal(set.ok, true);
    assert.equal(set.row.limitValue, 1_500_000);

    const noop = await f.request('budgets.set', { scope: 'agent', scopeId: 'agent-a', kind: 'tokens_turn', limit: 1_500_000 }, 'budgets.set');
    assert.equal(noop.ok, true);
    const listed = await f.request('budgets.list', {}, 'budgets.list');
    assert.equal(listed.rows.length, 1, 'no duplicate row after identical set');

    // Precedence helper: explicit row wins, missing/invalid rows fall back.
    assert.equal(effectiveTurnTokenBudget(1_000_000, [{ limit_value: 1_500_000 }]), 1_500_000);
    assert.equal(effectiveTurnTokenBudget(1_000_000, []), 1_000_000);
    assert.equal(effectiveTurnTokenBudget(1_000_000, [{ limit_value: 0 }]), 1_000_000);
    assert.equal(effectiveTurnTokenBudget(1_000_000, undefined), 1_000_000);

    const daily = await f.request('budgets.set', { scope: 'project', scopeId: 'proj-1', kind: 'cost_day', limit: 2_000_000 }, 'budgets.set');
    assert.equal(daily.ok, true);
    const scopeList = await f.request('budgets.list', { scope: 'agent', scopeId: 'agent-a' }, 'budgets.list');
    assert.equal(scopeList.rows.length, 1);
    assert.equal(scopeList.rows[0].kind, 'tokens_turn');

    const removed = await f.request('budgets.set', { scope: 'agent', scopeId: 'agent-a', kind: 'tokens_turn', limit: 0 }, 'budgets.set');
    assert.equal(removed.ok, true);
    assert.equal(removed.removed, true);
    const empty = await f.request('budgets.list', { scope: 'agent', scopeId: 'agent-a' }, 'budgets.list');
    assert.equal(empty.rows.length, 0);

    const badScope = await f.request('budgets.set', { scope: 'world', scopeId: 'x', kind: 'cost_day', limit: 1 }, 'budgets.set');
    assert.equal(badScope.ok, false);
    const badKind = await f.request('budgets.set', { scope: 'agent', scopeId: 'x', kind: 'nope', limit: 1 }, 'budgets.set');
    assert.equal(badKind.ok, false);
  } finally { f.cleanup(); }
});
