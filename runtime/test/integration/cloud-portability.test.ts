import test from 'node:test';
import assert from 'node:assert';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { WebSocket } from 'ws';
import { SkillManager } from '../../src/skills/index.ts';
import { HealthManager } from '../../src/health/index.ts';
import { createTestBridge, createTempDb, waitForFrame } from '../helpers/test-utils.ts';

const RUNTIME_SRC = resolve(import.meta.dirname, '../../src');
const ANDROID_PKG_PATTERNS = [
  /from ['"]android\./,
  /from ['"]androidx\./,
  /from ['"]com\.android\./,
  /require\(['"]android\./,
  /import\(['"]android\./,
];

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

test('cloud portability: zero Android SDK imports in runtime/ (portability rule)', () => {
  const scanned = assertNoAndroidImports(RUNTIME_SRC);
  assert.ok(scanned > 0, 'expected runtime source files to scan');
});

test('cloud portability: host=node loopback bridge boots, runs migrations, WS handshake + health check', async () => {
  const { db, path: dbPath, cleanup } = createTempDb('global');
  try {
    // Migrations run at Db construction; verify portability schema tables exist
    const tables = db.query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
    );
    const tableNames = new Set(tables.map((r) => r.name));
    assert.ok(tableNames.has('skills'), 'skills table migrated');
    assert.ok(tableNames.has('usage'), 'usage table migrated');
    assert.ok(tableNames.has('budgets'), 'budgets table migrated');

    const skillManager = new SkillManager(db);
    const healthManager = new HealthManager(dbPath);
    const ctx = await createTestBridge({ token: 'cloud-tok', skillManager, healthManager });

    try {
      const ws = await ctx.connect();

      // Loopback WebSocket handshake: hello -> ready
      ws.send(JSON.stringify({ v: 1, id: 'h1', type: 'hello', ts: Date.now(), payload: { resumeFromSeq: 0 } }));
      const ready = await waitForFrame(ws, (e) => e.type === 'ready');
      assert.equal(ready.payload.ok, true);
      assert.ok(typeof ready.payload.serverSeq === 'number' && ready.payload.serverSeq >= 1);

      // Health check over the same loopback bridge (no Android SDK dependencies)
      const healthPromise = waitForFrame(ws, (e) => e.type === 'health.status');
      ws.send(JSON.stringify({ v: 1, id: 'hq-1', type: 'health.query', ts: Date.now(), payload: {} }));
      const health = await healthPromise;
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
