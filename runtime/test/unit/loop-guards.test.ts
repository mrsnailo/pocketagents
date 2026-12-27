/**
 * R2 loop guards, pure parts: consecutive-fault counters, the identical-call nudge, the step
 * budget warning, synthetic results for open calls and `retry-after` parsing.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TurnFaults, StuckDetector, LoopGuards, stepWarningThreshold, stepWarningNote, identicalCallNote, openCallResult,
  MALFORMED_ROUND_LIMIT, OUTPUT_CUTOFF_LIMIT, IDENTICAL_CALL_NUDGE, RUNTIME_NOTE_PREFIX, OUTPUT_CUTOFF_NOTE,
  DEFAULT_STEP_BUDGET, parseAgentLoopConfig, type LoopStep,
} from '../../src/chat/tool-loop.ts';
import { parseRetryAfter, ProviderError } from '../../src/router/client.ts';

test('three malformed rounds in a row end the turn; a clean round resets the count', () => {
  assert.equal(MALFORMED_ROUND_LIMIT, 3);
  const faults = new TurnFaults();
  assert.equal(faults.recordRound(1), false);
  assert.equal(faults.recordRound(2), false);
  assert.equal(faults.recordRound(0), false, 'clean round');
  assert.equal(faults.recordRound(1), false);
  assert.equal(faults.recordRound(1), false);
  assert.equal(faults.recordRound(1), true);
});

test('three output cutoffs in a row end the turn; a completed round resets the count', () => {
  assert.equal(OUTPUT_CUTOFF_LIMIT, 3);
  const faults = new TurnFaults();
  assert.equal(faults.recordCutoff(), false);
  assert.equal(faults.recordCutoff(), false);
  faults.recordRound(0);
  assert.equal(faults.recordCutoff(), false);
  assert.equal(faults.recordCutoff(), false);
  assert.equal(faults.recordCutoff(), true);
});

const step = (over: Partial<LoopStep> = {}): LoopStep => ({ tool: 'read_file', args: '{"path":"a"}', result: 'same', ok: true, ...over });

test('the third identical call earns one nudge; the fourth pauses the turn', () => {
  assert.equal(IDENTICAL_CALL_NUDGE, 3);
  const detector = new StuckDetector();
  assert.equal(detector.record(step()), null);
  assert.equal(detector.takeNudge(), null);
  assert.equal(detector.record(step()), null);
  assert.equal(detector.takeNudge(), null);
  assert.equal(detector.record(step()), null);
  const nudge = detector.takeNudge();
  assert.equal(nudge, identicalCallNote('read_file', 3));
  assert.ok(nudge!.startsWith(RUNTIME_NOTE_PREFIX));
  assert.equal(detector.takeNudge(), null, 'handed out once');
  assert.equal(detector.record(step()), 'stuck');
  assert.equal(detector.takeNudge(), null, 'no second nudge in the same streak');
});

test('no nudge for different arguments, different results, failed calls or polling tools', () => {
  const varied = new StuckDetector();
  for (const i of [1, 2, 3]) varied.record(step({ args: `{"path":"${i}"}` }));
  assert.equal(varied.takeNudge(), null);
  const changing = new StuckDetector();
  for (const i of [1, 2, 3]) changing.record(step({ result: `r${i}` }));
  assert.equal(changing.takeNudge(), null);
  const failing = new StuckDetector();
  for (let i = 0; i < 2; i++) failing.record(step({ ok: false }));
  assert.equal(failing.takeNudge(), null);
  const polling = new StuckDetector();
  for (let i = 0; i < 5; i++) assert.equal(polling.record(step({ tool: 'browser_wait' })), null);
  assert.equal(polling.takeNudge(), null);
});

test('a new streak after a different call earns its own nudge', () => {
  const detector = new StuckDetector();
  for (let i = 0; i < 3; i++) detector.record(step());
  assert.ok(detector.takeNudge());
  detector.record(step({ args: '{"path":"b"}', result: 'other' }));
  for (let i = 0; i < 3; i++) detector.record(step());
  assert.ok(detector.takeNudge());
});

test('step warning threshold is a tenth of the budget, between 2 and 10', () => {
  assert.equal(stepWarningThreshold(100), 10);
  assert.equal(stepWarningThreshold(200), 10);
  assert.equal(stepWarningThreshold(50), 5);
  assert.equal(stepWarningThreshold(12), 2);
  assert.equal(stepWarningThreshold(3), 2);
});

test('the step warning is given once near the end and the limit forces the final answer', () => {
  const guards = new LoopGuards(Number.MAX_SAFE_INTEGER, 20);
  for (let i = 0; i < 17; i++) {
    assert.equal(guards.beforeRequest(), null);
    guards.recordRequest(1, 1);
    assert.equal(guards.takeStepWarning(), null, `request ${i + 1}`);
  }
  guards.recordRequest(1, 1);
  assert.equal(guards.stepsLeft, 2);
  assert.equal(guards.takeStepWarning(), stepWarningNote(2));
  guards.recordRequest(1, 1);
  assert.equal(guards.takeStepWarning(), null, 'once per turn');
  guards.recordRequest(1, 1);
  assert.equal(guards.stepsLeft, 0);
  assert.equal(guards.beforeRequest(), 'ceiling');
  assert.match(stepWarningNote(1), /1 step remain/);
});

test('compaction requests do not use up steps', () => {
  const guards = new LoopGuards(Number.MAX_SAFE_INTEGER, 5);
  guards.recordRequest(1, 1, false);
  assert.equal(guards.stepsLeft, 5);
});

test('loop.maxSteps: default, custom value and clamp', () => {
  assert.equal(parseAgentLoopConfig({}).maxSteps, DEFAULT_STEP_BUDGET);
  assert.equal(parseAgentLoopConfig({ loop: { maxSteps: 30 } }).maxSteps, 30);
  assert.equal(parseAgentLoopConfig({ loop: { maxSteps: 100000 } }).maxSteps, 200);
  assert.equal(parseAgentLoopConfig({ loop: { maxSteps: 0 } }).maxSteps, DEFAULT_STEP_BUDGET);
  assert.equal(parseAgentLoopConfig({ loop: { maxSteps: 'many' } }).maxSteps, DEFAULT_STEP_BUDGET);
});

test('open calls get a result that says the outcome is unknown', () => {
  const cancelled = JSON.parse(openCallResult(true));
  assert.equal(cancelled.error, 'CANCELLED');
  const interrupted = JSON.parse(openCallResult(false));
  assert.equal(interrupted.error, 'INTERRUPTED');
  assert.equal(typeof cancelled.message, 'string');
  assert.equal(typeof interrupted.message, 'string');
  assert.ok(OUTPUT_CUTOFF_NOTE.startsWith(RUNTIME_NOTE_PREFIX));
});

const headers = (values: Record<string, string>) => ({ get: (name: string) => values[name] ?? null });

test('retry-after: seconds, milliseconds and HTTP dates', () => {
  assert.equal(parseRetryAfter(headers({ 'retry-after': '3' })), 3000);
  assert.equal(parseRetryAfter(headers({ 'retry-after': '0.5' })), 500);
  assert.equal(parseRetryAfter(headers({ 'retry-after-ms': '250', 'retry-after': '9' })), 250);
  const now = Date.parse('2026-11-13T10:00:00Z');
  assert.equal(parseRetryAfter(headers({ 'retry-after': 'Fri, 13 Nov 2026 10:00:07 GMT' }), now), 7000);
  assert.equal(parseRetryAfter(headers({ 'retry-after': 'Fri, 13 Nov 2026 09:00:00 GMT' }), now), 0, 'a past date means now');
});

test('retry-after: absent or unusable values give undefined', () => {
  assert.equal(parseRetryAfter(undefined), undefined);
  assert.equal(parseRetryAfter(headers({})), undefined);
  assert.equal(parseRetryAfter(headers({ 'retry-after': '' })), undefined);
  assert.equal(parseRetryAfter(headers({ 'retry-after': 'soon' })), undefined);
  assert.equal(parseRetryAfter(headers({ 'retry-after': '-4' })), undefined);
});

test('ProviderError carries the retry delay and the empty flag', () => {
  const limited = new ProviderError('groq', 429, 'rate limited', { retryAfterMs: 1200 });
  assert.equal(limited.retryAfterMs, 1200);
  assert.equal(limited.empty, false);
  assert.equal(new ProviderError('groq', null, 'empty', { empty: true }).empty, true);
});
