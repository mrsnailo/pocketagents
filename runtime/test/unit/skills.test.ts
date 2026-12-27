import test from 'node:test';
import assert from 'node:assert';
import { SkillManager, parseSkillContent } from '../../src/skills/index.ts';
import { createTempDb, createTestBridge, waitForFrame } from '../helpers/test-utils.ts';

test('parseSkillContent: extracts YAML frontmatter name and description', () => {
  const content = `---
name: code-reviewer
description: Performs rigorous code reviews
---
# Additional instructions
Always check for edge cases.`;

  const parsed = parseSkillContent(content);
  assert.equal(parsed.name, 'code-reviewer');
  assert.equal(parsed.description, 'Performs rigorous code reviews');
});

test('parseSkillContent: fallback markdown heading and first line', () => {
  const content = `# doc-writer
Generates technical documentation.
Second line with details.`;

  const parsed = parseSkillContent(content);
  assert.equal(parsed.name, 'doc-writer');
  assert.equal(parsed.description, 'Generates technical documentation.');
});

test('SkillManager: import creates skill with enabled=0 and version 1 snapshot', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new SkillManager(db);
    const result = mgr.importSkill({
      name: 'lead-scraper',
      description: 'Scrapes B2B leads',
      source: '/skills/lead-scraper',
      content: '# Lead Scraper\nInstructions here.',
      testInput: 'test prompt',
    });

    assert.ok(result.skillId);
    assert.equal(result.version, 1);
    assert.equal(result.enabled, false); // Invariant: review before enabling

    const list = mgr.listSkills();
    assert.equal(list.length, 1);
    assert.equal(list[0].name, 'lead-scraper');
    assert.equal(list[0].enabled, false);

    const detail = mgr.getSkill(result.skillId);
    assert.ok(detail);
    assert.equal(detail.name, 'lead-scraper');
    assert.equal(detail.version, 1);
    assert.equal(detail.content, '# Lead Scraper\nInstructions here.');
    assert.equal(detail.testInput, 'test prompt');
  } finally {
    cleanup();
  }
});

test('SkillManager: re-importing increments version and preserves history', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new SkillManager(db);
    const v1 = mgr.importSkill({
      name: 'lead-scraper',
      description: 'Version 1 description',
      source: '/skills/lead-scraper',
      content: 'Version 1 body',
    });
    assert.equal(v1.version, 1);

    const v2 = mgr.importSkill({
      name: 'lead-scraper',
      description: 'Version 2 description',
      source: '/skills/lead-scraper',
      content: 'Version 2 body',
    });
    assert.equal(v2.version, 2);
    assert.equal(v2.skillId, v1.skillId);

    const latest = mgr.getSkill(v1.skillId);
    assert.equal(latest?.version, 2);
    assert.equal(latest?.content, 'Version 2 body');

    const first = mgr.getSkill(v1.skillId, { version: 1 });
    assert.equal(first?.version, 1);
    assert.equal(first?.content, 'Version 1 body');
  } finally {
    cleanup();
  }
});

test('SkillManager: enableSkill toggles active status and enabledOnly filter', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new SkillManager(db);
    const { skillId } = mgr.importSkill({
      name: 'summarizer',
      description: 'Summarizes text',
      source: '/skills/summarizer',
      content: 'Summarizer body',
    });

    assert.equal(mgr.listSkills({ enabledOnly: true }).length, 0);

    mgr.enableSkill(skillId, true);
    const enabledList = mgr.listSkills({ enabledOnly: true });
    assert.equal(enabledList.length, 1);
    assert.equal(enabledList[0].enabled, true);

    mgr.enableSkill(skillId, false);
    assert.equal(mgr.listSkills({ enabledOnly: true }).length, 0);
  } finally {
    cleanup();
  }
});

test('SkillManager: agent attachment is additive and detachable', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    db.run(`INSERT INTO projects (id, name, created_at) VALUES ('proj-1', 'Project 1', ?)`, Date.now());
    db.run(
      `INSERT INTO agents (id, project_id, name, description, instructions, created_at, updated_at)
       VALUES ('agent-1', 'proj-1', 'Agent 1', 'Desc', 'instructions', ?, ?)`,
      Date.now(),
      Date.now(),
    );

    const mgr = new SkillManager(db);
    const s1 = mgr.importSkill({ name: 'skill-1', description: 'Desc 1', source: 'src', content: 'c1' });
    const s2 = mgr.importSkill({ name: 'skill-2', description: 'Desc 2', source: 'src', content: 'c2' });

    mgr.attachSkill('agent-1', s1.skillId);
    let attached = mgr.listAgentSkills('agent-1');
    assert.equal(attached.length, 1);
    assert.equal(attached[0].id, s1.skillId);

    // Additive: attaching second does not remove first
    mgr.attachSkill('agent-1', s2.skillId);
    attached = mgr.listAgentSkills('agent-1');
    assert.equal(attached.length, 2);

    // Detach skill-1
    mgr.detachSkill('agent-1', s1.skillId);
    attached = mgr.listAgentSkills('agent-1');
    assert.equal(attached.length, 1);
    assert.equal(attached[0].id, s2.skillId);
  } finally {
    cleanup();
  }
});

test('SkillManager: progressive loading returns Tier 1 compact summary for enabled skills', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    db.run(`INSERT INTO projects (id, name, created_at) VALUES ('proj-1', 'Project 1', ?)`, Date.now());
    db.run(
      `INSERT INTO agents (id, project_id, name, description, instructions, created_at, updated_at)
       VALUES ('agent-1', 'proj-1', 'Agent 1', 'Desc', 'instructions', ?, ?)`,
      Date.now(),
      Date.now(),
    );

    const mgr = new SkillManager(db);
    const s1 = mgr.importSkill({ name: 'code-review', description: 'Reviews code diffs', source: 'src', content: 'Big prompt' });
    const s2 = mgr.importSkill({ name: 'summarizer', description: 'Summarizes documents', source: 'src', content: 'Big prompt' });

    mgr.attachSkill('agent-1', s1.skillId);
    mgr.attachSkill('agent-1', s2.skillId);

    // Both disabled by default -> Tier 1 returns empty
    let prog = mgr.getProgressiveSkills('agent-1');
    assert.equal(prog.length, 0);

    // Enable s1 only
    mgr.enableSkill(s1.skillId, true);
    prog = mgr.getProgressiveSkills('agent-1');
    assert.equal(prog.length, 1);
    assert.deepEqual(prog[0], { name: 'code-review', description: 'Reviews code diffs' });

    // Tier 2 loads full markdown body on demand
    const body = mgr.loadSkillBody(s1.skillId);
    assert.equal(body, 'Big prompt');
  } finally {
    cleanup();
  }
});

test('SkillManager: resolveSkillForChat handles /skill command and hint override', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    db.run(`INSERT INTO projects (id, name, created_at) VALUES ('proj-1', 'Project 1', ?)`, Date.now());
    db.run(
      `INSERT INTO agents (id, project_id, name, description, instructions, created_at, updated_at)
       VALUES ('agent-1', 'proj-1', 'Agent 1', 'Desc', 'instructions', ?, ?)`,
      Date.now(),
      Date.now(),
    );

    const mgr = new SkillManager(db);
    const s1 = mgr.importSkill({ name: 'writer', description: 'Writes content', source: 'src', content: 'WRITER_INSTRUCTIONS' });
    mgr.attachSkill('agent-1', s1.skillId);

    // /skill writer check this draft
    const res1 = mgr.resolveSkillForChat('agent-1', '/skill writer check this draft');
    assert.equal(res1.message, 'check this draft');
    assert.equal(res1.skillName, 'writer');
    assert.equal(res1.skillBody, 'WRITER_INSTRUCTIONS');

    // Normal message without /skill
    const res2 = mgr.resolveSkillForChat('agent-1', 'just a regular message');
    assert.equal(res2.message, 'just a regular message');
    assert.equal(res2.skillName, undefined);
    assert.equal(res2.skillBody, undefined);

    // Message with hint override
    const res3 = mgr.resolveSkillForChat('agent-1', 'optimize query', 'writer');
    assert.equal(res3.message, 'optimize query');
    assert.equal(res3.skillName, 'writer');
    assert.equal(res3.skillBody, 'WRITER_INSTRUCTIONS');
  } finally {
    cleanup();
  }
});

test('Bridge skills.* protocol round-trips', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const skillManager = new SkillManager(db);
    const bridge = await createTestBridge({ skillManager });
    const ws = await bridge.connect('test-token');

    try {
      // 1. skills.list (initially empty)
      const listPromise = waitForFrame<{ payload: { skills: any[] } }>(ws, (f) => f.type === 'skills.list');
      ws.send(JSON.stringify({ v: 1, id: 'list-1', type: 'skills.list', ts: Date.now(), payload: {} }));
      const listResult = await listPromise;
      assert.deepEqual(listResult.payload.skills, []);

      // 2. skills.import
      const importPromise = waitForFrame<{ payload: { skillId: string; version: number; enabled: boolean } }>(
        ws,
        (f) => f.type === 'skills.imported',
      );
      ws.send(
        JSON.stringify({
          v: 1,
          id: 'imp-1',
          type: 'skills.import',
          ts: Date.now(),
          payload: {
            name: 'bridge-skill',
            description: 'A test skill over bridge',
            source: 'git://test',
            content: '# Bridge Skill\nBody content',
          },
        }),
      );
      const importResult = await importPromise;
      assert.ok(importResult.payload.skillId);
      assert.equal(importResult.payload.version, 1);
      assert.equal(importResult.payload.enabled, false);

      // 3. skills.get
      const getPromise = waitForFrame<{ payload: { skill: any } }>(ws, (f) => f.type === 'skills.detail');
      ws.send(
        JSON.stringify({
          v: 1,
          id: 'get-1',
          type: 'skills.get',
          ts: Date.now(),
          payload: { skillId: importResult.payload.skillId },
        }),
      );
      const getResult = await getPromise;
      assert.equal(getResult.payload.skill?.name, 'bridge-skill');
      assert.equal(getResult.payload.skill?.content, '# Bridge Skill\nBody content');
    } finally {
      ws.close();
      bridge.stop();
    }
  } finally {
    cleanup();
  }
});
