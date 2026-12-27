import test from 'node:test';
import assert from 'node:assert';
import { UsageManager } from '../../src/usage/index.ts';
import { createTempDb } from '../helpers/test-utils.ts';

test('UsageManager: recordEvent inserts into usage_events and rolls up to usage', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new UsageManager(db);

    mgr.recordEvent({
      ts: Date.now(),
      projectId: 'proj-1',
      agentId: 'agent-1',
      sessionId: 'session-1',
      turnId: 'turn-1',
      round: 1,
      routeKind: 'api_provider',
      provider: 'gemini',
      model: 'gemini-pro',
      purpose: 'chat',
      tokensIn: 100,
      tokensOut: 50,
      tokensCached: 10,
      tokensReasoning: 5,
      estimated: 0,
      costUsdMicros: 1000,
      free: 0,
      latencyMs: 500,
      ok: 1,
    });

    const events = db.query<{ ts: number; provider: string; tokens_in: number }>('SELECT * FROM usage_events WHERE turn_id = ?', 'turn-1');
    assert.equal(events.length, 1);
    assert.equal(events[0].provider, 'gemini');
    assert.equal(events[0].tokens_in, 100);

    const today = new Date().toISOString().slice(0, 10);
    const rollup = db.query<{ tokens_in: number }>('SELECT tokens_in FROM usage WHERE day = ? AND provider = ?', today, 'gemini');
    assert.equal(rollup.length, 1);
    assert.equal(rollup[0].tokens_in, 100);
  } finally {
    cleanup();
  }
});

test('UsageManager: getSummaryV2 returns totals, series, breakdown, budgetStatus', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new UsageManager(db);
    const now = Date.now();

    mgr.recordEvent({
      ts: now - 1000,
      projectId: 'proj-1',
      agentId: 'agent-1',
      sessionId: 'session-1',
      turnId: 'turn-1',
      round: 1,
      routeKind: 'api_provider',
      provider: 'gemini',
      model: 'gemini-pro',
      purpose: 'chat',
      tokensIn: 100,
      tokensOut: 50,
      tokensCached: 0,
      tokensReasoning: 0,
      estimated: 0,
      costUsdMicros: 1000,
      free: 0,
      latencyMs: 500,
      ok: 1,
    });

    mgr.recordEvent({
      ts: now - 2000,
      projectId: 'proj-1',
      agentId: 'agent-1',
      sessionId: 'session-1',
      turnId: 'turn-2',
      round: 1,
      routeKind: 'api_provider',
      provider: 'openai',
      model: 'gpt-4',
      purpose: 'chat',
      tokensIn: 200,
      tokensOut: 100,
      tokensCached: 0,
      tokensReasoning: 0,
      estimated: 0,
      costUsdMicros: 5000,
      free: 0,
      latencyMs: 800,
      ok: 1,
    });

    const summary = mgr.getSummaryV2({ range: '7d' });
    assert.equal(summary.totals.calls, 2);
    assert.equal(summary.totals.inputTokens, 300);
    assert.equal(summary.totals.outputTokens, 150);
    assert.equal(summary.totals.costUsd, 0.006);
    assert.ok(summary.series.length > 0);
    assert.ok(summary.breakdown.length > 0);
    assert.ok(summary.budgetStatus);
  } finally {
    cleanup();
  }
});

test('UsageManager: getSummaryV2 filters by agentId, provider, model', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new UsageManager(db);
    const now = Date.now();

    mgr.recordEvent({
      ts: now,
      projectId: 'proj-1',
      agentId: 'agent-1',
      sessionId: 'session-1',
      turnId: 'turn-1',
      round: 1,
      routeKind: 'api_provider',
      provider: 'gemini',
      model: 'gemini-pro',
      purpose: 'chat',
      tokensIn: 100,
      tokensOut: 50,
      tokensCached: 0,
      tokensReasoning: 0,
      estimated: 0,
      costUsdMicros: 1000,
      free: 0,
      latencyMs: 500,
      ok: 1,
    });

    mgr.recordEvent({
      ts: now,
      projectId: 'proj-1',
      agentId: 'agent-2',
      sessionId: 'session-2',
      turnId: 'turn-2',
      round: 1,
      routeKind: 'api_provider',
      provider: 'openai',
      model: 'gpt-4',
      purpose: 'chat',
      tokensIn: 200,
      tokensOut: 100,
      tokensCached: 0,
      tokensReasoning: 0,
      estimated: 0,
      costUsdMicros: 5000,
      free: 0,
      latencyMs: 800,
      ok: 1,
    });

    const filtered = mgr.getSummaryV2({ range: '7d', filter: { agentId: 'agent-1' } });
    assert.equal(filtered.totals.calls, 1);
    assert.equal(filtered.totals.inputTokens, 100);

    const filteredProvider = mgr.getSummaryV2({ range: '7d', filter: { provider: 'openai' } });
    assert.equal(filteredProvider.totals.calls, 1);
    assert.equal(filteredProvider.totals.inputTokens, 200);
  } finally {
    cleanup();
  }
});

test('UsageManager: queryEvents returns paged results with cursor', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new UsageManager(db);
    const now = Date.now();

    for (let i = 0; i < 5; i++) {
      mgr.recordEvent({
        ts: now - i * 1000,
        projectId: 'proj-1',
        agentId: 'agent-1',
        sessionId: 'session-1',
        turnId: `turn-${i}`,
        round: 1,
        routeKind: 'api_provider',
        provider: 'gemini',
        model: 'gemini-pro',
        purpose: 'chat',
        tokensIn: 100,
        tokensOut: 50,
        tokensCached: 0,
        tokensReasoning: 0,
        estimated: 0,
        costUsdMicros: 1000,
        free: 0,
        latencyMs: 500,
        ok: 1,
      });
    }

    const page1 = mgr.queryEvents({ limit: 2 });
    assert.equal(page1.rows.length, 2);
    assert.ok(page1.nextCursor !== null);

    const page2 = mgr.queryEvents({ cursor: page1.nextCursor, limit: 2 });
    assert.equal(page2.rows.length, 2);
    assert.ok(page2.nextCursor !== null);

    const page3 = mgr.queryEvents({ cursor: page2.nextCursor, limit: 2 });
    assert.equal(page3.rows.length, 1);
    assert.equal(page3.nextCursor, null);
  } finally {
    cleanup();
  }
});

test('UsageManager: queryTurn returns all rounds for a turn', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new UsageManager(db);
    const now = Date.now();

    mgr.recordEvent({
      ts: now,
      projectId: 'proj-1',
      agentId: 'agent-1',
      sessionId: 'session-1',
      turnId: 'turn-1',
      round: 1,
      routeKind: 'api_provider',
      provider: 'gemini',
      model: 'gemini-pro',
      purpose: 'chat',
      tokensIn: 100,
      tokensOut: 50,
      tokensCached: 0,
      tokensReasoning: 0,
      estimated: 0,
      costUsdMicros: 1000,
      free: 0,
      latencyMs: 500,
      ok: 1,
    });

    mgr.recordEvent({
      ts: now + 1000,
      projectId: 'proj-1',
      agentId: 'agent-1',
      sessionId: 'session-1',
      turnId: 'turn-1',
      round: 2,
      routeKind: 'api_provider',
      provider: 'gemini',
      model: 'gemini-pro',
      purpose: 'tool_round',
      tokensIn: 50,
      tokensOut: 25,
      tokensCached: 0,
      tokensReasoning: 0,
      estimated: 0,
      costUsdMicros: 500,
      free: 0,
      latencyMs: 300,
      ok: 1,
    });

    const result = mgr.queryTurn('turn-1');
    assert.equal(result.rows.length, 2);
    assert.equal(result.rows[0].round, 1);
    assert.equal(result.rows[1].round, 2);
    assert.equal(result.rows[0].purpose, 'chat');
    assert.equal(result.rows[1].purpose, 'tool_round');
  } finally {
    cleanup();
  }
});

test('UsageManager: freeShare and estimatedShare computed correctly', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new UsageManager(db);
    const now = Date.now();

    mgr.recordEvent({
      ts: now,
      projectId: 'proj-1',
      agentId: 'agent-1',
      sessionId: 'session-1',
      turnId: 'turn-1',
      round: 1,
      routeKind: 'api_provider',
      provider: 'opencode',
      model: 'free-model',
      purpose: 'chat',
      tokensIn: 100,
      tokensOut: 50,
      tokensCached: 0,
      tokensReasoning: 0,
      estimated: 0,
      costUsdMicros: 0,
      free: 1,
      latencyMs: 500,
      ok: 1,
    });

    mgr.recordEvent({
      ts: now,
      projectId: 'proj-1',
      agentId: 'agent-1',
      sessionId: 'session-1',
      turnId: 'turn-2',
      round: 1,
      routeKind: 'api_provider',
      provider: 'gemini',
      model: 'gemini-pro',
      purpose: 'chat',
      tokensIn: 100,
      tokensOut: 50,
      tokensCached: 0,
      tokensReasoning: 0,
      estimated: 1,
      costUsdMicros: 1000,
      free: 0,
      latencyMs: 500,
      ok: 1,
    });

    const summary = mgr.getSummaryV2({ range: '7d' });
    assert.equal(summary.freeShare, 0.5);
    assert.equal(summary.estimatedShare, 0.5);
  } finally {
    cleanup();
  }
});

test('UsageManager: groupBy model, provider, agent, purpose, hour, day', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new UsageManager(db);
    const now = Date.now();

    mgr.recordEvent({
      ts: now,
      projectId: 'proj-1',
      agentId: 'agent-1',
      sessionId: 'session-1',
      turnId: 'turn-1',
      round: 1,
      routeKind: 'api_provider',
      provider: 'gemini',
      model: 'gemini-pro',
      purpose: 'chat',
      tokensIn: 100,
      tokensOut: 50,
      tokensCached: 0,
      tokensReasoning: 0,
      estimated: 0,
      costUsdMicros: 1000,
      free: 0,
      latencyMs: 500,
      ok: 1,
    });

    const byModel = mgr.getSummaryV2({ range: '7d', groupBy: 'model' });
    assert.ok(byModel.breakdown.some(b => b.key === 'gemini-pro'));

    const byProvider = mgr.getSummaryV2({ range: '7d', groupBy: 'provider' });
    assert.ok(byProvider.breakdown.some(b => b.key === 'gemini'));

    const byAgent = mgr.getSummaryV2({ range: '7d', groupBy: 'agent' });
    assert.ok(byAgent.breakdown.some(b => b.key === 'agent-1'));

    const byPurpose = mgr.getSummaryV2({ range: '7d', groupBy: 'purpose' });
    assert.ok(byPurpose.breakdown.some(b => b.key === 'chat'));
  } finally {
    cleanup();
  }
});
test('MCP ledger events preserve route attribution and atomically map the legacy rollup route', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new UsageManager(db);
    mgr.recordEvent({ ts: Date.now(), projectId: 'p', agentId: 'a', sessionId: 's', turnId: 't', round: 0,
      routeKind: 'mcp', provider: 'tool', model: 'search', purpose: 'tool', tokensIn: 0, tokensOut: 0,
      tokensCached: 0, tokensReasoning: 0, estimated: 0, costUsdMicros: 2000, free: 0, latencyMs: 123, ok: 1 });
    assert.equal(db.query<{route_kind: string}>('SELECT route_kind FROM usage_events')[0].route_kind, 'mcp');
    const rollup = db.query<{route_kind: string; cost_usd_micros: number}>('SELECT route_kind, cost_usd_micros FROM usage')[0];
    assert.equal(rollup.route_kind, 'api_provider');
    assert.equal(rollup.cost_usd_micros, 2000);
    for (const groupBy of ['day', 'hour', 'agent', 'model', 'provider', 'purpose'] as const) {
      const summary = mgr.getSummaryV2({ range: '7d', groupBy });
      assert.equal(summary.groupBy, groupBy);
      assert.equal(summary.totals.turns, 1);
      assert.equal(summary.totals.latencyMs, 123);
    }
  } finally { cleanup(); }
});

test('today starts at local midnight and excludes earlier events', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new UsageManager(db);
    const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
    for (const ts of [midnight.getTime() - 1, midnight.getTime()]) {
      mgr.recordEvent({ ts, projectId: 'p', agentId: 'a', sessionId: 's', turnId: String(ts), round: 0,
        routeKind: 'api_provider', provider: 'p', model: 'm', purpose: 'chat', tokensIn: 1, tokensOut: 1,
        tokensCached: 0, tokensReasoning: 0, estimated: 0, costUsdMicros: 0, free: 1, latencyMs: 100, ok: 1 });
    }
    assert.equal(mgr.getSummaryV2({ range: 'today' }).totals.calls, 1);
    assert.equal(mgr.getSummaryV2({ range: '7d' }).totals.calls, 2);
    const turns = mgr.queryTurns({ range: { from: midnight.getTime(), to: Date.now() } });
    assert.equal(turns.rows.length, 1);
  } finally { cleanup(); }
});

test('empty scoped spend stays zero instead of falling back to another agent or project', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new UsageManager(db);
    mgr.recordUsage({ provider: 'p', model: 'm', purpose: 'chat', inputTokens: 1, outputTokens: 1, costUsd: 1, projectId: 'other', agentId: 'other' });
    mgr.setBudget({ scope: 'project', scopeId: 'other', kind: 'cost_day', limit: 1 });
    const own = mgr.getSummaryV2({ filter: { projectId: 'own', agentId: 'own' } }).budgetStatus;
    assert.equal(own.spendTodayUsd, 0);
    assert.equal(own.dailyLimitUsd, null);
  } finally { cleanup(); }
});


test('UsageManager: turns rejects malformed cursors without losing a valid page', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new UsageManager(db);
    for (const cursor of ['null', '', '123', '|turn', 'abc|turn', '-1|turn', '1.2|turn', '1e3|turn', '123|', '123|   ', '9007199254740992|turn']) {
      assert.throws(() => mgr.queryTurns({ cursor }), /USAGE_CURSOR_INVALID/, cursor);
    }
    assert.deepEqual(mgr.queryTurns(), { rows: [], nextCursor: null });
    assert.deepEqual(mgr.queryTurns({ cursor: '123|turn-a' }), { rows: [], nextCursor: null });
    // Generated cursors still round-trip, including turns with identical timestamps.
    for (const turnId of ['turn-a', 'turn-b', 'turn-c']) {
      mgr.recordEvent({ ts: 123, projectId: 'proj-1', agentId: 'agent-1', sessionId: 'session-1',
        turnId, round: 0, routeKind: 'api_provider', provider: 'gemini', model: 'gemini-pro',
        purpose: 'chat', tokensIn: 10, tokensOut: 5, tokensCached: 0, tokensReasoning: 0,
        estimated: 0, costUsdMicros: 0, free: 1, latencyMs: 20, ok: 1 });
    }
    const first = mgr.queryTurns({ limit: 2 });
    assert.deepEqual(first.rows.map(row => row.turnId), ['turn-c', 'turn-b']);
    assert.equal(first.nextCursor, '123|turn-b');
    const final = mgr.queryTurns({ limit: 2, cursor: first.nextCursor! });
    assert.deepEqual(final.rows.map(row => row.turnId), ['turn-a']);
    assert.equal(final.nextCursor, null);
  } finally { cleanup(); }
});
