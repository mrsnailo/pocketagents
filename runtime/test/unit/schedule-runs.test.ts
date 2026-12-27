/** R4: schedule task fields, run history and the scheduled-run rules. */
import test from 'node:test';
import assert from 'node:assert';
import { ScheduleManager, DEFAULT_APPROVAL_WINDOW_MS } from '../../src/scheduler/index.ts';
import { ScheduleRunStore, isInteractiveOnlyTool, isSilentReply, runOutcome, runSummary, scheduledTurnNote, unattendedPolicy, RUNS_KEPT_PER_SCHEDULE, RUN_SUMMARY_MAX, SILENT_REPLY } from '../../src/scheduler/runs.ts';
import { DAILY_BRIEFING } from '../../src/scheduler/templates.ts';
import { computeNextRun } from '../../src/scheduler/index.ts';
import { createTempDb } from '../helpers/test-utils.ts';

test('schedule: task fields are stored, validated and updated', () => {
  const { db, cleanup } = createTempDb('project');
  try {
    const m = new ScheduleManager(db, 'p1');
    const s = m.create({ agentId: 'a1', cronExpr: '30 7 * * *', title: '  Briefing ', prompt: 'Brief me.', notify: false, approvalWindowMs: 5 * 60_000, template: 'daily_briefing' });
    assert.equal(s.title, 'Briefing');
    assert.equal(s.prompt, 'Brief me.');
    assert.equal(s.notify, false);
    assert.equal(s.approvalWindowMs, 300_000);
    assert.equal(s.template, 'daily_briefing');
    assert.equal(s.sessionId, null);

    m.setSession(s.id, 'sess-1');
    const kept = m.update({ id: s.id, prompt: 'Brief me shorter.' });
    assert.equal(kept.prompt, 'Brief me shorter.');
    assert.equal(kept.title, 'Briefing', 'absent fields stay');
    assert.equal(kept.sessionId, 'sess-1');
    // Another agent writes to another chat.
    assert.equal(m.update({ id: s.id, agentId: 'a2' }).sessionId, null);

    assert.throws(() => m.create({ agentId: 'a1', cronExpr: '61 * * * *', prompt: 'x' }), /cron/i);
    assert.throws(() => m.create({ agentId: 'a1', cronExpr: '* * * * *', prompt: 'x'.repeat(5000) }), /prompt/);
    assert.throws(() => m.create({ agentId: 'a1', cronExpr: '* * * * *', approvalWindowMs: -1 }), /approvalWindowMs/);

    const sync = m.getSyncPayload().find((e) => e.id === s.id)!;
    assert.equal(sync.prompt, 'Brief me shorter.');
    assert.equal(sync.notify, false);
  } finally {
    cleanup();
  }
});

test('schedule: Run now keeps the timetable; deleting a schedule deletes its runs', () => {
  const { db, cleanup } = createTempDb('project');
  try {
    const m = new ScheduleManager(db, 'p1');
    const s = m.create({ agentId: 'a1', cronExpr: '0 9 * * *', prompt: 'x' });
    const after = m.runNow(s.id);
    assert.equal(after.nextRun, s.nextRun);
    assert.equal(after.enabled, true);
    assert.equal(after.lastStatus, 'manual');
    const runs = new ScheduleRunStore(db);
    runs.start({ scheduleId: s.id, agentId: 'a1', trigger: 'manual' });
    assert.equal(runs.list({ scheduleId: s.id }).length, 1);
    m.delete(s.id);
    assert.equal(runs.list({ scheduleId: s.id }).length, 0);
  } finally {
    cleanup();
  }
});

test('run store: start, count approvals, finish, list newest first, bounded per schedule', () => {
  const { db, cleanup } = createTempDb('project');
  try {
    const runs = new ScheduleRunStore(db);
    const first = runs.start({ scheduleId: 's1', agentId: 'a1', trigger: 'alarm', now: 1_000 });
    assert.equal(first.status, 'running');
    runs.setSession(first.id, 'sess');
    runs.countApproval(first.id, true);
    runs.countApproval(first.id, false);
    const done = runs.finish(first.id, { status: 'completed', summary: 'ok', notified: true, now: 2_000 });
    assert.deepEqual(
      { s: done.status, a: done.approvalsAsked, d: done.approvalsDenied, n: done.notified, sess: done.sessionId, f: done.finishedAt },
      { s: 'completed', a: 2, d: 1, n: true, sess: 'sess', f: 2_000 },
    );
    for (let i = 0; i < RUNS_KEPT_PER_SCHEDULE + 5; i++) runs.start({ scheduleId: 's1', agentId: 'a1', trigger: 'alarm', now: 3_000 + i });
    const listed = runs.list({ scheduleId: 's1', limit: 200 });
    assert.equal(listed.length, RUNS_KEPT_PER_SCHEDULE);
    assert.ok(listed[0].startedAt > listed[1].startedAt);
    assert.equal(runs.failInterrupted(), RUNS_KEPT_PER_SCHEDULE);
    assert.equal(runs.list({ scheduleId: 's1' })[0].errorCode, 'INTERRUPTED');
  } finally {
    cleanup();
  }
});

test('scheduled-run rules: silent reply, summary, outcome, interactive tools, approval policy', () => {
  assert.ok(isSilentReply(SILENT_REPLY));
  assert.ok(isSilentReply(`  **${SILENT_REPLY}**.\n`));
  assert.ok(!isSilentReply(`${SILENT_REPLY} but the build failed`));

  assert.equal(runSummary('# Title\n- **One** [link](https://x)\n```\ncode\n```\nTwo'), 'Title One link Two');
  assert.equal(runSummary('x'.repeat(1000)).length, RUN_SUMMARY_MAX);

  assert.deepEqual(runOutcome({ turnStatus: 'completed', text: SILENT_REPLY, notify: true }), { status: 'silent', summary: null, notify: false });
  assert.deepEqual(runOutcome({ turnStatus: 'completed', text: 'Hi', notify: false }), { status: 'completed', summary: 'Hi', notify: false });
  assert.deepEqual(runOutcome({ turnStatus: 'completed', text: 'Hi', notify: true }), { status: 'completed', summary: 'Hi', notify: true });
  // A failure is reported even when the schedule is quiet: the owner expected a result.
  const failed = runOutcome({ turnStatus: 'failed', text: '', errorCode: 'MODEL_UNAVAILABLE', errorMessage: 'No model route is available.', notify: false });
  assert.deepEqual(failed, { status: 'failed', summary: 'No model route is available.', notify: true });

  assert.ok(isInteractiveOnlyTool('browser_open'));
  assert.ok(!isInteractiveOnlyTool('web_search'));

  assert.equal(unattendedPolicy({ wakePolicy: 'auto_reject', approvalWindowMs: 60_000 }).approvalWindowMs, 0);
  assert.equal(unattendedPolicy({ wakePolicy: 'wake_and_ask', approvalWindowMs: null }).approvalWindowMs, DEFAULT_APPROVAL_WINDOW_MS);
  const note = scheduledTurnNote({ title: 'News', notify: true }, { approvalWindowMs: 15 * 60_000 });
  assert.match(note, /scheduled run \("News"\)/);
  assert.match(note, /within 15 minutes/);
  assert.match(note, new RegExp(SILENT_REPLY));
  // The note is stable from run to run (no timestamp), so the request prefix stays cacheable.
  assert.equal(note, scheduledTurnNote({ title: 'News', notify: true }, { approvalWindowMs: 15 * 60_000 }));
});

test('daily briefing template: valid cron, works without calendar or mail', () => {
  assert.ok(computeNextRun({ cronExpr: DAILY_BRIEFING.cronExpr, runAt: null }, Date.now()));
  assert.match(DAILY_BRIEFING.prompt, /If you have a calendar tool/);
  assert.match(DAILY_BRIEFING.prompt, /Search the web/);
  assert.match(DAILY_BRIEFING.prompt, /Do not send, delete or move anything/);
});
