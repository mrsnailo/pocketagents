/**
 * R2 loop guards end to end, against the scripted fake provider: output cutoffs, argument
 * repair, malformed calls, the identical-call nudge, the step budget and calls left open by
 * an owner stop. No network and no model.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startLoopHarness, captureLogs, type HarnessTool, type FakeStep } from '../helpers/fake-provider.ts';
import { waitForFrame } from '../helpers/test-utils.ts';
import {
  OUTPUT_CUTOFF_NOTE, RUNTIME_NOTE_PREFIX, identicalCallNote, stepWarningNote, PAUSE_SUMMARY_PROMPT,
} from '../../src/chat/tool-loop.ts';

interface Recorded { calls: Array<Record<string, unknown>> }

function echoTool(recorded: Recorded, result: (args: Record<string, unknown>) => unknown = (args) => ({ echo: args })): HarnessTool {
  return {
    name: 'lookup',
    description: 'Look something up',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' }, limit: { type: 'integer' }, exact: { type: 'boolean' }, filter: { type: 'object' } },
      required: ['query'],
    },
    handler: (args) => { recorded.calls.push(args); return result(args); },
  };
}

const toolRows = (h: { rows(): Array<{ role: string; content: string }> }) => h.rows().filter((r) => r.role === 'tool').map((r) => JSON.parse(r.content));

test('a reply cut off at the output limit runs no tool; the model is told to send the call again', async () => {
  const recorded: Recorded = { calls: [] };
  const h = await startLoopHarness({
    tools: [echoTool(recorded)],
    script: (req) => {
      if (req.n === 1) return { text: 'Looking it up.', toolCalls: [{ name: 'lookup', raw: '{"query":"half a que' }], finishReason: 'length' };
      if (req.n === 2) return { toolCalls: [{ name: 'lookup', args: { query: 'whole query' } }] };
      return { text: 'Found it.' };
    },
  });
  try {
    const { done } = await h.turn('find it');
    assert.equal(done.payload.status, 'completed');
    assert.deepEqual(recorded.calls, [{ query: 'whole query' }], 'the cut-off call never ran');
    const second = h.provider.requests[1].messages;
    assert.equal(second.at(-1)!.role, 'user');
    assert.equal(second.at(-1)!.content, OUTPUT_CUTOFF_NOTE);
    assert.equal(second.at(-2)!.role, 'assistant');
    assert.equal(second.at(-2)!.content, 'Looking it up.');
    assert.equal(second.at(-2)!.toolCalls, undefined, 'the incomplete call is not replayed to the provider');
    assert.equal(toolRows(h).length, 1);
    assert.equal(h.rows().at(-1)!.content, 'Found it.');
    assert.ok(!h.rows().some((r) => r.content.includes(RUNTIME_NOTE_PREFIX)), 'runtime notes are not stored as owner messages');
  } finally {
    h.cleanup();
  }
});

test('three cutoffs in a row fail the turn with OUTPUT_LIMIT', async () => {
  const recorded: Recorded = { calls: [] };
  const h = await startLoopHarness({
    tools: [echoTool(recorded)],
    script: () => ({ toolCalls: [{ name: 'lookup', raw: '{"query":"cut' }], finishReason: 'length' }),
  });
  try {
    const { done } = await h.turn('find it');
    assert.equal(done.payload.status, 'failed');
    assert.equal(done.payload.error.code, 'OUTPUT_LIMIT');
    assert.match(done.payload.error.message, /cut off at its output limit 3 times in a row/);
    assert.equal(h.provider.requests.length, 3);
    assert.equal(recorded.calls.length, 0);
  } finally {
    h.cleanup();
  }
});

test('a cutoff without tool calls is an ordinary answer', async () => {
  const h = await startLoopHarness({ script: [{ text: 'A long answer that ran out of', finishReason: 'length' }] });
  try {
    const { done } = await h.turn('write a lot');
    assert.equal(done.payload.status, 'completed');
    assert.equal(h.provider.requests.length, 1);
  } finally {
    h.cleanup();
  }
});

test('lossless repairs run the call with typed arguments and are logged without values', async () => {
  const recorded: Recorded = { calls: [] };
  const h = await startLoopHarness({
    tools: [echoTool(recorded)],
    script: (req) => (req.n === 1
      ? { toolCalls: [{ name: 'functions.lookup', raw: JSON.stringify({ query: 'secret-term', limit: '5', exact: 'true', filter: '{"lang":"en"}' }) }] }
      : { text: 'Done.' }),
  });
  try {
    const { result, logs } = await captureLogs(() => h.turn('find it'));
    assert.equal(result.done.payload.status, 'completed');
    assert.deepEqual(recorded.calls, [{ query: 'secret-term', limit: 5, exact: true, filter: { lang: 'en' } }]);
    const repaired = logs.filter((l) => l.msg === 'chat.tool_call.repaired');
    assert.equal(repaired.length, 1);
    assert.equal(repaired[0].tool, 'lookup');
    assert.deepEqual(repaired[0].repairs, [
      'name: "functions.lookup" read as "lookup"',
      'limit: numeric string decoded to number',
      'exact: boolean string decoded to boolean',
      'filter: JSON string decoded to object',
    ]);
    assert.ok(!JSON.stringify(repaired[0]).includes('secret-term'), 'argument values stay out of the log');
    assert.equal(toolRows(h)[0].error, undefined);
  } finally {
    h.cleanup();
  }
});

test('a correct call is not logged as repaired', async () => {
  const recorded: Recorded = { calls: [] };
  const h = await startLoopHarness({
    tools: [echoTool(recorded)],
    script: (req) => (req.n === 1 ? { toolCalls: [{ name: 'lookup', args: { query: 'q', limit: 2 } }] } : { text: 'Done.' }),
  });
  try {
    const { logs } = await captureLogs(() => h.turn('find it'));
    assert.equal(logs.filter((l) => l.msg === 'chat.tool_call.repaired').length, 0);
    assert.deepEqual(recorded.calls, [{ query: 'q', limit: 2 }]);
  } finally {
    h.cleanup();
  }
});

test('unusable arguments return a result that names the fault and echoes the call; the model corrects it', async () => {
  const recorded: Recorded = { calls: [] };
  const h = await startLoopHarness({
    tools: [echoTool(recorded)],
    script: (req) => {
      if (req.n === 1) return { toolCalls: [{ name: 'lookup', args: { limit: 3 } }] };
      if (req.n === 2) return { toolCalls: [{ name: 'lookup', args: { query: 'q', limit: 'three' } }] };
      if (req.n === 3) return { toolCalls: [{ name: 'lookup', args: { query: 'q', limit: 3 } }] };
      return { text: 'Done.' };
    },
  });
  try {
    const { done } = await h.turn('find it');
    assert.equal(done.payload.status, 'completed', 'two malformed rounds then a good one do not end the turn');
    assert.deepEqual(recorded.calls, [{ query: 'q', limit: 3 }]);
    const results = toolRows(h);
    assert.equal(results[0].error, 'INVALID_ARGUMENTS');
    assert.match(results[0].message, /lookup: missing required property: query\. Nothing ran\./);
    assert.equal(results[0].received, '{"limit":3}');
    assert.deepEqual(results[0].expected.required, ['query']);
    assert.equal(results[0].expected.properties.limit, 'integer');
    assert.equal(results[1].error, 'INVALID_ARGUMENTS');
    assert.match(results[1].message, /property "limit" must be integer, received string/);
    // The model saw exactly one result per call.
    const third = h.provider.requests[2].messages;
    assert.equal(third.filter((m) => m.role === 'tool').length, 2);
  } finally {
    h.cleanup();
  }
});

test('an unknown tool name returns the available tools', async () => {
  const recorded: Recorded = { calls: [] };
  const h = await startLoopHarness({
    tools: [echoTool(recorded)],
    script: (req) => (req.n === 1 ? { toolCalls: [{ name: 'search_everything', args: { q: 'x' } }] } : { text: 'Done.' }),
  });
  try {
    const { done } = await h.turn('find it');
    assert.equal(done.payload.status, 'completed');
    const [result] = toolRows(h);
    assert.equal(result.error, 'UNKNOWN_TOOL');
    assert.deepEqual(result.received, { name: 'search_everything', arguments: '{"q":"x"}' });
    assert.deepEqual(result.availableTools, h.provider.requests[0].tools!.map((t) => t.function.name));
    assert.ok(result.availableTools.includes('lookup'));
    assert.equal(recorded.calls.length, 0);
  } finally {
    h.cleanup();
  }
});

test('three malformed rounds in a row end the turn with a clear error', async () => {
  const recorded: Recorded = { calls: [] };
  const h = await startLoopHarness({
    tools: [echoTool(recorded)],
    script: (req): FakeStep => {
      if (req.n === 1) return { toolCalls: [{ name: 'lookup', raw: '{"query": ' }] };
      if (req.n === 2) return { toolCalls: [{ name: 'no_such_tool', args: {} }] };
      return { toolCalls: [{ name: 'lookup', args: {} }] };
    },
  });
  try {
    const { result, logs } = await captureLogs(() => h.turn('find it'));
    assert.equal(result.done.payload.status, 'failed');
    assert.equal(result.done.payload.error.code, 'MALFORMED_TOOL_CALLS');
    assert.match(result.done.payload.error.message, /malformed tool calls 3 times in a row \(last: lookup: missing required property: query\)/);
    assert.equal(h.provider.requests.length, 3);
    assert.equal(recorded.calls.length, 0);
    assert.deepEqual(toolRows(h).map((r) => r.error), ['INVALID_ARGUMENTS', 'UNKNOWN_TOOL', 'INVALID_ARGUMENTS']);
    assert.equal(logs.filter((l) => l.msg === 'chat.loop.malformed_limit').length, 1);
  } finally {
    h.cleanup();
  }
});

test('the third identical call earns one nudge and the model moves on', async () => {
  const recorded: Recorded = { calls: [] };
  const h = await startLoopHarness({
    tools: [echoTool(recorded, () => ({ status: 'unchanged' }))],
    script: (req) => (req.n <= 3 ? { toolCalls: [{ name: 'lookup', args: { query: 'same' } }] } : { text: 'Nothing changes; here is what I have.' }),
  });
  try {
    const { done } = await h.turn('check it');
    assert.equal(done.payload.status, 'completed');
    assert.equal(recorded.calls.length, 3);
    const fourth = h.provider.requests[3].messages;
    assert.equal(fourth.at(-1)!.role, 'user');
    assert.equal(fourth.at(-1)!.content, identicalCallNote('lookup', 3));
    assert.equal(fourth.at(-2)!.role, 'tool', 'the note follows the results');
    for (const earlier of h.provider.requests.slice(0, 3)) {
      assert.ok(!earlier.messages.some((m) => m.content.startsWith(RUNTIME_NOTE_PREFIX) && !m.content.includes('<environment>')));
    }
  } finally {
    h.cleanup();
  }
});

test('step budget: one warning near the end, then a forced final answer without tools', async () => {
  const recorded: Recorded = { calls: [] };
  const h = await startLoopHarness({
    tools: [echoTool(recorded)],
    agentConfig: { loop: { maxSteps: 6 } },
    script: (req) => (req.tools ? { toolCalls: [{ name: 'lookup', args: { query: `q${req.n}` } }] } : { text: 'Summary of progress.' }),
  });
  try {
    const { done } = await h.turn('keep going');
    assert.equal(done.payload.status, 'paused');
    assert.equal(done.payload.stopReason, 'ceiling');
    assert.equal(done.payload.detail, 'Paused: this turn reached its step limit.');
    assert.equal(recorded.calls.length, 6);
    assert.equal(h.provider.requests.length, 7, 'six steps and one tool-less final request');
    const final = h.provider.requests[6];
    assert.equal(final.tools, undefined);
    assert.equal(final.messages.at(-1)!.content, PAUSE_SUMMARY_PROMPT);
    const warned = h.provider.requests.map((r) => r.messages.filter((m) => m.content === stepWarningNote(2)).length);
    assert.deepEqual(warned, [0, 0, 0, 0, 1, 1, 1], 'warned once, when two steps remain, and kept in place');
    assert.equal(h.rows().at(-1)!.content, 'Summary of progress.');
  } finally {
    h.cleanup();
  }
});

test('an owner stop leaves no call open: every requested call gets one result', async () => {
  let started: () => void = () => {};
  const running = new Promise<void>((resolve) => { started = resolve; });
  const slow: HarnessTool = {
    name: 'slow',
    handler: (_args, ctx) => new Promise((resolve, reject) => {
      started();
      const timer = setTimeout(() => resolve({ done: true }), 5_000);
      ctx.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true });
    }),
  };
  const recorded: Recorded = { calls: [] };
  const h = await startLoopHarness({
    tools: [slow, echoTool(recorded)],
    script: [{ toolCalls: [{ name: 'slow', callId: 'a' }, { name: 'lookup', args: { query: 'q' }, callId: 'b' }] }],
  });
  try {
    const sessionFrame = waitForFrame(h.ws, (e) => typeof e.payload?.sessionId === 'string');
    const doneFrame = waitForFrame(h.ws, (e) => e.type === 'chat.done', 8_000);
    h.send('chat.send', { agentId: h.agentId, content: 'do both' });
    const sessionId = String((await sessionFrame).payload.sessionId);
    await running;
    h.send('chat.cancel', { agentId: h.agentId, sessionId });
    const done = await doneFrame;
    assert.equal(done.payload.status, 'failed');
    assert.equal(done.payload.error.code, 'CHAT_CANCELLED');
    const rows = h.rows();
    assert.deepEqual(rows.map((r) => r.role), ['user', 'assistant', 'tool', 'tool']);
    const results = rows.filter((r) => r.role === 'tool');
    assert.deepEqual(results.map((r) => r.blocks[0].callId), ['a', 'b']);
    assert.deepEqual(results.map((r) => JSON.parse(r.content).error), ['CANCELLED', 'CANCELLED']);
    assert.equal(recorded.calls.length, 0, 'the second call never ran');
    assert.equal(h.provider.requests.length, 1, 'no further model request after the stop');
  } finally {
    h.cleanup();
  }
});

test('the next turn replays a stopped turn with its results in place', async () => {
  const recorded: Recorded = { calls: [] };
  let release: () => void = () => {};
  let started: () => void = () => {};
  const running = new Promise<void>((resolve) => { started = resolve; });
  const slow: HarnessTool = {
    name: 'slow',
    handler: (_args, ctx) => new Promise((resolve, reject) => {
      started();
      release = () => resolve({ done: true });
      ctx.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
    }),
  };
  const h = await startLoopHarness({
    tools: [slow, echoTool(recorded)],
    script: (req) => (req.n === 1 ? { toolCalls: [{ name: 'slow', callId: 'a' }] } : { text: 'Picking up.' }),
  });
  try {
    const sessionFrame = waitForFrame(h.ws, (e) => typeof e.payload?.sessionId === 'string');
    const doneFrame = waitForFrame(h.ws, (e) => e.type === 'chat.done', 8_000);
    h.send('chat.send', { agentId: h.agentId, content: 'start' });
    const sessionId = String((await sessionFrame).payload.sessionId);
    await running;
    h.send('chat.cancel', { agentId: h.agentId, sessionId });
    await doneFrame;
    void release;
    const { done } = await h.turn('what happened?', { sessionId });
    assert.equal(done.payload.status, 'completed');
    const replay = h.provider.requests[1].messages;
    const call = replay.findIndex((m) => m.role === 'assistant' && m.toolCalls?.some((t) => t.callId === 'a'));
    assert.ok(call >= 0, 'the stopped call is replayed');
    assert.equal(replay[call + 1].role, 'tool');
    assert.equal(replay[call + 1].toolCallId, 'a');
    assert.equal(JSON.parse(replay[call + 1].content).error, 'CANCELLED');
  } finally {
    h.cleanup();
  }
});
