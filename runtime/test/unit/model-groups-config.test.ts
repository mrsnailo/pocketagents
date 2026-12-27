import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultModelGroupsConfig, validateModelGroupsConfig, modelGroupsCatalog, MODEL_GROUPS_CONFIG_KEY } from '../../src/config/model-groups.ts';
import { DbConfigManager } from '../../src/config/index.ts';
import { Router } from '../../src/router/index.ts';
import { createTempDb } from '../helpers/test-utils.ts';

function reversed() {
  const config = defaultModelGroupsConfig();
  config.groups['@fast'].order.reverse();
  return config;
}

test('Model groups config: strict schema permits only complete catalog provider permutations', () => {
  const valid = defaultModelGroupsConfig();
  assert.deepEqual(validateModelGroupsConfig(valid), valid);
  assert.deepEqual(validateModelGroupsConfig(reversed()), reversed());
  const invalid: unknown[] = [null, [], {}, { ...valid, version: 2 }, { ...valid, extra: 1 }, { version: 1, groups: { '@fast': valid.groups['@fast'] } },
    { version: 1, groups: { ...valid.groups, '@pro': valid.groups['@fast'] } }];
  for (const order of [[], ['gemini'], [...valid.groups['@fast'].order, 'gemini'], Array(6).fill('gemini'), ['unknown', ...valid.groups['@fast'].order.slice(1)], [1, ...valid.groups['@fast'].order.slice(1)]]) {
    invalid.push({ version: 1, groups: { ...valid.groups, '@fast': { order } } });
  }
  invalid.push({ version: 1, groups: { ...valid.groups, '@fast': { order: valid.groups['@fast'].order, model: 'arbitrary' } } });
  for (const input of invalid) assert.throws(() => validateModelGroupsConfig(input), /INVALID_MODEL_GROUPS_CONFIG/);
  const copy = validateModelGroupsConfig(valid);
  copy.groups['@fast'].order.reverse();
  assert.notDeepEqual(copy, valid, 'validation returns independent arrays');
});

test('Model groups config: invalid writes and rollback leave live config and history intact', () => {
  const f = createTempDb('global');
  try {
    const manager = new DbConfigManager(f.db);
    manager.setConfig(MODEL_GROUPS_CONFIG_KEY, JSON.stringify(reversed()), 'settings');
    assert.throws(() => manager.setConfig(MODEL_GROUPS_CONFIG_KEY, '{"version":1}', 'cli'), /INVALID_MODEL_GROUPS_CONFIG/);
    assert.equal(manager.getConfig(MODEL_GROUPS_CONFIG_KEY), JSON.stringify(reversed()));
    assert.equal(manager.getHistory('app_config', MODEL_GROUPS_CONFIG_KEY).length, 1);
    f.db.run(`INSERT INTO config_history (entity_type, entity_id, revision, snapshot_json, changed_by, created_at) VALUES ('app_config', ?, 2, '{}', 'legacy', 1)`, MODEL_GROUPS_CONFIG_KEY);
    assert.throws(() => manager.rollbackConfig('app_config', MODEL_GROUPS_CONFIG_KEY, 2, 'cli'), /INVALID_MODEL_GROUPS_CONFIG/);
    assert.equal(manager.getConfig(MODEL_GROUPS_CONFIG_KEY), JSON.stringify(reversed()));
    assert.equal(manager.getHistory('app_config', MODEL_GROUPS_CONFIG_KEY).length, 2);
    assert.throws(() => manager.setConfig('provider.gemini.model', '{"model":"arbitrary"}', 'settings'), /MODEL_CATALOG_MANAGED/);
    manager.setConfig('provider.gemini.model', '{}', 'settings');
  } finally { f.cleanup(); }
});

test('Model groups config: history failure rolls back the live write atomically', () => {
  const f = createTempDb('global');
  try {
    const manager = new DbConfigManager(f.db);
    const initial = JSON.stringify(defaultModelGroupsConfig());
    manager.setConfig(MODEL_GROUPS_CONFIG_KEY, initial, 'settings');
    f.db.run("CREATE TRIGGER reject_config_history BEFORE INSERT ON config_history BEGIN SELECT RAISE(ABORT, 'history unavailable'); END");
    assert.throws(() => manager.setConfig(MODEL_GROUPS_CONFIG_KEY, JSON.stringify(reversed()), 'cli'), /history unavailable/);
    assert.equal(manager.getConfig(MODEL_GROUPS_CONFIG_KEY), initial);
    assert.equal(manager.getHistory('app_config', MODEL_GROUPS_CONFIG_KEY).length, 1);
  } finally { f.cleanup(); }
});

test('Model groups config: router uses live order independently for Fast and Pro without replacing catalog models', async t => {
  const f = createTempDb('global');
  const router = new Router({ db: f.db });
  const requests: { url: string; model: string }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: unknown, init: RequestInit) => {
    requests.push({ url: String(url), model: JSON.parse(String(init.body)).model });
    return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
  });
  try {
    const manager = new DbConfigManager(f.db);
    manager.setConfig(MODEL_GROUPS_CONFIG_KEY, JSON.stringify(reversed()), 'settings');
    for (const group of ['@fast', '@reasoning']) {
      for await (const _ of router.streamWithFallback(group, [], { resolveApiKey: () => 'key' })) { /* drain */ }
    }
    assert.equal(requests[0].url.includes('openrouter'), true);
    assert.equal(requests[0].model, 'openrouter/free');
    assert.equal(requests[1].url.includes('opencode'), true);
    assert.equal(requests[1].model, 'deepseek-v4.1-flash-free');
    manager.setConfig(MODEL_GROUPS_CONFIG_KEY, JSON.stringify(defaultModelGroupsConfig()), 'cli');
    for await (const _ of router.streamWithFallback('@fast', [], { resolveApiKey: () => 'key' })) { /* drain */ }
    assert.equal(requests[2].url.includes('opencode'), true);
    const catalog = modelGroupsCatalog(reversed());
    assert.equal(catalog.groups[0].candidates[0].provider, 'opencode', 'catalog keeps reset/default order');
    assert.equal(catalog.groups[0].order[0], 'openrouter', 'effective order is explicit');
  } finally { router.close(); f.cleanup(); }
});

test('Model groups config: stale Settings revision cannot overwrite a newer CLI order', () => {
  const f = createTempDb('global');
  try {
    const settings = new DbConfigManager(f.db), cli = new DbConfigManager(f.db);
    assert.equal(settings.getRevision(MODEL_GROUPS_CONFIG_KEY), 0);
    cli.setConfig(MODEL_GROUPS_CONFIG_KEY, JSON.stringify(reversed()), 'cli');
    assert.throws(() => settings.setConfig(MODEL_GROUPS_CONFIG_KEY, JSON.stringify(defaultModelGroupsConfig()), 'settings', 0), /CONFIG_REVISION_CONFLICT/);
    assert.equal(settings.getConfig(MODEL_GROUPS_CONFIG_KEY), JSON.stringify(reversed()));
    assert.equal(settings.getHistory('app_config', MODEL_GROUPS_CONFIG_KEY).length, 1);
    assert.equal(settings.setConfig(MODEL_GROUPS_CONFIG_KEY, JSON.stringify(defaultModelGroupsConfig()), 'settings', 1), 2);
  } finally { f.cleanup(); }
});
