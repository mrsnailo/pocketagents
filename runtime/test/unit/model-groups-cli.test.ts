import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { runModelGroupsCli, readModelGroupsConfigFile } from '../../src/cli/model-groups.ts';
import { defaultModelGroupsConfig, MODEL_GROUPS_CONFIG_KEY } from '../../src/config/model-groups.ts';
import { DbConfigManager } from '../../src/config/index.ts';
import { Db } from '../../src/db/index.ts';
import { findMigrationsDir } from '../../src/db/migrations-dir.ts';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'pa-model-cli-'));
  const dataDir = join(dir, 'data');
  const file = join(dir, 'config.json');
  let stdout = '', stderr = '';
  return {
    dir, dataDir, file,
    run: (args: string[]) => {
      stdout = ''; stderr = '';
      const code = runModelGroupsCli(args, { dataDir, stdout: (s) => { stdout += s; }, stderr: (s) => { stderr += s; } });
      return { code, stdout, stderr };
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('model group CLI validates without creating persistence and rejects unknown model/key fields', () => {
  const f = fixture();
  try {
    writeFileSync(f.file, JSON.stringify(defaultModelGroupsConfig()));
    assert.equal(f.run(['validate', f.file]).code, 0);
    assert.equal(existsSync(f.dataDir), false);
    writeFileSync(f.file, JSON.stringify({ ...defaultModelGroupsConfig(), apiKey: 'forbidden' }));
    const result = f.run(['import', f.file]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /INVALID_MODEL_GROUPS_CONFIG/);
    assert.doesNotMatch(result.stderr, /forbidden/);
    assert.equal(existsSync(f.dataDir), false);
  } finally { f.cleanup(); }
});

test('model group CLI imports, reorders one group, and exports the same DB config used by Settings', () => {
  const f = fixture();
  try {
    const initial = defaultModelGroupsConfig();
    writeFileSync(f.file, JSON.stringify(initial));
    assert.equal(f.run(['import', f.file]).code, 0);
    assert.equal(f.run(['import', f.file]).code, 0); // Same document must not create another revision.
    const providers = [...initial.groups['@fast'].order].reverse();
    assert.equal(f.run(['order', 'fast', '--providers', providers.join(',')]).code, 0);
    const shown = JSON.parse(f.run(['show']).stdout);
    assert.deepEqual(shown.groups['@fast'].order, providers);
    assert.deepEqual(shown.groups['@reasoning'], initial.groups['@reasoning']);
    assert.equal(f.run(['export', f.file]).code, 0);
    assert.deepEqual(readModelGroupsConfigFile(f.file), shown);
    const db = new Db({ path: join(f.dataDir, 'global.db'), migrationsDir: findMigrationsDir('global') });
    try {
      const manager = new DbConfigManager(db);
      assert.deepEqual(JSON.parse(manager.getConfig(MODEL_GROUPS_CONFIG_KEY)!), shown);
      assert.equal(manager.getHistory('app_config', MODEL_GROUPS_CONFIG_KEY).length, 2);
    } finally { db.close(); }
  } finally { f.cleanup(); }
});

test('model group CLI invalid orders preserve config and history', () => {
  const f = fixture();
  try {
    writeFileSync(f.file, JSON.stringify(defaultModelGroupsConfig()));
    assert.equal(f.run(['import', f.file]).code, 0);
    const before = f.run(['show']).stdout;
    for (const order of ['opencode,opencode,gemini,nvidia,groq,openrouter', 'kilo,groq', 'opencode,kilo,gemini,nvidia,groq,custom-model']) {
      assert.equal(f.run(['order', 'pro', '--providers', order]).code, 1);
      assert.equal(f.run(['show']).stdout, before);
    }
    const db = new Db({ path: join(f.dataDir, 'global.db'), migrationsDir: findMigrationsDir('global') });
    try { assert.equal(new DbConfigManager(db).getHistory('app_config', MODEL_GROUPS_CONFIG_KEY).length, 1); }
    finally { db.close(); }
  } finally { f.cleanup(); }
});

test('model group CLI fresh show/catalog use defaults without creating DB', () => {
  const f = fixture();
  try {
    assert.deepEqual(JSON.parse(f.run(['show']).stdout), defaultModelGroupsConfig());
    const catalog = JSON.parse(f.run(['catalog']).stdout);
    assert.equal(catalog.groups.length, 2);
    assert.equal(catalog.groups[0].candidates.length, 6);
    assert.equal(existsSync(f.dataDir), false);
  } finally { f.cleanup(); }
});

test('model group CLI rejects malformed JSON, oversized files and malformed command arguments', () => {
  const f = fixture();
  try {
    writeFileSync(f.file, '{bad');
    assert.equal(f.run(['validate', f.file]).code, 1);
    writeFileSync(f.file, ' '.repeat(16_385));
    assert.match(f.run(['validate', f.file]).stderr, /TOO_LARGE/);
    for (const args of [['order', 'unknown', '--providers', 'groq'], ['show', '--providers', 'groq'], ['show', '--data-dir'], ['import'], ['delete'], ['show', 'extra']]) {
      assert.equal(f.run(args).code, 1);
    }
    assert.equal(existsSync(f.dataDir), false);
  } finally { f.cleanup(); }
});

test('runtime entry config dispatch needs no bridge token and does not start a listener', () => {
  const f = fixture();
  try {
    const env = { ...process.env };
    delete env.BRIDGE_TOKEN;
    delete env.POCKETAGENTS_CONFIG;
    const result = spawnSync(process.execPath, ['--import', 'tsx', resolve('src/index.ts'), 'config', 'model-groups', 'show', '--data-dir', f.dataDir], { env, encoding: 'utf8', timeout: 10_000 });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), defaultModelGroupsConfig());
    assert.equal(existsSync(f.dataDir), false);
  } finally { f.cleanup(); }
});

test('invalid startup config fails before any database changes or bridge startup', () => {
  const f = fixture();
  try {
    writeFileSync(f.file, JSON.stringify({ version: 999 }));
    const result = spawnSync(process.execPath, ['--import', 'tsx', resolve('src/index.ts')], {
      env: { ...process.env, POCKETAGENTS_CONFIG: f.file, BRIDGE_TOKEN: 'test-only-token', DATA_DIR: f.dataDir }, encoding: 'utf8', timeout: 10_000,
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /INVALID_MODEL_GROUPS_CONFIG/);
    assert.equal(existsSync(f.dataDir), false);
  } finally { f.cleanup(); }
});


test('valid startup file persists before bridge startup and is available to later CLI commands', async () => {
  const f = fixture();
  const config = defaultModelGroupsConfig();
  config.groups['@reasoning'].order.reverse();
  writeFileSync(f.file, JSON.stringify(config));
  const child = spawn(process.execPath, ['--import', 'tsx', resolve('src/index.ts')], {
    env: { ...process.env, POCKETAGENTS_CONFIG: f.file, BRIDGE_TOKEN: 'test-only-token', BRIDGE_PORT: '0',
      DATA_DIR: f.dataDir, WORKSPACE_ROOT: f.dir }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    await new Promise<void>((resolveStarted, reject) => {
      let stderr = '';
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Runtime startup timed out')); }, 10_000);
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
      child.stdout.on('data', (chunk: Buffer) => {
        if (chunk.toString().includes('PocketAgents runtime started')) { clearTimeout(timer); resolveStarted(); }
      });
      child.once('error', (error) => { clearTimeout(timer); reject(error); });
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Runtime exited early ${code}: ${stderr}`)); });
    });
    assert.deepEqual(JSON.parse(f.run(['show']).stdout), config);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
      child.kill('SIGTERM');
      await exited;
    }
    f.cleanup();
  }
});
