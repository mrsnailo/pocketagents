import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgent, deleteAgent, DEFAULT_AGENT_INSTRUCTIONS } from '../../src/agents/manage.ts';
import { seedBuiltInAgents } from '../../src/agents/defaults.ts';
import { createTempDb } from '../helpers/test-utils.ts';

const PROJECT = 'p1';

function fixture() {
  const global = createTempDb('global');
  const project = createTempDb('project');
  global.db.run('INSERT INTO projects (id, name, workspace_dir, created_at) VALUES (?, ?, ?, ?)', PROJECT, 'P1', '', 1);
  global.db.run('INSERT INTO projects (id, name, workspace_dir, created_at) VALUES (?, ?, ?, ?)', 'p2', 'P2', '', 1);
  return { global: global.db, project: project.db, cleanup() { global.cleanup(); project.cleanup(); } };
}

test('createAgent: trims, applies safe defaults and returns the stored profile', () => {
  const f = fixture();
  try {
    const result = createAgent(f.global, PROJECT, { name: '  Inbox Triage  ' }, 42);
    assert.ok(result.ok);
    const { agent } = result;
    assert.match(agent.id, /^agent-[0-9a-f-]{36}$/);
    assert.equal(agent.name, 'Inbox Triage');
    assert.equal(agent.description, '');
    assert.equal(agent.instructions, DEFAULT_AGENT_INSTRUCTIONS);
    assert.equal(agent.approvalMode, 'ask_first');
    assert.equal(agent.enabled, true);
    assert.equal(agent.createdAt, 42);
    assert.deepEqual(JSON.parse(agent.configJson), { modelGroup: '@fast' });
    const row = f.global.query<{ project_id: string }>('SELECT project_id FROM agents WHERE id = ?', agent.id)[0];
    assert.equal(row.project_id, PROJECT);
  } finally { f.cleanup(); }
});

test('createAgent: canonicalizes model group, merges avatar and keeps unrelated config', () => {
  const f = fixture();
  try {
    const result = createAgent(f.global, PROJECT, {
      name: 'Writer', description: ' Drafts posts ', instructions: ' Be brief. ', modelGroup: 'Pro',
      avatar: { style: 'shapes', seed: 'abc' }, approvalMode: 'plan_only',
      configJson: JSON.stringify({ modelGroup: '@fast', custom: 1, model: { provider: 'opencode', model: 'm-1' } }),
    });
    assert.ok(result.ok);
    assert.equal(result.agent.description, 'Drafts posts');
    assert.equal(result.agent.instructions, 'Be brief.');
    assert.equal(result.agent.approvalMode, 'plan_only');
    assert.deepEqual(JSON.parse(result.agent.configJson), {
      modelGroup: '@reasoning', custom: 1, model: { provider: 'opencode', model: 'm-1' }, avatarStyle: 'shapes', avatarSeed: 'abc',
    });
  } finally { f.cleanup(); }
});

test('createAgent: rejects invalid input without writing', () => {
  const f = fixture();
  try {
    createAgent(f.global, PROJECT, { name: 'Scout' });
    const cases: [Parameters<typeof createAgent>[2], string, string?][] = [
      [{ name: '   ' }, 'NAME_REQUIRED'],
      [{ name: 'x'.repeat(41) }, 'NAME_TOO_LONG'],
      [{ name: ' sCoUt ' }, 'NAME_TAKEN'],
      [{ name: 'Ok', description: 'd'.repeat(201) }, 'DESCRIPTION_TOO_LONG'],
      [{ name: 'Ok', instructions: 'i'.repeat(20_001) }, 'INSTRUCTIONS_TOO_LONG'],
      [{ name: 'Ok', modelGroup: '@unknown' }, 'INVALID_AGENT_CONFIG'],
      [{ name: 'Ok', configJson: '[]' }, 'INVALID_AGENT_CONFIG'],
      [{ name: 'Ok', configJson: 'nope' }, 'INVALID_AGENT_CONFIG'],
      [{ name: 'Ok', configJson: JSON.stringify({ model: { provider: 'nope', model: 'x' } }) }, 'INVALID_AGENT_CONFIG'],
      [{ name: 'Ok', avatar: { style: '' } }, 'INVALID_AGENT_CONFIG'],
      [{ name: 'Ok', approvalMode: 'yolo' as never }, 'INVALID_APPROVAL_MODE'],
      [{ name: 'Ok' }, 'PROJECT_NOT_FOUND', 'missing-project'],
    ];
    for (const [input, reason, project] of cases) {
      const result = createAgent(f.global, project ?? PROJECT, input);
      assert.deepEqual(result, { ok: false, reason }, JSON.stringify(input).slice(0, 80));
    }
    assert.equal(f.global.query('SELECT id FROM agents').length, 1);
    // 40 characters (code points) is allowed; uniqueness is per project.
    assert.ok(createAgent(f.global, PROJECT, { name: '🤖'.repeat(40) }).ok);
    assert.ok(createAgent(f.global, 'p2', { name: 'Scout' }).ok);
  } finally { f.cleanup(); }
});

test('deleteAgent: removes sessions, messages, schedules and grants; keeps audit tasks; refuses the last agent', () => {
  const f = fixture();
  try {
    seedBuiltInAgents(f.global, PROJECT);
    const now = Date.now();
    for (const [session, agent] of [['s-lead', 'agent-lead-gen'], ['s-lead-2', 'agent-lead-gen'], ['s-scout', 'agent-research']]) {
      f.project.run('INSERT INTO sessions (id, project_id, agent_id, started_at, last_message_at) VALUES (?, ?, ?, ?, ?)', session, PROJECT, agent, now, now);
      f.project.run('INSERT INTO messages (id, session_id, role, content, ts, seq) VALUES (?, ?, ?, ?, ?, ?)', `m-${session}`, session, 'user', 'hi', now, 1);
    }
    f.project.run("INSERT INTO messages (id, session_id, role, content, ts, seq, reply_to) VALUES ('m-reply', 's-lead', 'assistant', 'yo', ?, 2, 'm-s-lead')", now);
    f.project.run("INSERT INTO schedules (id, project_id, agent_id, next_run, created_at) VALUES ('sch', ?, 'agent-lead-gen', ?, ?)", PROJECT, now, now);
    f.project.run("INSERT INTO handoffs (agent_id, summary, written_at) VALUES ('agent-lead-gen', 'x', ?)", now);
    f.global.run("INSERT INTO skills (id, name, description, source, created_at) VALUES ('sk', 'sk', 'd', 'local', 1)");
    f.global.run("INSERT INTO agent_skills (agent_id, skill_id) VALUES ('agent-lead-gen', 'sk')");
    f.project.run("INSERT INTO tasks (id, project_id, agent_id, input_json, created_at, updated_at) VALUES ('t1', ?, 'agent-lead-gen', '{}', ?, ?)", PROJECT, now, now);

    assert.deepEqual(deleteAgent(f.global, 'missing', [f.project]), { ok: false, reason: 'AGENT_NOT_FOUND' });
    assert.deepEqual(deleteAgent(f.global, '', [f.project]), { ok: false, reason: 'AGENT_ID_REQUIRED' });
    assert.deepEqual(deleteAgent(f.global, 'agent-lead-gen', [f.project, f.project]), { ok: true, deletedSessions: 2 });

    assert.deepEqual(f.global.query<{ id: string }>('SELECT id FROM agents ORDER BY id').map(r => r.id), ['agent-research', 'agent-reviewer']);
    assert.deepEqual(f.project.query<{ id: string }>('SELECT id FROM sessions').map(r => r.id), ['s-scout']);
    assert.deepEqual(f.project.query<{ id: string }>('SELECT id FROM messages').map(r => r.id), ['m-s-scout']);
    assert.equal(f.global.query('SELECT agent_id FROM agent_skills').length, 0);
    assert.equal(f.global.query('SELECT id FROM skills').length, 1, 'skill itself survives');
    assert.equal(f.project.query('SELECT id FROM schedules').length, 0);
    assert.equal(f.project.query('SELECT agent_id FROM handoffs').length, 0);
    assert.equal(f.project.query('SELECT id FROM tasks').length, 1, 'tasks stay as audit history');

    assert.ok(deleteAgent(f.global, 'agent-reviewer', [f.project]).ok);
    assert.deepEqual(deleteAgent(f.global, 'agent-research', [f.project]), { ok: false, reason: 'LAST_AGENT' });
    assert.equal(f.project.query('SELECT id FROM sessions').length, 1);
  } finally { f.cleanup(); }
});
