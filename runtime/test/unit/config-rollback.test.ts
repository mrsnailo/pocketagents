import test from 'node:test';
import assert from 'node:assert';
import { DbConfigManager } from '../../src/config/index.ts';
import { createTempDb } from '../helpers/test-utils.ts';

function seedProjectAndAgent(db: any): { projectId: string; agentId: string } {
  const now = Date.now();
  db.run(`INSERT OR IGNORE INTO projects (id, name, created_at) VALUES ('proj-cfg', 'Config Project', ?)`, now);
  const projectId = 'proj-cfg';
  const agentId = 'agent-cfg-1';
  db.run(
    `INSERT INTO agents (id, project_id, name, description, instructions, config_json, created_at, updated_at)
     VALUES (?, ?, 'Config Agent', 'Desc', 'instructions', '{}', ?, ?)`,
    agentId, projectId, now, now,
  );
  return { projectId, agentId };
}

test('ConfigManager: setConfig then getConfig round-trips', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new DbConfigManager(db);
    const rev = mgr.setConfig('gateway.daily_cap_usd', '5000000', 'cli');
    assert.equal(rev, 1);
    assert.equal(mgr.getConfig('gateway.daily_cap_usd'), '5000000');
    assert.equal(mgr.getConfig('nonexistent.key'), null);
  } finally {
    cleanup();
  }
});

test('ConfigManager: multiple setConfigs create history revisions', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new DbConfigManager(db);
    mgr.setConfig('k1', 'v1', 'cli');
    mgr.setConfig('k1', 'v2', 'cli');
    mgr.setConfig('k1', 'v3', 'cli');

    const history = mgr.getHistory('app_config', 'k1');
    assert.equal(history.length, 3);
    assert.equal(history[0].revision, 1);
    assert.equal(history[0].snapshot_json, 'v1');
    assert.equal(history[1].revision, 2);
    assert.equal(history[1].snapshot_json, 'v2');
    assert.equal(history[2].revision, 3);
    assert.equal(history[2].snapshot_json, 'v3');
    assert.equal(mgr.getConfig('k1'), 'v3');
  } finally {
    cleanup();
  }
});

test('ConfigManager: getHistory for unknown entity returns empty', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new DbConfigManager(db);
    assert.deepEqual(mgr.getHistory('app_config', 'does-not-exist'), []);
    assert.deepEqual(mgr.getHistory('agent', 'no-agent'), []);
  } finally {
    cleanup();
  }
});

test('ConfigManager: rollbackConfig restores a prior snapshot', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new DbConfigManager(db);
    mgr.setConfig('k1', 'v1', 'cli');
    mgr.setConfig('k1', 'v2', 'cli');
    mgr.setConfig('k1', 'v3', 'cli');

    assert.equal(mgr.getConfig('k1'), 'v3');

    const restored = mgr.rollbackConfig('app_config', 'k1', 1, 'cli');
    assert.equal(restored.revision, 4); // new head revision after rollback
    assert.equal(restored.snapshot_json, 'v1');
    assert.equal(mgr.getConfig('k1'), 'v1'); // live value restored

    // History now has a new entry for the rollback
    const history = mgr.getHistory('app_config', 'k1');
    assert.equal(history.length, 4);
    assert.equal(history[3].revision, 4);
    assert.equal(history[3].snapshot_json, 'v1');
    assert.equal(history[3].changed_by, 'cli');
  } finally {
    cleanup();
  }
});

test('ConfigManager: rollbackConfig to latest revision is idempotent-ish', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new DbConfigManager(db);
    mgr.setConfig('k1', 'v1', 'cli');
    mgr.setConfig('k1', 'v2', 'cli');

    const restored = mgr.rollbackConfig('app_config', 'k1', 2, 'cli');
    assert.equal(restored.snapshot_json, 'v2');
    assert.equal(mgr.getConfig('k1'), 'v2');
  } finally {
    cleanup();
  }
});

test('ConfigManager: rollbackConfig throws CONFIG_HISTORY_NOT_FOUND for missing revision', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new DbConfigManager(db);
    mgr.setConfig('k1', 'v1', 'cli');

    assert.throws(
      () => mgr.rollbackConfig('app_config', 'k1', 99, 'cli'),
      /CONFIG_HISTORY_NOT_FOUND/,
    );
    assert.throws(
      () => mgr.rollbackConfig('agent', 'no-agent', 1, 'cli'),
      /CONFIG_HISTORY_NOT_FOUND/,
    );
    // Value unchanged after failed rollback
    assert.equal(mgr.getConfig('k1'), 'v1');
  } finally {
    cleanup();
  }
});

test('ConfigManager: rollbackConfig applies to agent config_json', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const { agentId } = seedProjectAndAgent(db);
    const mgr = new DbConfigManager(db);

    // Record initial agent config history (simulating a prior mutation)
    mgr.recordHistory('agent', agentId, '{"temperature":0.7}', 'cli', 1);
    mgr.recordHistory('agent', agentId, '{"temperature":0.9}', 'cli', 2);

    // Directly set agent config to v2 equivalent via app_config path won't touch agents table;
    // instead manually set agents.config_json then rollback
    db.run(`UPDATE agents SET config_json = '{"temperature":0.9}' WHERE id = ?`, agentId);

    const restored = mgr.rollbackConfig('agent', agentId, 1, 'cli');
    assert.equal(restored.snapshot_json, '{"temperature":0.7}');

    const rows = db.query(`SELECT config_json FROM agents WHERE id = ?`, agentId);
    assert.equal(rows[0].config_json, '{"temperature":0.7}');
  } finally {
    cleanup();
  }
});
