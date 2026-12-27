import test from 'node:test';
import assert from 'node:assert/strict';
import { seedBuiltInAgents } from '../../src/agents/defaults.ts';
import { createTempDb } from '../helpers/test-utils.ts';

function project(db: ReturnType<typeof createTempDb>['db']) {
  db.run('INSERT INTO projects (id, name, workspace_dir, created_at) VALUES (?, ?, ?, ?)', 'default-project', 'Default', '', 1);
}

test('Built-in agents: first boot persists approval-gated profiles without demo activity', () => {
  const f = createTempDb('global');
  try {
    project(f.db);
    assert.equal(seedBuiltInAgents(f.db, 'default-project', 123), 3);
    const agents = f.db.query<{ id: string; project_id: string; name: string; instructions: string; approval_mode: string; enabled: number; created_at: number }>('SELECT * FROM agents ORDER BY id');
    assert.deepEqual(agents.map(a => a.id), ['agent-lead-gen', 'agent-research', 'agent-reviewer']);
    assert.deepEqual(new Set(agents.map(a => a.name)), new Set(['Lead Gen', 'Research Scout', 'Code Reviewer']));
    for (const agent of agents) {
      assert.equal(agent.project_id, 'default-project');
      assert.equal(agent.approval_mode, 'ask_first');
      assert.equal(agent.enabled, 1);
      assert.equal(agent.created_at, 123);
      assert.match(agent.instructions, /approval|side effects/i);
    }
    assert.equal(f.db.query('SELECT * FROM usage').length, 0);
    assert.equal(f.db.query('SELECT * FROM approvals').length, 0);
  } finally { f.cleanup(); }
});

test('Built-in agents: subsequent boots preserve edits and deliberately removed defaults', () => {
  const f = createTempDb('global');
  try {
    project(f.db);
    seedBuiltInAgents(f.db, 'default-project', 123);
    f.db.run("UPDATE agents SET name = 'My assistant', instructions = 'My instructions', enabled = 0 WHERE id = 'agent-lead-gen'");
    f.db.run("DELETE FROM agents WHERE id = 'agent-reviewer'");
    assert.equal(seedBuiltInAgents(f.db, 'default-project', 456), 0);
    assert.equal(f.db.query('SELECT id FROM agents').length, 2);
    const saved = f.db.query<{ name: string; instructions: string; enabled: number; updated_at: number }>("SELECT * FROM agents WHERE id = 'agent-lead-gen'")[0];
    assert.equal(saved.name, 'My assistant'); assert.equal(saved.instructions, 'My instructions');
    assert.equal(saved.enabled, 0); assert.equal(saved.updated_at, 123);
  } finally { f.cleanup(); }
});

test('Built-in agents: existing custom profile prevents onboarding defaults', () => {
  const f = createTempDb('global');
  try {
    project(f.db);
    f.db.run("INSERT INTO agents (id, project_id, name, instructions, created_at, updated_at) VALUES ('custom', 'default-project', 'Custom', 'Keep me', 1, 1)");
    assert.equal(seedBuiltInAgents(f.db, 'default-project'), 0);
    assert.deepEqual(f.db.query<{ id: string }>('SELECT id FROM agents').map(a => a.id), ['custom']);
  } finally { f.cleanup(); }
});
