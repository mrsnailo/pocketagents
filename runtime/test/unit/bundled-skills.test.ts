import test from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { SkillManager, parseSkillContent } from '../../src/skills/index.ts';
import { createTempDb } from '../helpers/test-utils.ts';

const SKILLS_ROOT = resolve(import.meta.dirname, '../../../skills');
const BUNDLED_SKILLS = ['lead-gen', 'web-extractor', 'system-auditor'] as const;

function readSkill(name: (typeof BUNDLED_SKILLS)[number]): string {
  return readFileSync(resolve(SKILLS_ROOT, name, 'SKILL.md'), 'utf8');
}

function frontmatterBlock(content: string): string {
  const m = content.match(/^---\s*\n([\s\S]*?)\n---/);
  return m ? m[1] : '';
}

test('bundled skills: each SKILL.md parses frontmatter (name, description, version, requiredTools)', () => {
  for (const name of BUNDLED_SKILLS) {
    const content = readSkill(name);
    const parsed = parseSkillContent(content);
    assert.ok(parsed.name, `${name}: missing frontmatter name`);
    assert.ok(parsed.description, `${name}: missing frontmatter description`);

    const fm = frontmatterBlock(content);
    assert.ok(/^\s*version:\s*.+$/m.test(fm), `${name}: missing version in frontmatter`);
    assert.ok(/^\s*requiredTools:/m.test(fm), `${name}: missing requiredTools in frontmatter`);
  }
});

test('bundled skills: importSkill loads each skill with version 1 and disabled', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new SkillManager(db);
    const imported: string[] = [];
    for (const name of BUNDLED_SKILLS) {
      const content = readSkill(name);
      const parsed = parseSkillContent(content);
      const result = mgr.importSkill({
        name: parsed.name || name,
        description: parsed.description || '',
        source: `skills/${name}`,
        content,
      });

      assert.ok(result.skillId, `${name}: import returned no skillId`);
      assert.equal(result.version, 1, `${name}: expected version 1`);
      assert.equal(result.enabled, false, `${name}: expected disabled (review before enabling)`);

      const detail = mgr.getSkill(result.skillId);
      assert.ok(detail, `${name}: skill not retrievable after import`);
      assert.equal(detail.name, parsed.name || name);
      assert.equal(detail.version, 1);
      assert.equal(detail.content, content);
      assert.equal(detail.source, `skills/${name}`);

      imported.push(result.skillId);
    }
    assert.equal(mgr.listSkills().length, BUNDLED_SKILLS.length);
  } finally {
    cleanup();
  }
});

test('bundled skills: progressive Tier 1 summary and Tier 2 full body', () => {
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
    const skillIds: string[] = [];
    for (const name of BUNDLED_SKILLS) {
      const content = readSkill(name);
      const parsed = parseSkillContent(content);
      const { skillId } = mgr.importSkill({
        name: parsed.name || name,
        description: parsed.description || '',
        source: `skills/${name}`,
        content,
      });
      skillIds.push(skillId);
      mgr.attachSkill('agent-1', skillId);
    }

    // All disabled by default -> Tier 1 is empty
    assert.equal(mgr.getProgressiveSkills('agent-1').length, 0);

    // Enable all -> Tier 1 returns name/description for each attached skill
    for (const skillId of skillIds) {
      mgr.enableSkill(skillId, true);
    }
    const prog = mgr.getProgressiveSkills('agent-1');
    assert.equal(prog.length, BUNDLED_SKILLS.length);
    const progNames = new Set(prog.map((p) => p.name));
    for (const name of BUNDLED_SKILLS) {
      const parsed = parseSkillContent(readSkill(name));
      assert.ok(progNames.has(parsed.name || name), `${name}: missing from Tier 1 progressive skills`);
    }

    // Tier 2 loads the full SKILL.md body on demand
    for (const skillId of skillIds) {
      const body = mgr.loadSkillBody(skillId);
      assert.ok(body, 'Tier 2 body should be non-empty');
      assert.ok(body.length > 100, 'Tier 2 body should be the full SKILL.md content');
    }
  } finally {
    cleanup();
  }
});

test('bundled skills: attachment to agents is additive and detachable', () => {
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
    const skillIds: string[] = [];
    for (const name of BUNDLED_SKILLS) {
      const content = readSkill(name);
      const parsed = parseSkillContent(content);
      const { skillId } = mgr.importSkill({
        name: parsed.name || name,
        description: parsed.description || '',
        source: `skills/${name}`,
        content,
      });
      skillIds.push(skillId);
    }

    // Attach all three — additive
    for (const skillId of skillIds) {
      mgr.attachSkill('agent-1', skillId);
    }
    let attached = mgr.listAgentSkills('agent-1');
    assert.equal(attached.length, BUNDLED_SKILLS.length);

    // Detach one
    mgr.detachSkill('agent-1', skillIds[0]);
    attached = mgr.listAgentSkills('agent-1');
    assert.equal(attached.length, BUNDLED_SKILLS.length - 1);

    // Re-attach still works
    mgr.attachSkill('agent-1', skillIds[0]);
    attached = mgr.listAgentSkills('agent-1');
    assert.equal(attached.length, BUNDLED_SKILLS.length);
  } finally {
    cleanup();
  }
});
