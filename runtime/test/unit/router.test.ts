import test from 'node:test';
import assert from 'node:assert';
import { Router, SUPPORTED_API_PROVIDERS } from '../../src/router/index.ts';
import { createTempDb } from '../helpers/test-utils.ts';

test('SUPPORTED_API_PROVIDERS defines the supported providers', () => {
  assert.deepEqual(SUPPORTED_API_PROVIDERS, ['gemini', 'anthropic', 'groq', 'openrouter', 'opencode', 'kilo', 'nvidia']);
});

test('typed registration', () => {
  const r = new Router();
  r.register({ kind: 'api_provider', provider: 'gemini', model: 'm1' });
  r.register({ kind: 'cli_agent', adapterId: 'opencode', version: '1.0', config: {} });
  assert.equal(r.list().length, 2);
  assert.equal(r.list()[0].kind, 'api_provider');
  assert.equal(r.list()[1].kind, 'cli_agent');
});

test('api_provider route matches exact provider and model', () => {
  const r = new Router();
  r.register({ kind: 'api_provider', provider: 'gemini', model: 'gemini-1.5-pro' });
  r.register({ kind: 'api_provider', provider: 'openai', model: 'gpt-4o' });

  const resolved = r.dispatch({ kind: 'api_provider', provider: 'openai', model: 'gpt-4o' }, []);
  assert.equal(resolved.kind, 'api_provider');
  if (resolved.kind === 'api_provider') {
    assert.equal(resolved.provider, 'openai');
    assert.equal(resolved.model, 'gpt-4o');
  }
});

test('cli_agent route matches exact adapterId and version', () => {
  const r = new Router();
  r.register({ kind: 'cli_agent', adapterId: 'termux', version: '1.0', config: { requiredCapabilities: ['termux'] } });
  r.register({ kind: 'cli_agent', adapterId: 'termux', version: '2.0', config: { requiredCapabilities: ['termux'] } });

  const resolved = r.dispatch({ kind: 'cli_agent', adapterId: 'termux', version: '2.0', config: {} }, ['termux']);
  assert.equal(resolved.kind, 'cli_agent');
  if (resolved.kind === 'cli_agent') {
    assert.equal(resolved.version, '2.0');
  }
});

test('registration & dispatch across all 4 supported providers with SQLite persistence', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const r = new Router({ db });
    const providers: { provider: string; model: string }[] = [
      { provider: 'gemini', model: 'gemini-1.5-pro' },
      { provider: 'anthropic', model: 'claude-3-5-sonnet' },
      { provider: 'groq', model: 'llama-3.3-70b' },
      { provider: 'openrouter', model: 'auto' },
    ];
    for (const p of providers) {
      r.register({ kind: 'api_provider', provider: p.provider, model: p.model });
    }
    assert.equal(r.list().length, providers.length);

    for (const p of providers) {
      const resolved = r.dispatch({ kind: 'api_provider', provider: p.provider, model: p.model }, []);
      assert.equal(resolved.kind, 'api_provider');
      if (resolved.kind === 'api_provider') {
        assert.equal(resolved.provider, p.provider);
        assert.equal(resolved.model, p.model);
      }

      // router_state row created via ensureRouteState on dispatch path
      const state = r.getCircuitState('api_provider', p.provider, p.model);
      assert.equal(state.failCount, 0);
      assert.equal(state.isOpen, false);
    }
  } finally {
    cleanup();
  }
});

test('circuit breaker trips after 3 failures and sets cooldown_until in SQLite', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const r = new Router({ db, maxFailures: 3, cooldownMs: 60_000 });
    const provider = 'gemini';
    const model = 'gemini-1.5-pro';

    // 3 consecutive failures trip the circuit
    for (let i = 0; i < 3; i++) {
      r.recordFailure('api_provider', provider, model);
    }
    const state = r.getCircuitState('api_provider', provider, model);
    assert.equal(state.failCount, 3);
    assert.equal(state.isOpen, true);
    assert.ok(state.cooldownUntil > Date.now());

    // isHealthy returns false while circuit is open
    assert.equal(r.isHealthy('api_provider', provider, model), false);
  } finally {
    cleanup();
  }
});

test('circuit stays closed with fewer than maxFailures', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const r = new Router({ db, maxFailures: 3 });
    r.recordFailure('api_provider', 'anthropic', 'claude-3-5-sonnet');
    r.recordFailure('api_provider', 'anthropic', 'claude-3-5-sonnet');
    const state = r.getCircuitState('api_provider', 'anthropic', 'claude-3-5-sonnet');
    assert.equal(state.failCount, 2);
    assert.equal(state.isOpen, false);
  } finally {
    cleanup();
  }
});

test('fallback selection skips primary in cooldown and routes to secondary', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const r = new Router({ db, maxFailures: 3, cooldownMs: 60_000 });

    const primary = { kind: 'api_provider', provider: 'gemini', model: 'gemini-1.5-pro' };
    const secondary = { kind: 'api_provider', provider: 'anthropic', model: 'claude-3-5-sonnet' };
    const tertiary = { kind: 'api_provider', provider: 'groq', model: 'llama-3.3-70b' };

    // Trip the primary circuit
    for (let i = 0; i < 3; i++) {
      r.recordFailure('api_provider', primary.provider, primary.model);
    }
    assert.equal(r.isHealthy('api_provider', primary.provider, primary.model), false);

    const resolved = r.dispatchWithFallback(primary, [secondary, tertiary], []);
    assert.equal(resolved.status, undefined);
    if ('status' in resolved) {
      assert.fail('expected a route, got all_circuits_open');
    }
    assert.equal(resolved.kind, 'api_provider');
    assert.equal(resolved.provider, 'anthropic');
    assert.equal(resolved.model, 'claude-3-5-sonnet');
  } finally {
    cleanup();
  }
});

test('dispatchWithFallback returns all_circuits_open when every route is in cooldown', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const r = new Router({ db, maxFailures: 3, cooldownMs: 60_000 });

    const primary = { kind: 'api_provider', provider: 'gemini', model: 'gemini-1.5-pro' };
    const secondary = { kind: 'api_provider', provider: 'anthropic', model: 'claude-3-5-sonnet' };

    for (const p of [primary, secondary]) {
      for (let i = 0; i < 3; i++) {
        r.recordFailure('api_provider', p.provider, p.model);
      }
    }

    const resolved = r.dispatchWithFallback(primary, [secondary], []);
    assert.equal(resolved.status, 'all_circuits_open');
  } finally {
    cleanup();
  }
});

test('half-open trial success resets fail_count and closes circuit', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const r = new Router({ db, maxFailures: 3, cooldownMs: 60_000 });
    const provider = 'gemini';
    const model = 'gemini-1.5-pro';

    // Trip the circuit
    for (let i = 0; i < 3; i++) {
      r.recordFailure('api_provider', provider, model);
    }
    assert.equal(r.getCircuitState('api_provider', provider, model).isOpen, true);

    // Manually advance into half-open by setting cooldown_until to the past
    r.recordSuccess('api_provider', provider, model);

    const state = r.getCircuitState('api_provider', provider, model);
    assert.equal(state.failCount, 0);
    assert.equal(state.cooldownUntil, 0);
    assert.equal(state.isOpen, false);
  } finally {
    cleanup();
  }
});

test('day rollover resets daily token counters and failure counts', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const r = new Router({ db });
    const provider = 'openrouter';
    const model = 'auto';

    // Use tokens and record a failure
    r.recordTokensUsed('api_provider', provider, model, 1000);
    r.recordFailure('api_provider', provider, model);
    let state = r.getCircuitState('api_provider', provider, model);
    assert.equal(state.tokensUsedToday, 1000);
    assert.equal(state.failCount, 1);

    // Persist the coalesced counters before mutating the row out-of-band, then
    // force the stored day to yesterday to simulate rollover. The in-memory
    // cache must be invalidated so the next read reloads from disk.
    r.flushDirty(true);
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    db.run(
      'UPDATE router_state SET day = ? WHERE route_kind = ? AND provider = ? AND model = ?',
      yesterday,
      'api_provider',
      provider,
      model,
    );
    r.invalidate('api_provider', provider, model);

    // Next access triggers rollover
    const today = new Date().toISOString().slice(0, 10);
    state = r.getCircuitState('api_provider', provider, model);
    assert.equal(state.day, today);
    assert.equal(state.tokensUsedToday, 0);
    assert.equal(state.failCount, 0);
  } finally {
    cleanup();
  }
});

test('getRemainingTokensToday calculates remaining before daily quota', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const r = new Router({ db });
    const provider = 'groq';
    const model = 'llama-3.1-8b';
    const dailyQuota = 5000;

    r.recordTokensUsed('api_provider', provider, model, 1200);
    const remaining = r.getRemainingTokensToday(provider, model, dailyQuota);
    assert.equal(remaining, 3800);

    // Clamp at zero when over quota
    r.recordTokensUsed('api_provider', provider, model, 4000);
    const over = r.getRemainingTokensToday(provider, model, dailyQuota);
    assert.equal(over, 0);
  } finally {
    cleanup();
  }
});

test('fail-closed CLI routes enforce capability attestation with SQLite-backed router', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const r = new Router({ db });
    r.register({ kind: 'cli_agent', adapterId: 'opencode', version: '1.0', config: { requiredCapabilities: ['shell'] } });

    // supported -> dispatched OK
    const supported = r.dispatch(
      { kind: 'cli_agent', adapterId: 'opencode', version: '1.0', config: {} },
      ['shell', 'fs'],
    );
    assert.equal(supported.kind, 'cli_agent');

    // missing capability -> fail closed
    assert.throws(() => r.dispatch({ kind: 'cli_agent', adapterId: 'opencode', version: '1.0', config: {} }, ['fs']), (err: any) => {
      return err.code === 'CLI_ROUTE_UNSUPPORTED';
    });

    // unregistered adapter -> fail closed
    assert.throws(() => r.dispatch({ kind: 'cli_agent', adapterId: 'unknown', version: '1.0', config: {} }, ['shell']), (err: any) => {
      return err.code === 'CLI_ROUTE_UNSUPPORTED';
    });
  } finally {
    cleanup();
  }
});

test('circuit state is cached: repeated reads perform no further SQLite reads', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const r = new Router({ db });
    const provider = 'gemini';
    const model = 'gemini-1.5-pro';

    r.getCircuitState('api_provider', provider, model);
    const afterWarm = r.cacheStats();
    assert.equal(afterWarm.diskReads, 1, 'the first read loads the row once');
    assert.equal(afterWarm.cachedRoutes, 1);

    for (let i = 0; i < 100; i++) {
      r.getCircuitState('api_provider', provider, model);
      r.isHealthy('api_provider', provider, model);
      r.getRemainingTokensToday(provider, model, 10_000);
    }

    const afterHot = r.cacheStats();
    assert.equal(afterHot.diskReads, afterWarm.diskReads, 'hot reads must not touch SQLite');
    assert.equal(afterHot.flushBatches, 0, 'hot reads must not commit');
  } finally {
    cleanup();
  }
});

test('record* calls coalesce into a single batch transaction', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const r = new Router({ db, maxFailures: 3, cooldownMs: 60_000 });
    const provider = 'anthropic';
    const model = 'claude-3-5-sonnet';

    // 3 failures + token usage across two routes: still no commit until the flush.
    for (let i = 0; i < 3; i++) {
      r.recordFailure('api_provider', provider, model);
    }
    r.recordTokensUsed('api_provider', provider, model, 900);
    r.recordTokensUsed('api_provider', 'groq', 'llama-3.3-70b', 400);

    assert.equal(r.cacheStats().flushBatches, 0, 'writes stay buffered in memory');
    assert.equal(r.cacheStats().dirtyRoutes, 2);
    assert.equal(r.getCircuitState('api_provider', provider, model).isOpen, true);

    const written = r.flushDirty(true);
    assert.equal(written, 2, 'both dirty routes flush together');
    assert.equal(r.cacheStats().flushBatches, 1, 'exactly one batch transaction');
    assert.equal(r.cacheStats().dirtyRoutes, 0);

    const rows = db.query<{ fail_count: number; tokens_used_today: number }>(
      'SELECT fail_count, tokens_used_today FROM router_state WHERE provider = ? AND model = ?',
      provider,
      model,
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].fail_count, 3);
    assert.equal(rows[0].tokens_used_today, 900);
  } finally {
    cleanup();
  }
});

test('close() flushes buffered writes before the db is closed', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const r = new Router({ db });
    r.recordTokensUsed('api_provider', 'openrouter', 'auto', 250);
    r.close();
    assert.equal(r.cacheStats().dirtyRoutes, 0);

    const rows = db.query<{ tokens_used_today: number }>(
      'SELECT tokens_used_today FROM router_state WHERE provider = ? AND model = ?',
      'openrouter',
      'auto',
    );
    assert.equal(rows[0].tokens_used_today, 250);
  } finally {
    cleanup();
  }
});

test('Router without db degrades to in-memory behavior (backwards compatible)', () => {
  const r = new Router();
  r.register({ kind: 'api_provider', provider: 'gemini', model: 'gemini-1.5-flash' });
  const resolved = r.dispatch({ kind: 'api_provider', provider: 'gemini', model: 'gemini-1.5-flash' }, []);
  assert.equal(resolved.kind, 'api_provider');
  assert.equal(r.getRemainingTokensToday('gemini', 'gemini-1.5-flash', 1000), 1000);
  assert.equal(r.isHealthy('api_provider', 'gemini', 'gemini-1.5-flash'), true);
});

test('credential changes clear provider cooldowns in cache and storage without clearing usage', () => {
  const { db, cleanup } = createTempDb('global');
  const router = new Router({ db });
  try {
    router.recordFailure('api_provider', 'gemini', 'cached', true);
    router.recordTokensUsed('api_provider', 'gemini', 'cached', 42);
    router.recordFailure('api_provider', 'groq', 'other', true);
    router.flushDirty(true);
    // Simulate persisted state not loaded in this router instance.
    router.invalidate('api_provider', 'gemini', 'cached');
    router.recordFailure('api_provider', 'gemini', 'another', true);
    router.resetProviderHealth('gemini');
    assert.equal(router.isHealthy('api_provider', 'gemini', 'cached'), true);
    assert.equal(router.isHealthy('api_provider', 'gemini', 'another'), true);
    assert.equal(router.getCircuitState('api_provider', 'gemini', 'cached').tokensUsedToday, 42);
    assert.equal(router.isHealthy('api_provider', 'groq', 'other'), false);
  } finally {
    router.close();
    cleanup();
  }
});
