import test from 'node:test';
import assert from 'node:assert';
import { Router } from '../../src/router/index.ts';
import { createTempDb } from '../helpers/test-utils.ts';

/**
 * Hot-path budget from the Phase 6 efficiency target: a warm router decision
 * (circuit check + quota check) must stay under 0.1 ms and touch SQLite zero times.
 */
const PER_CALL_BUDGET_MS = 0.1;

const ROUTES = [
  { provider: 'gemini', model: 'gemini-1.5-pro' },
  { provider: 'anthropic', model: 'claude-3-5-sonnet' },
  { provider: 'groq', model: 'llama-3.3-70b' },
  { provider: 'openrouter', model: 'auto' },
];

test('1,000 warm router queries stay under 0.1 ms per call with zero disk work', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const r = new Router({ db });

    // Warm the cache: one SELECT per route, no more.
    for (const route of ROUTES) {
      r.getCircuitState('api_provider', route.provider, route.model);
    }
    const warm = r.cacheStats();
    assert.equal(warm.diskReads, ROUTES.length);

    const iterations = 1000;
    const start = process.hrtime.bigint();
    for (let i = 0; i < iterations; i++) {
      const route = ROUTES[i % ROUTES.length];
      r.isHealthy('api_provider', route.provider, route.model);
      r.getCircuitState('api_provider', route.provider, route.model);
      r.getRemainingTokensToday(route.provider, route.model, 100_000);
    }
    const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
    const perCallMs = elapsedMs / (iterations * 3);

    assert.ok(
      perCallMs < PER_CALL_BUDGET_MS,
      `warm router call took ${perCallMs.toFixed(4)} ms (budget ${PER_CALL_BUDGET_MS} ms)`,
    );

    const hot = r.cacheStats();
    assert.equal(hot.diskReads, warm.diskReads, 'no reads on the warm path');
    assert.equal(hot.flushBatches, warm.flushBatches, 'no commits on the warm path');
  } finally {
    cleanup();
  }
});

test('a burst of circuit updates still produces one disk batch', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const r = new Router({ db, maxFailures: 3 });
    for (let i = 0; i < 1000; i++) {
      const route = ROUTES[i % ROUTES.length];
      r.recordTokensUsed('api_provider', route.provider, route.model, 10);
      if (i % 10 === 0) r.recordFailure('api_provider', route.provider, route.model);
      if (i % 25 === 0) r.recordSuccess('api_provider', route.provider, route.model);
    }
    assert.equal(r.cacheStats().flushBatches, 0, 'no per-update fsync while buffering');

    const written = r.flushDirty(true);
    assert.equal(written, ROUTES.length);
    assert.equal(r.cacheStats().flushBatches, 1, '1000+ updates collapse into one transaction');
  } finally {
    cleanup();
  }
});
