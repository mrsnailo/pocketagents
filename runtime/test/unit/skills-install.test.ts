import test from 'node:test';
import assert from 'node:assert';
import { SkillManager } from '../../src/skills/index.ts';
import { SkillInstaller } from '../../src/skills/install.ts';
import type { ResolvedSkillSource } from '../../src/skills/resolve.ts';
import { createTempDb, createTestBridge, waitForFrame, type TestEnvelope } from '../helpers/test-utils.ts';
import type { WebSocket } from 'ws';

function seedAgent(db: any, agentId: string): void {
  db.run(`INSERT OR IGNORE INTO projects (id, name, created_at) VALUES ('proj-a', 'Project', ?)`, Date.now());
  db.run(
    `INSERT INTO agents (id, project_id, name, description, instructions, created_at, updated_at)
     VALUES (?, 'proj-a', 'Agent', 'd', 'i', ?, ?)`,
    agentId,
    Date.now(),
    Date.now(),
  );
}

function resolvedFixture(overrides: Partial<ResolvedSkillSource> = {}): ResolvedSkillSource {
  return {
    source: 'github',
    ref: 'main',
    sha: 'abc123',
    input: 'github.com/o/r',
    items: [
      { name: 'skill-one', description: 'First', requiredTools: ['web_search'], hasScripts: false, valid: true },
      { name: 'skill-two', description: 'Second', requiredTools: [], hasScripts: true, valid: true },
    ],
    contents: new Map([
      ['skill-one', '---\nname: skill-one\ndescription: First\n---\nbody one'],
      ['skill-two', '---\nname: skill-two\ndescription: Second\n---\nbody two'],
    ]),
    ...overrides,
  };
}

test('install: imports, enables, pins sha, stores requiredTools and attaches', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    seedAgent(db, 'agent-1');
    seedAgent(db, 'agent-2');
    const skills = new SkillManager(db);
    const installer = new SkillInstaller(db, skills, { fetchImpl: fetch });
    installer.rememberResolved(resolvedFixture());

    const installed = installer.installFromDescriptor({
      source: 'github',
      ref: 'main',
      sha: 'abc123',
      names: ['skill-one', 'skill-two'],
      agentIds: ['agent-1', 'agent-2'],
    });

    assert.equal(installed.length, 2);
    const one = skills.getSkill(installed[0].skillId)!;
    assert.equal(one.enabled, true, 'install enables the skill');
    assert.equal(one.version, 1);
    assert.equal(one.source, 'github.com/o/r', 'original link stored for update checks');
    assert.equal(one.sourceRef, 'main');

    const rows = db.query<{ source_sha: string | null; required_tools_json: string }>(
      'SELECT sv.source_sha, s.required_tools_json FROM skills s JOIN skill_versions sv ON sv.skill_id = s.id WHERE s.id = ?',
      installed[0].skillId,
    );
    assert.equal(rows[0].source_sha, 'abc123', 'pinned sha stored on the version');
    assert.deepEqual(JSON.parse(rows[0].required_tools_json), ['web_search']);

    for (const agentId of ['agent-1', 'agent-2']) {
      const attached = skills.listAgentSkills(agentId);
      assert.equal(attached.length, 2, `agent ${agentId} has both skills`);
    }
  } finally {
    cleanup();
  }
});

test('install: failure after importing 1 of 2 leaves nothing behind (atomic)', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    seedAgent(db, 'agent-1');
    const skills = new SkillManager(db);
    const installer = new SkillInstaller(db, skills, { fetchImpl: fetch });
    installer.rememberResolved(resolvedFixture());

    // agent-999 does not exist: the FK on agent_skills fails mid-transaction.
    assert.throws(
      () =>
        installer.installFromDescriptor({
          source: 'github',
          ref: 'main',
          sha: 'abc123',
          names: ['skill-one', 'skill-two'],
          agentIds: ['agent-1', 'agent-999'],
        }),
      /FOREIGN KEY/,
    );

    assert.equal(skills.listSkills().length, 0, 'no skills left behind');
    assert.equal(db.query('SELECT * FROM skill_versions').length, 0, 'no versions left behind');
    assert.equal(db.query('SELECT * FROM agent_skills').length, 0, 'no attachments left behind');
  } finally {
    cleanup();
  }
});

test('install: unknown name in source is rejected without touching the db', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    seedAgent(db, 'agent-1');
    const skills = new SkillManager(db);
    const installer = new SkillInstaller(db, skills, { fetchImpl: fetch });
    installer.rememberResolved(resolvedFixture());
    assert.throws(
      () => installer.installFromDescriptor({ source: 'github', ref: 'main', sha: 'abc123', names: ['nope'], agentIds: ['agent-1'] }),
      /SKILL_NAME_NOT_IN_SOURCE/,
    );
    assert.equal(skills.listSkills().length, 0);
  } finally {
    cleanup();
  }
});

test('install: reinstalling appends a new version and keeps attachments', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    seedAgent(db, 'agent-1');
    const skills = new SkillManager(db);
    const installer = new SkillInstaller(db, skills, { fetchImpl: fetch });
    installer.rememberResolved(resolvedFixture());
    const first = installer.installFromDescriptor({ source: 'github', ref: 'main', sha: 'abc123', names: ['skill-one'], agentIds: ['agent-1'] });
    // new sha: an update
    installer.rememberResolved(resolvedFixture({ sha: 'def456', input: 'github.com/o/r' }));
    const second = installer.installFromDescriptor({ source: 'github', ref: 'main', sha: 'def456', names: ['skill-one'], agentIds: ['agent-1'] });
    assert.equal(first[0].skillId, second[0].skillId, 'same skill id after update');
    assert.equal(second[0].version, 2);
    assert.equal(skills.listAgentSkills('agent-1').length, 1, 'still attached exactly once');
  } finally {
    cleanup();
  }
});

test('install: descriptor without a prior resolve is rejected', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const skills = new SkillManager(db);
    const installer = new SkillInstaller(db, skills, { fetchImpl: fetch });
    assert.throws(
      () => installer.installFromDescriptor({ source: 'github', ref: 'main', sha: 'xyz', names: ['skill-one'], agentIds: [] }),
      /SKILL_RESOLVE_EXPIRED/,
    );
  } finally {
    cleanup();
  }
});

test('install: setEnabled toggles, deleteSkill detaches everywhere', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    seedAgent(db, 'agent-1');
    seedAgent(db, 'agent-2');
    const skills = new SkillManager(db);
    const installer = new SkillInstaller(db, skills, { fetchImpl: fetch });
    installer.rememberResolved(resolvedFixture());
    const [first] = installer.installFromDescriptor({ source: 'github', ref: 'main', sha: 'abc123', names: ['skill-one'], agentIds: ['agent-1', 'agent-2'] });

    installer.setEnabled(first.skillId, false);
    assert.equal(skills.getSkill(first.skillId)!.enabled, false);
    installer.setEnabled(first.skillId, true);
    assert.equal(skills.getSkill(first.skillId)!.enabled, true);

    installer.deleteSkill(first.skillId);
    assert.equal(skills.listSkills().length, 0);
    assert.equal(skills.listAgentSkills('agent-1').length, 0);
    assert.equal(skills.listAgentSkills('agent-2').length, 0);
    assert.equal(db.query('SELECT * FROM skill_versions').length, 0, 'versions cascade away');
    assert.throws(() => installer.setEnabled(first.skillId, true), /SKILL_NOT_FOUND/);
  } finally {
    cleanup();
  }
});

test('install: checkUpdate detects a moved pinned sha', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    seedAgent(db, 'agent-1');
    const skills = new SkillManager(db);
    const log: string[] = [];
    const sha = 'sha-v1';
    const sha2 = 'sha-v2';
    const routes = [
      { match: (u: URL) => u.pathname === '/repos/o/r', body: JSON.stringify({ default_branch: 'main' }) },
      { match: (u: URL) => u.pathname.startsWith('/repos/o/r/commits/'), body: JSON.stringify({ sha: sha2 }) },
      {
        match: (u: URL) => u.pathname === `/repos/o/r/git/trees/${sha2}`,
        body: JSON.stringify({ tree: [{ path: 'SKILL.md', type: 'blob' }] }),
      },
      { match: (u: URL) => u.host === 'raw.test', body: '---\nname: skill-one\ndescription: First\n---\nbody one' },
    ];
    const fetchImpl = (async (input: any) => {
      const url = typeof input === 'string' ? new URL(input) : (input as URL);
      log.push(url.toString());
      const route = routes.find((r) => r.match(url));
      if (!route) return new Response('nope', { status: 404 });
      return new Response(route.body, { status: 200 });
    }) as unknown as typeof fetch;

    const installer = new SkillInstaller(db, skills, { fetchImpl, apiBase: 'https://api.github.test', rawBase: 'https://raw.test' });
    const resolved = await installer.resolve({ url: 'github.com/o/r' });
    installer.rememberResolved(resolved);
    installer.installFromDescriptor({ source: resolved.source, ref: resolved.ref, sha: resolved.sha, names: ['skill-one'], agentIds: ['agent-1'] });

    // No change: latest sha equals current
    const same = await installer.checkUpdate((db.query<{ id: string }>('SELECT id FROM skills'))[0].id);
    assert.equal(same.updateAvailable, false);

    // now move the remote sha and check again (full route set: resolve re-fetches the tree)
    const routes2 = [
      { match: (u: URL) => u.pathname === '/repos/o/r', body: JSON.stringify({ default_branch: 'main' }) },
      { match: (u: URL) => u.pathname.startsWith('/repos/o/r/commits/'), body: JSON.stringify({ sha: 'sha-v3' }) },
      {
        match: (u: URL) => u.pathname === '/repos/o/r/git/trees/sha-v3',
        body: JSON.stringify({ tree: [{ path: 'SKILL.md', type: 'blob' }] }),
      },
      { match: (u: URL) => u.host === 'raw.test', body: '---\nname: skill-one\ndescription: First\n---\nbody one' },
    ];
    const fetchImpl2 = (async (input: any) => {
      const url = typeof input === 'string' ? new URL(input) : (input as URL);
      const route = routes2.find((r) => r.match(url));
      if (!route) return new Response('nope', { status: 404 });
      return new Response(route.body, { status: 200 });
    }) as unknown as typeof fetch;
    const installer2 = new SkillInstaller(db, skills, { fetchImpl: fetchImpl2, apiBase: 'https://api.github.test', rawBase: 'https://raw.test' });
    const changed = await installer2.checkUpdate((db.query<{ id: string }>('SELECT id FROM skills'))[0].id);
    assert.equal(changed.updateAvailable, true);
    assert.equal(changed.latestSha, 'sha-v3');
  } finally {
    cleanup();
  }
});

// ── bridge-level RPC wiring ──────────────────────────────────────────────────

test('bridge: skills.resolve + skills.install round-trip over the bridge', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    seedAgent(db, 'agent-1');
    const skills = new SkillManager(db);
    // fixture fetch so the installer resolves offline
    const fixtureRoutes = [
      { match: (u: URL) => u.pathname === '/repos/o/r', body: JSON.stringify({ default_branch: 'main' }) },
      { match: (u: URL) => u.pathname.startsWith('/repos/o/r/commits/'), body: JSON.stringify({ sha: 'b5aa1' }) },
      {
        match: (u: URL) => u.pathname === '/repos/o/r/git/trees/b5aa1',
        body: JSON.stringify({ tree: [{ path: 'skill-one/SKILL.md', type: 'blob' }] }),
      },
      { match: (u: URL) => u.host === 'raw.test', body: '---\nname: skill-one\ndescription: First\n---\nbody one' },
    ];
    const fixtureFetchImpl = (async (input: any) => {
      const url = typeof input === 'string' ? new URL(input) : (input as URL);
      const route = fixtureRoutes.find((r) => r.match(url));
      if (!route) return new Response('nope', { status: 404 });
      return new Response(route.body, { status: 200 });
    }) as unknown as typeof fetch;
    const installer = new SkillInstaller(db, skills, { fetchImpl: fixtureFetchImpl, apiBase: 'https://api.github.test', rawBase: 'https://raw.test' });
    const tb = await createTestBridge({ globalDb: db, skillManager: skills, skillsInstaller: installer });
    const ws = await tb.connect();
    try {
      ws.send(JSON.stringify({ v: 1, id: 'r1', type: 'skills.resolve', ts: Date.now(), payload: { url: 'github.com/o/r' } }));
      const resolvedEnv = await waitForFrame<TestEnvelope>(ws, (e) => e.type === 'skills.resolved');
      assert.equal(resolvedEnv.payload.source, 'github');
      assert.equal(resolvedEnv.payload.items.length, 1);
      assert.equal(resolvedEnv.payload.items[0].installed, false);

      ws.send(
        JSON.stringify({
          v: 1,
          id: 'r2',
          type: 'skills.install',
          ts: Date.now(),
          payload: { source: resolvedEnv.payload.source, ref: resolvedEnv.payload.ref, sha: resolvedEnv.payload.sha, names: ['skill-one'], agentIds: ['agent-1'] },
        }),
      );
      const installedEnv = await waitForFrame<TestEnvelope>(ws, (e) => e.type === 'skills.installed');
      assert.equal(installedEnv.payload.ok, true);
      assert.equal(installedEnv.payload.installed.length, 1);

      ws.send(JSON.stringify({ v: 1, id: 'r3', type: 'skills.resolve', ts: Date.now(), payload: { url: 'github.com/o/r' } }));
      const resolved2 = await waitForFrame<TestEnvelope>(ws, (e) => e.type === 'skills.resolved');
      assert.equal(resolved2.payload.items[0].installed, true, 'resolve marks already-installed skills');

      ws.send(JSON.stringify({ v: 1, id: 'r4', type: 'skills.setEnabled', ts: Date.now(), payload: { skillId: installedEnv.payload.installed[0].skillId, enabled: false } }));
      const toggled = await waitForFrame<TestEnvelope>(ws, (e) => e.type === 'skills.enabled_changed');
      assert.equal(toggled.payload.ok, true);

      ws.send(JSON.stringify({ v: 1, id: 'r5', type: 'skills.delete', ts: Date.now(), payload: { skillId: installedEnv.payload.installed[0].skillId } }));
      const deleted = await waitForFrame<TestEnvelope>(ws, (e) => e.type === 'skills.deleted');
      assert.equal(deleted.payload.ok, true);
      assert.equal(skills.listSkills().length, 0);
    } finally {
      ws.close();
      tb.stop();
    }
  } finally {
    cleanup();
  }
});
