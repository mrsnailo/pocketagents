/** R6 jobs: modes, stop conditions, the JOB_DONE marker and how job arguments are read. */
import test from 'node:test';
import assert from 'node:assert';
import { ScheduleManager, CONTINUOUS_RUN_GUARD_MS, cronTooFrequent } from '../../src/scheduler/index.ts';
import { jobDoneMarker, runOutcome, scheduledTurnNote } from '../../src/scheduler/runs.ts';
import { describeCron, jobSpecFrom, stopText, timingText } from '../../src/setup/jobs.ts';
import { createTempDb } from '../helpers/test-utils.ts';

function manager() {
  const { db, cleanup } = createTempDb('project');
  return { m: new ScheduleManager(db, 'p1'), cleanup };
}
const MIN = 60_000;

test('continuous job: first run now, parked while it runs, next run a delay after it ends, ends at max runs', () => {
  const { m, cleanup } = manager();
  try {
    const t0 = 1_800_000_000_000;
    const j = m.create({ agentId: 'a', prompt: 'Check the page.', mode: 'continuous', delayMs: 15 * MIN, maxRuns: 2, nextRun: t0 });
    assert.equal(j.mode, 'continuous');
    let due = m.advanceDueSchedules(t0);
    assert.equal(due.length, 1);
    assert.equal(m.get(j.id)!.nextRun, t0 + 15 * MIN + CONTINUOUS_RUN_GUARD_MS, 'parked while running');
    assert.equal(m.advanceDueSchedules(t0 + 20 * MIN).length, 0, 'never two runs at once');
    m.finishRun(j.id, {}, t0 + 3 * MIN);
    assert.equal(m.get(j.id)!.nextRun, t0 + 18 * MIN, 'delay counts from the end of the run');
    due = m.advanceDueSchedules(t0 + 18 * MIN);
    assert.equal(due[0].runCount, 2);
    const ended = m.finishRun(j.id, {}, t0 + 20 * MIN)!;
    assert.equal(ended.enabled, false);
    assert.equal(ended.endedReason, 'max_runs');
  } finally { cleanup(); }
});

test('the agent ends a job with JOB_DONE only when the job allows it', () => {
  const { m, cleanup } = manager();
  try {
    const free = m.create({ agentId: 'a', prompt: 'x', mode: 'continuous', delayMs: 5 * MIN, agentCanEnd: true, nextRun: 1 });
    assert.equal(m.finishRun(free.id, { done: true })!.endedReason, 'done');
    const locked = m.create({ agentId: 'a', prompt: 'x', mode: 'continuous', delayMs: 5 * MIN, agentCanEnd: false, nextRun: 1 });
    assert.equal(m.finishRun(locked.id, { done: true })!.enabled, true);
  } finally { cleanup(); }
});

test('recurring job: an end date stops it; a job past its end date does not run', () => {
  const { m, cleanup } = manager();
  try {
    const t0 = new Date(2026, 10, 14, 7, 0).getTime();
    const j = m.create({ agentId: 'a', prompt: 'x', cronExpr: '0 8 * * *', untilAt: new Date(2026, 10, 15, 12, 0).getTime(), nextRun: t0 });
    m.advanceDueSchedules(t0);
    assert.equal(m.get(j.id)!.enabled, true);
    m.update({ id: j.id, nextRun: t0 + 25 * 60 * MIN });
    m.advanceDueSchedules(t0 + 25 * 60 * MIN);
    assert.equal(m.get(j.id)!.endedReason, 'until', 'the run after the end date is not scheduled');
    const late = m.create({ agentId: 'a', prompt: 'x', cronExpr: '0 8 * * *', untilAt: t0 - MIN, nextRun: t0 });
    assert.equal(m.advanceDueSchedules(t0).some((s) => s.id === late.id), false);
    assert.equal(m.get(late.id)!.endedReason, 'until');
  } finally { cleanup(); }
});

test('turning an ended job back on clears why it ended', () => {
  const { m, cleanup } = manager();
  try {
    const j = m.create({ agentId: 'a', prompt: 'x', mode: 'continuous', delayMs: 5 * MIN, nextRun: 1 });
    m.end(j.id, 'stopped');
    const back = m.update({ id: j.id, enabled: true });
    assert.equal(back.enabled, true);
    assert.equal(back.endedReason, null);
  } finally { cleanup(); }
});

test('jobs never run more often than every 5 minutes', () => {
  assert.equal(cronTooFrequent('* * * * *'), true);
  assert.equal(cronTooFrequent('*/5 * * * *'), false);
  const { m, cleanup } = manager();
  try {
    assert.throws(() => m.create({ agentId: 'a', prompt: 'x', mode: 'continuous', delayMs: 60_000 }), /delay must be between 5 minutes/);
    assert.throws(() => m.create({ agentId: 'a', prompt: 'x', cronExpr: '*/2 * * * *', createdBy: 'a' }), /at most every 5 minutes/);
  } finally { cleanup(); }
});

test('JOB_DONE marker: found on its own line and removed from the text', () => {
  assert.deepEqual(jobDoneMarker('Shipped! Tracking: 1Z99.\n\nJOB_DONE'), { done: true, text: 'Shipped! Tracking: 1Z99.' });
  assert.equal(jobDoneMarker('**JOB_DONE**').done, true);
  assert.equal(jobDoneMarker('Not yet; I will reply JOB_DONE when it ships.').done, false, 'a mention is not the marker');
});

test('notify policy: always tells even when nothing changed, never only on failure', () => {
  assert.equal(runOutcome({ turnStatus: 'completed', text: 'NOTHING_TO_REPORT', notify: true, policy: 'always' }).notify, true);
  assert.equal(runOutcome({ turnStatus: 'completed', text: 'NOTHING_TO_REPORT', notify: true, policy: 'changes' }).notify, false);
  assert.equal(runOutcome({ turnStatus: 'completed', text: 'Price changed.', notify: false, policy: 'never' }).notify, false);
  assert.equal(runOutcome({ turnStatus: 'failed', text: '', errorCode: 'X', notify: false, policy: 'never' }).notify, true);
});

test('scheduled turn note explains the delay and JOB_DONE for jobs that use them', () => {
  const note = scheduledTurnNote({ title: 'Watch', notify: true, mode: 'continuous', delayMs: 15 * MIN, agentCanEnd: true }, { approvalWindowMs: 0 });
  assert.match(note, /runs again 15 minutes after this run ends/);
  assert.match(note, /line that says only JOB_DONE/);
  assert.doesNotMatch(scheduledTurnNote({ title: 'x', notify: true }, { approvalWindowMs: 0 }), /JOB_DONE/);
});

test('job arguments: three modes, plain-word timing, and faults the agent can act on', () => {
  const now = new Date(2026, 10, 13, 12, 0).getTime();
  const once = jobSpecFrom({ task: 'Check the order', mode: 'once', at: '2026-11-13T18:00' }, now);
  assert.ok('spec' in once && once.spec.runAt === new Date(2026, 10, 13, 18, 0).getTime());
  assert.equal(timingText((once as any).spec), 'Once, 2026-11-13 18:00');
  const daily = jobSpecFrom({ task: 'Brief me', mode: 'recurring', daily_at: '8:00', weekdays_only: true, max_runs: 10 }, now) as any;
  assert.equal(daily.spec.cronExpr, '0 8 * * 1-5');
  assert.equal(describeCron(daily.spec.cronExpr), 'Weekdays at 08:00');
  assert.equal(stopText(daily.spec), 'When the agent says the goal is reached, or after 10 runs');
  assert.equal((jobSpecFrom({ task: 'x', mode: 'recurring', every_minutes: 120 }, now) as any).spec.cronExpr, '0 */2 * * *');
  const cont = jobSpecFrom({ task: 'Keep checking', mode: 'continuous', delay_minutes: 15, until: '2026-12-01', stop_when_done: false }, now) as any;
  assert.equal(cont.spec.delayMs, 15 * MIN);
  assert.equal(cont.spec.untilAt, new Date(2026, 11, 1, 23, 59).getTime());
  assert.equal(timingText(cont.spec), 'Keep going: 15 min after each run ends, first run now');
  for (const [args, fault] of [
    [{ task: 'x', mode: 'once', at: '2026-11-13T09:00' }, /in the past/],
    [{ task: 'x', mode: 'once' }, /needs at/],
    [{ task: 'x', mode: 'continuous', delay_minutes: 2 }, /delay_minutes must be from 5/],
    [{ task: 'x', mode: 'recurring', every_minutes: 7 }, /must divide an hour/],
    [{ task: 'x', mode: 'recurring', cron: '* * * * *' }, /at most every 5 minutes/],
    [{ task: 'x', mode: 'weekly' }, /mode must be/],
    [{ mode: 'once' }, /task is required/],
  ] as const) {
    const r = jobSpecFrom(args as Record<string, unknown>, now);
    assert.ok('fault' in r && (fault as RegExp).test(r.fault), JSON.stringify(r));
  }
});
