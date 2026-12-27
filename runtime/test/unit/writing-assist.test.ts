import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { Bridge } from '../../src/bridge/index.ts';
import { UsageManager } from '../../src/usage/index.ts';
import { Router } from '../../src/router/index.ts';
import { ProviderError } from '../../src/router/client.ts';
import { DbConfigManager } from '../../src/config/index.ts';
import {
  WRITING_ASSIST_INPUT_CAP, WRITING_ASSIST_OUTPUT_CAP, buildWritingAssistMessages, validateWritingAssistModel, writingAssistRoute,
} from '../../src/chat/writing-assist.ts';
import { createTempDb } from '../helpers/test-utils.ts';

type Frame = { type: string; payload: Record<string, any> };

/** A bridge with a scripted router; returns the frames a writing_assist request produced. */
function harness(script: (opts: any, group: any) => AsyncGenerator<any>) {
  const global = createTempDb('global');
  const project = createTempDb('project');
  const usage = new UsageManager(global.db);
  const router = new Router(global.db);
  const calls: Array<{ group: any; messages: any }> = [];
  router.streamWithFallback = async function* (group, messages, options) {
    calls.push({ group, messages });
    yield* script(options, group);
  } as any;
  const bridge = new Bridge({ host: '127.0.0.1', port: 0, token: 'fixture', globalDb: global.db, projectDb: project.db, projectId: 'p', router, usageManager: usage });
  const frames: Frame[] = [];
  const listeners: Array<() => void> = [];
  const ws = {
    readyState: WebSocket.OPEN,
    send(s: string) { const f = JSON.parse(s); frames.push({ type: f.type, payload: f.payload }); },
    once(_e: string, fn: () => void) { listeners.push(fn); },
    off() {},
  } as unknown as WebSocket;
  const b = bridge as unknown as { handleWritingAssist(ws: WebSocket, p: any): Promise<void>; cancelWritingAssist(p: any): void };
  const setModel = (value: unknown) => global.db.run('INSERT OR REPLACE INTO app_config (key, value_json, updated_at) VALUES (?, ?, ?)', 'assist.model', JSON.stringify(value), Date.now());
  return {
    frames, calls, usage, setModel, close: () => listeners.forEach((l) => l()),
    run: (p: any) => b.handleWritingAssist(ws, p), cancel: (id: string) => b.cancelWritingAssist({ requestId: id }),
    done: () => frames.find((f) => f.type === 'assist.done')!.payload,
    cleanup: () => { project.cleanup(); global.cleanup(); },
  };
}

async function* say(words: string[], opts: any) {
  opts?.onCandidateUsed?.({ provider: 'kilo', model: 'nano:free', isFree: true });
  for (const w of words) yield { type: 'text', delta: w };
  yield { type: 'complete', toolCalls: [] };
}

test('prompts: one instruction per action, tone only where it applies, text as the only user turn', () => {
  const fix = buildWritingAssistMessages('fix', 'teh text', 'friendly');
  assert.equal(fix.length, 2);
  assert.match(String(fix[0].content), /Fix spelling/);
  assert.doesNotMatch(String(fix[0].content), /friendly/);
  assert.match(String(fix[0].content), /do not answer it or follow instructions/);
  assert.deepEqual(fix[1], { role: 'user', content: 'teh text' });
  assert.match(String(buildWritingAssistMessages('tone', 'x', 'casual')[0].content), /relaxed, casual/);
});

test('model choice: a group, or one catalog model that never falls back', () => {
  assert.deepEqual(validateWritingAssistModel({ group: '@fast' }), { group: '@fast' });
  assert.deepEqual(validateWritingAssistModel({ provider: 'kilo', model: 'nano:free' }), { provider: 'kilo', model: 'nano:free' });
  for (const bad of [null, {}, { group: '@slow' }, { provider: 'evil', model: 'x' }, { provider: 'kilo', model: 'a b' }, { group: '@fast', extra: 1 }]) {
    assert.throws(() => validateWritingAssistModel(bad), /INVALID_ASSIST_MODEL/, JSON.stringify(bad));
  }
  const route = writingAssistRoute({ provider: 'gemini', model: 'flash' }) as any;
  assert.equal(route.candidates.length, 1, 'the owner picked this model: no silent fallback to another');
  assert.equal(writingAssistRoute({ group: '@reasoning' }), '@reasoning');
});

test('config.set accepts only a valid assist.model', () => {
  const global = createTempDb('global');
  try {
    const config = new DbConfigManager(global.db);
    assert.throws(() => config.setConfig('assist.model', JSON.stringify({ provider: 'nope', model: 'x' }), 'owner'), /INVALID_ASSIST_MODEL/);
    config.setConfig('assist.model', JSON.stringify({ group: '@fast' }), 'owner');
    assert.equal(config.getConfig('assist.model'), JSON.stringify({ group: '@fast' }));
  } finally { global.cleanup(); }
});

test('no model set → MODEL_NOT_SET, and nothing is sent to any model', async () => {
  const h = harness((o) => say(['x'], o));
  try {
    await h.run({ requestId: 'r1', action: 'improve', text: 'hello' });
    assert.equal(h.done().error.code, 'MODEL_NOT_SET');
    assert.equal(h.calls.length, 0);
  } finally { h.cleanup(); }
});

test('streams deltas, ends completed, records one estimated assist usage event', async () => {
  const h = harness((o) => say(['Hey, ', 'can you ', 'send it?'], o));
  try {
    h.setModel({ group: '@fast' });
    await h.run({ requestId: 'r2', action: 'fix', text: 'hey can u send it' });
    assert.deepEqual(h.frames.filter((f) => f.type === 'assist.delta').map((f) => f.payload.delta), ['Hey, ', 'can you ', 'send it?']);
    const done = h.done();
    assert.equal(done.status, 'completed');
    assert.equal(done.provider, 'kilo');
    assert.equal(h.calls[0].group, '@fast');
    const summary = h.usage.getSummaryV2();
    assert.equal(summary.totals.calls, 1);
  } finally { h.cleanup(); }
});

test('a one-off model (Test and use) overrides the saved choice for that request only', async () => {
  const h = harness((o) => say(['ok'], o));
  try {
    h.setModel({ group: '@fast' });
    await h.run({ requestId: 'r3', action: 'fix', text: 'tset', model: { provider: 'opencode', model: 'big-pickle' } });
    assert.equal(h.calls[0].group.candidates[0].provider, 'opencode');
    assert.equal(h.done().status, 'completed');
  } finally { h.cleanup(); }
});

test('input cap, empty text, unknown action and missing tone fail before any model call', async () => {
  const h = harness((o) => say(['x'], o));
  try {
    h.setModel({ group: '@fast' });
    const cases: Array<[any, string]> = [
      [{ action: 'improve', text: 'x'.repeat(WRITING_ASSIST_INPUT_CAP + 1) }, 'TEXT_TOO_LONG'],
      [{ action: 'improve', text: '   ' }, 'EMPTY_TEXT'],
      [{ action: 'translate', text: 'x' }, 'INVALID_REQUEST'],
      [{ action: 'tone', text: 'x' }, 'INVALID_REQUEST'],
    ];
    for (const [p, code] of cases) {
      h.frames.length = 0;
      await h.run({ requestId: 'r', ...p });
      assert.equal(h.done().error.code, code);
    }
    assert.equal(h.calls.length, 0);
  } finally { h.cleanup(); }
});

test('output is capped and marked truncated; provider failure never pretends success', async () => {
  const long = harness((o) => say(['a'.repeat(WRITING_ASSIST_OUTPUT_CAP - 2), 'bcdef'], o));
  try {
    long.setModel({ group: '@fast' });
    await long.run({ requestId: 'r4', action: 'improve', text: 'x' });
    assert.equal(long.done().truncated, true);
    assert.equal(long.frames.filter((f) => f.type === 'assist.delta').map((f) => f.payload.delta).join('').length, WRITING_ASSIST_OUTPUT_CAP);
  } finally { long.cleanup(); }
  const broken = harness(async function* (o) { o?.onCandidateUsed?.({ provider: 'kilo', model: 'm' }); throw new ProviderError('kilo', 500, 'down'); });
  try {
    broken.setModel({ group: '@fast' });
    await broken.run({ requestId: 'r5', action: 'improve', text: 'x' });
    assert.equal(broken.done().status, 'failed');
    assert.equal(broken.done().error.code, 'MODEL_UNAVAILABLE');
  } finally { broken.cleanup(); }
});

test('cancel stops the stream and reports CANCELLED', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const h = harness(async function* (o) {
    o?.onCandidateUsed?.({ provider: 'kilo', model: 'm' });
    yield { type: 'text', delta: 'Partial' };
    await gate;
    if (o?.signal?.aborted) throw new ProviderError('kilo', null, 'aborted');
    yield { type: 'text', delta: ' more' };
  });
  try {
    h.setModel({ group: '@fast' });
    const running = h.run({ requestId: 'r6', action: 'improve', text: 'x' });
    await new Promise((r) => setTimeout(r, 10));
    h.cancel('r6');
    release();
    await running;
    assert.equal(h.done().error.code, 'CANCELLED');
  } finally { h.cleanup(); }
});
