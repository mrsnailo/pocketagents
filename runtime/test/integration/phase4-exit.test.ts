import test from 'node:test';
import assert from 'node:assert';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { SkillManager, parseSkillContent } from '../../src/skills/index.ts';
import { Router, SUPPORTED_API_PROVIDERS } from '../../src/router/index.ts';
import { HealthManager } from '../../src/health/index.ts';
import { createTempDb, createTestBridge, waitForFrame } from '../helpers/test-utils.ts';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const SKILLS_ROOT = resolve(REPO_ROOT, 'skills');
const RUNTIME_SRC = resolve(REPO_ROOT, 'runtime/src');
const BUNDLED_SKILLS = ['lead-gen', 'web-extractor', 'system-auditor'] as const;

const ANDROID_PKG_PATTERNS = [
  /from ['"]android\./,
  /from ['"]androidx\./,
  /from ['"]com\.android\./,
  /require\(['"]android\./,
  /import\(['"]android\./,
];

function readSkill(name: string): string {
  return readFileSync(resolve(SKILLS_ROOT, name, 'SKILL.md'), 'utf8');
}

function assertNoAndroidImports(dir: string): number {
  let scanned = 0;
  const walk = (d: string) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const full = resolve(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.ts')) {
        scanned += 1;
        const src = readFileSync(full, 'utf8');
        for (const pat of ANDROID_PKG_PATTERNS) {
          assert.ok(!pat.test(src), `Android SDK import detected in ${full}`);
        }
      }
    }
  };
  walk(dir);
  return scanned;
}

// ---------------------------------------------------------------------------
// T4.1 — Day-one bundled skills
// ---------------------------------------------------------------------------

test('T4.1 phase4 exit: bundled skills import with frontmatter, Tier 1 summaries and Tier 2 bodies', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    db.run(`INSERT INTO projects (id, name, created_at) VALUES ('p4-proj', 'Phase 4', ?)`, Date.now());
    db.run(
      `INSERT INTO agents (id, project_id, name, description, instructions, created_at, updated_at)
       VALUES ('p4-agent', 'p4-proj', 'Phase 4 Agent', 'exit verification', 'instructions', ?, ?)`,
      Date.now(),
      Date.now(),
    );

    const skills = new SkillManager(db);
    const skillIds: string[] = [];

    for (const name of BUNDLED_SKILLS) {
      const content = readSkill(name);
      const parsed = parseSkillContent(content);
      assert.ok(parsed.name, `${name}: frontmatter name missing`);
      assert.ok(parsed.description, `${name}: frontmatter description missing`);

      const frontmatter = (content.match(/^---\s*\n([\s\S]*?)\n---/) ?? [])[1] ?? '';
      assert.match(frontmatter, /^\s*version:\s*.+$/m, `${name}: version missing`);
      assert.match(frontmatter, /^\s*requiredTools:/m, `${name}: requiredTools missing`);

      const result = skills.importSkill({
        name: parsed.name || name,
        description: parsed.description || '',
        source: `skills/${name}`,
        content,
      });
      assert.equal(result.version, 1, `${name}: expected version 1`);
      assert.equal(result.enabled, false, `${name}: import must default to disabled`);
      skillIds.push(result.skillId);
      skills.attachSkill('p4-agent', result.skillId);
    }

    // Tier 1 is empty until the owner enables the imported skills.
    assert.equal(skills.getProgressiveSkills('p4-agent').length, 0);

    for (const skillId of skillIds) skills.enableSkill(skillId, true);

    const tier1 = skills.getProgressiveSkills('p4-agent');
    assert.equal(tier1.length, BUNDLED_SKILLS.length);
    for (const summary of tier1) {
      assert.ok(summary.name, 'Tier 1 summary must carry a name');
      assert.ok(summary.description, 'Tier 1 summary must carry a description');
      // Tier 1 is a compact pointer, not the full skill body.
      assert.ok(summary.description.length < readSkill(summary.name).length);
    }

    // Tier 2 loads the full SKILL.md body on demand.
    for (const skillId of skillIds) {
      const body = skills.loadSkillBody(skillId);
      assert.ok(body && body.length > 100, 'Tier 2 body must be the full SKILL.md');
      assert.match(body ?? '', /^---/, 'Tier 2 body retains the frontmatter block');
    }
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// T4.3 — 4-provider router, fallback chain, circuit breaker, half-open recovery
// ---------------------------------------------------------------------------

test('T4.3 phase4 exit: 4-provider router persists state, dispatches with fallback, trips and recovers the circuit', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    assert.deepEqual([...SUPPORTED_API_PROVIDERS], ['gemini', 'anthropic', 'groq', 'openrouter', 'opencode', 'kilo', 'nvidia']);

    const router = new Router({ db, maxFailures: 3, cooldownMs: 60_000 });
    const primary = { kind: 'api_provider' as const, provider: 'gemini', model: 'gemini-1.5-pro' };
    const fallbacks = [
      { kind: 'api_provider' as const, provider: 'anthropic', model: 'claude-3-5-sonnet' },
      { kind: 'api_provider' as const, provider: 'groq', model: 'llama-3.3-70b' },
      { kind: 'api_provider' as const, provider: 'openrouter', model: 'auto' },
    ];

    for (const route of [primary, ...fallbacks]) router.register(route);

    // router_state is created lazily on first state access (buffered in memory,
    // so flush the coalesced write before inspecting the table directly).
    const initial = router.getCircuitState('api_provider', primary.provider, primary.model);
    assert.equal(initial.failCount, 0);
    assert.equal(initial.isOpen, false);
    router.flushDirty(true);
    const rows = db.query<{ n: number }>(
      'SELECT COUNT(*) AS n FROM router_state WHERE route_kind = ?',
      'api_provider',
    );
    assert.equal(rows[0].n, 1, 'router_state row persisted for the primary route');

    // Healthy primary wins over the fallback chain.
    const healthy = router.dispatchWithFallback(primary, fallbacks);
    assert.ok('provider' in healthy);
    assert.equal(healthy.provider, 'gemini');

    // Three failures trip the circuit (3 failures -> 60s cooldown).
    for (let i = 0; i < 3; i++) {
      router.recordFailure('api_provider', primary.provider, primary.model);
    }
    const tripped = router.getCircuitState('api_provider', primary.provider, primary.model);
    assert.equal(tripped.failCount, 3);
    assert.equal(tripped.isOpen, true);
    assert.ok(tripped.cooldownUntil > Date.now(), 'cooldown_until is in the future');

    // Fallback skips the primary and automatically selects anthropic.
    const fallbackRoute = router.dispatchWithFallback(primary, fallbacks);
    assert.ok('provider' in fallbackRoute);
    assert.equal(fallbackRoute.provider, 'anthropic');
    assert.equal(fallbackRoute.model, 'claude-3-5-sonnet');

    // Half-open trial: once the cooldown elapses the primary is dispatchable again,
    // and a successful probe resets the circuit. Persist the buffered state, then
    // mutate the cooldown out-of-band and reload it into the router cache.
    router.flushDirty(true);
    db.run(
      'UPDATE router_state SET cooldown_until = ? WHERE route_kind = ? AND provider = ? AND model = ?',
      Date.now() - 1,
      'api_provider',
      primary.provider,
      primary.model,
    );
    router.invalidate('api_provider', primary.provider, primary.model);
    const halfOpen = router.getCircuitState('api_provider', primary.provider, primary.model);
    assert.equal(halfOpen.failCount, 3, 'fail_count is retained through the cooldown');
    assert.equal(halfOpen.isOpen, false, 'expired cooldown re-opens the route for a trial');

    const trial = router.dispatchWithFallback(primary, fallbacks);
    assert.ok('provider' in trial);
    assert.equal(trial.provider, 'gemini', 'half-open trial routes back to the primary');

    router.recordSuccess('api_provider', primary.provider, primary.model);
    const recovered = router.getCircuitState('api_provider', primary.provider, primary.model);
    assert.equal(recovered.failCount, 0);
    assert.equal(recovered.cooldownUntil, 0);
    assert.equal(recovered.isOpen, false);

    // All circuits open -> explicit fail-closed sentinel, never a silent wrong route.
    for (const route of [primary, ...fallbacks]) {
      for (let i = 0; i < 3; i++) router.recordFailure('api_provider', route.provider, route.model);
    }
    const exhausted = router.dispatchWithFallback(primary, fallbacks);
    assert.equal('status' in exhausted && exhausted.status, 'all_circuits_open');
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// T4.2 — Cloud portability contract
// ---------------------------------------------------------------------------

test('T4.2 phase4 exit: runtime/ has zero Android SDK imports', () => {
  const scanned = assertNoAndroidImports(RUNTIME_SRC);
  assert.ok(scanned > 0, 'expected runtime source files to scan');
});

test('T4.2 phase4 exit: host=node loopback bridge starts, migrates, handshakes and answers health', async () => {
  const { db, path: dbPath, cleanup } = createTempDb('global');
  try {
    const tables = new Set(
      db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
      ).map((r) => r.name),
    );
    for (const expected of ['skills', 'skill_versions', 'router_state', 'usage', 'budgets']) {
      assert.ok(tables.has(expected), `migration missing table: ${expected}`);
    }

    const ctx = await createTestBridge({
      token: 'phase4-exit-token',
      skillManager: new SkillManager(db),
      healthManager: new HealthManager(dbPath),
    });

    try {
      const ws = await ctx.connect();
      ws.send(JSON.stringify({ v: 1, id: 'p4-hello', type: 'hello', ts: Date.now(), payload: { resumeFromSeq: 0 } }));
      const ready = await waitForFrame(ws, (e) => e.type === 'ready');
      assert.equal(ready.payload.ok, true);
      assert.ok(typeof ready.payload.serverSeq === 'number');

      const healthFrame = waitForFrame(ws, (e) => e.type === 'health.status');
      ws.send(JSON.stringify({ v: 1, id: 'p4-health', type: 'health.query', ts: Date.now(), payload: {} }));
      const health = await healthFrame;
      assert.ok(typeof health.payload.rssBytes === 'number');
      assert.ok(typeof health.payload.heapUsedBytes === 'number');
      assert.ok(typeof health.payload.uptimeSec === 'number');
    } finally {
      ctx.stop();
    }
  } finally {
    cleanup();
  }
});
