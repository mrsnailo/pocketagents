import test from 'node:test';
import assert from 'node:assert';
import { SteeringManager } from '../../src/steering/index.ts';
import { SkillManager } from '../../src/skills/index.ts';
import { createTempDb } from '../helpers/test-utils.ts';

test('steering: instruction delivered to active run and drained in order', () => {
  const mgr = new SteeringManager();
  mgr.setActive('run-1');
  assert.ok(mgr.isActive('run-1'));

  const r1 = mgr.steer('run-1', 'focus on quality');
  const r2 = mgr.steer('run-1', 'summarize first');
  assert.ok(r1.queued);
  assert.ok(r2.queued);
  assert.equal(mgr.queuedCount('run-1'), 2);

  const drained = mgr.drainSteering('run-1');
  assert.equal(drained.length, 2);
  assert.equal(drained[0].instruction, 'focus on quality');
  assert.equal(drained[1].instruction, 'summarize first');
  assert.equal(mgr.queuedCount('run-1'), 0);
});

test('steering: rejected on inactive run', () => {
  const mgr = new SteeringManager();
  // never activated
  const r = mgr.steer('run-2', 'do something');
  assert.ok(!r.queued);
  assert.equal(r.reason, 'RUN_NOT_ACTIVE');

  // activated then deactivated
  mgr.setActive('run-3');
  mgr.setInactive('run-3');
  const r2 = mgr.steer('run-3', 'x');
  assert.ok(!r2.queued);
  assert.equal(r2.reason, 'RUN_NOT_ACTIVE');
  assert.equal(mgr.queuedCount('run-3'), 0);
});

test('steering: withActiveRun manages lifecycle and drains in flight', async () => {
  const mgr = new SteeringManager();
  let executed = false;

  await mgr.withActiveRun('run-lifecycle', async (drain) => {
    assert.ok(mgr.isActive('run-lifecycle'));
    const steerRes = mgr.steer('run-lifecycle', 'switch model');
    assert.ok(steerRes.queued);

    const instructions = drain();
    assert.equal(instructions.length, 1);
    assert.equal(instructions[0].instruction, 'switch model');
    executed = true;
  });

  assert.ok(executed);
  assert.ok(!mgr.isActive('run-lifecycle'));
  assert.ok(!mgr.steer('run-lifecycle', 'after').queued);
});

test('skills.rollback: restores snapshot and passes test inputs', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new SkillManager(db);
    const r1 = mgr.importSkill({ name: 'Rollback Skill', description: 'd', source: 'local', content: 'version one', testInput: JSON.stringify({ input: 'a' }) });
    const r2 = mgr.importSkill({ name: 'Rollback Skill', description: 'd2', source: 'local', content: 'version two', testInput: JSON.stringify({ input: 'b' }) });
    const id = r1.skillId;
    assert.equal(r1.skillId, r2.skillId);

    // rollback to version 1 (the 'version one' snapshot)
    const result = mgr.rollbackSkill(id, 1);
    assert.ok(result.ok);
    assert.equal(result.restoredVersion, 1);
    assert.ok(result.version > 1);

    // the latest version now holds the restored snapshot content
    const detail = mgr.getSkill(id);
    assert.ok(detail);
    assert.equal(detail.content, 'version one');
    assert.equal(detail.version, result.version);
  } finally {
    cleanup();
  }
});

test('skills.rollback: rejects missing version', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new SkillManager(db);
    const r = mgr.importSkill({ name: 'X', description: 'd', source: 'local', content: 'v' });
    const id = r.skillId;
    const result = mgr.rollbackSkill(id, 99);
    assert.ok(!result.ok);
    assert.equal(result.reason, 'SKILL_VERSION_NOT_FOUND');
  } finally {
    cleanup();
  }
});

test('skills.rollback: rejects when saved test input is invalid', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new SkillManager(db);
    const r = mgr.importSkill({ name: 'BadInput', description: 'd', source: 'local', content: 'v', testInput: '{ not valid json' });
    const id = r.skillId;
    const result = mgr.rollbackSkill(id, 1);
    assert.ok(!result.ok);
    assert.equal(result.reason, 'TEST_INPUT_INVALID');
  } finally {
    cleanup();
  }
});
