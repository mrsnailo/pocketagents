import test from 'node:test';
import assert from 'node:assert';
import { SkillManager } from '../../src/skills/index.ts';
import { SkillExporter } from '../../src/cli/skill-export.ts';
import type { ExportTarget } from '../../src/cli/skill-export.ts';
import { createTempDb } from '../helpers/test-utils.ts';

function insertSkill(db: any, content: string, name = 'Test Skill'): string {
  const mgr = new SkillManager(db);
  const r = mgr.importSkill({ name, description: 'a test skill', source: 'local', content, testInput: undefined });
  return r.skillId;
}

test('skill export: claude-code template generation', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const skillId = insertSkill(db, '# Research Skill\n\nUse this to research topics.\nStep 1: gather. Step 2: write.');
    const exporter = new SkillExporter(new SkillManager(db));
    const result = exporter.export(skillId, 'claude-code');
    assert.equal(result.target, 'claude-code');
    assert.ok(result.fileName.endsWith('.md'));
    assert.ok(result.fileName.includes('.claude/skills/'));
    assert.ok(result.content.includes('name: Test Skill'));
    assert.ok(result.content.includes('Research Skill'));
    assert.ok(result.content.includes('gather'));
    assert.ok(result.content.includes('Step 2: write'));
    assert.equal(result.warnings.length, 0);
  } finally {
    cleanup();
  }
});

test('skill export: codex template generation', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const skillId = insertSkill(db, 'Summarize long documents into bullets.');
    const exporter = new SkillExporter(new SkillManager(db));
    const result = exporter.export(skillId, 'codex');
    assert.equal(result.target, 'codex');
    assert.ok(result.fileName.startsWith('codex-skill-'));
    assert.ok(result.content.includes('Summarize long documents'));
    assert.ok(result.content.includes('system instruction'.toLowerCase()) || result.content.includes('Codex'));
    assert.equal(result.warnings.length, 0);
  } finally {
    cleanup();
  }
});

test('skill export: cursor template generation', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const skillId = insertSkill(db, 'Always prefer type-safe code.');
    const exporter = new SkillExporter(new SkillManager(db));
    const result = exporter.export(skillId, 'cursor');
    assert.equal(result.target, 'cursor');
    assert.ok(result.fileName.startsWith('.cursor/rules/'));
    assert.ok(result.content.includes('Always prefer type-safe code'));
    assert.equal(result.warnings.length, 0);
  } finally {
    cleanup();
  }
});

test('skill export: missing skill throws SKILL_NOT_FOUND', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const exporter = new SkillExporter(new SkillManager(db));
    let threw = false;
    try {
      exporter.export('no-such-skill', 'claude-code');
    } catch (e) {
      threw = true;
      assert.equal((e as Error).message, 'SKILL_NOT_FOUND');
    }
    assert.ok(threw);
  } finally {
    cleanup();
  }
});

test('skill export: warns on mobile-only dependencies (browser tunnel)', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const skillId = insertSkill(db, 'Open the page and run browser.action { action: "extract" } then summarize.');
    const exporter = new SkillExporter(new SkillManager(db));
    const result = exporter.export(skillId, 'claude-code');
    assert.ok(result.warnings.length > 0);
    assert.ok(result.warnings.some((w) => w.includes('on-phone-only')));
    // content still generated
    assert.ok(result.content.includes('browser.action'));
  } finally {
    cleanup();
  }
});

test('skill export: warns on toolhost / sandbox dependency', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const skillId = insertSkill(db, 'Execute commands via toolhost.exec in the sandbox.');
    const exporter = new SkillExporter(new SkillManager(db));
    const result = exporter.export(skillId, 'codex');
    assert.ok(result.warnings.length > 0);
  } finally {
    cleanup();
  }
});
