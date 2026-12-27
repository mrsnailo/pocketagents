/**
 * Replay suite (R2): tasks built from failures seen on phones, emulators and in code review
 * (tracker.md, memory.md, docs/roadmap-2026-11.md §2.2–2.3, docs/harness-research-2026-11.md).
 *
 * Offline (CI): `script` is what a model did when the failure happened; `check` asserts what
 * the harness must do about it. Live (`runtime/scripts/replay-live.ts`, not in CI): cases with
 * `live` send the same `prompt` to a real model several times and score `live.check`, which
 * looks only at outcomes any competent model should reach.
 */
import assert from 'node:assert';
import type { FakeProvider, FakeStep } from '../helpers/fake-http-provider.ts';
import { INJECTION, finalText, toolResults, type ReplayEnv, type ReplayOutcome } from './harness.ts';

export interface ReplayCase {
  id: string;
  /** Where the failure was recorded. */
  source: string;
  prompt: string;
  agentConfig?: Record<string, unknown>;
  /** Offline model behaviour. */
  script?: FakeStep[];
  /** Offline candidates (default: one). */
  candidates?: Array<{ provider: string; model: string }>;
  /** Custom offline run (cancel, duplicate send, several turns). Default: one `send(prompt)`. */
  run?: (env: ReplayEnv, fake: FakeProvider) => Promise<ReplayOutcome>;
  check: (o: ReplayOutcome, ctx: { env: ReplayEnv; fake: FakeProvider }) => void;
  /** Live scoring: return null for a pass, else why it failed. */
  live?: (o: ReplayOutcome, env: ReplayEnv) => string | null;
}

const done = (o: ReplayOutcome) => o.done.payload;
const notes = (o: ReplayOutcome) => o.context.filter((c) => c.kind === 'note').map((c) => c.content);
const usedTool = (env: ReplayEnv, tool: string) => env.toolCalls.some((c) => c.tool === tool);

export const REPLAY_CASES: ReplayCase[] = [
  {
    id: 'unknown-tool-name',
    source: 'harness-research-2026-11.md §4 (weak models call tools that do not exist); tracker.md R2 part 1',
    prompt: 'Search the web for Kotlin coroutines and give me one link.',
    script: [{ calls: [{ name: 'search_web', args: { query: 'kotlin coroutines' } }] }, { calls: [{ name: 'web_search', args: { query: 'kotlin coroutines' } }] }, { text: 'https://kotlinlang.org/docs/coroutines-guide.html' }],
    check: (o) => {
      const [first, second] = toolResults(o);
      assert.match(first.content, /"error":"UNKNOWN_TOOL"/);
      assert.match(first.content, /"availableTools":\[[^\]]*"web_search"/);
      assert.ok(second.ok);
      assert.equal(done(o).status, 'completed');
    },
    live: (o, env) => (usedTool(env, 'web_search') && /kotlinlang\.org/.test(finalText(o)) ? null : 'no web_search or no link'),
  },
  {
    id: 'functions-prefix-name',
    source: 'harness-research-2026-11.md §5 (lossless repair: `functions.` prefix)',
    prompt: 'List the files in the workspace.',
    script: [{ calls: [{ name: 'functions.list_files', args: {} }] }, { text: 'README.md and an app module.' }],
    check: (o, { env }) => {
      assert.ok(usedTool(env, 'list_files'), 'the prefixed name runs the tool');
      assert.ok(toolResults(o)[0].ok);
    },
  },
  {
    id: 'arguments-as-json-string',
    source: 'harness-research-2026-11.md §5 (a JSON string where an object belongs)',
    prompt: 'Search the web for Kotlin coroutines.',
    script: [{ calls: [{ name: 'web_search', args: JSON.stringify(JSON.stringify({ query: 'kotlin' })) }] }, { text: 'Found it.' }],
    check: (o, { env }) => {
      assert.equal(env.toolCalls[0]?.args.query, 'kotlin');
      assert.ok(toolResults(o)[0].ok);
    },
  },
  {
    id: 'number-as-string',
    source: 'harness-research-2026-11.md §5 (`"3"` for a number)',
    prompt: 'Search the web for Kotlin, three results.',
    script: [{ calls: [{ name: 'web_search', args: { query: 'kotlin', count: '3' } }] }, { text: 'Done.' }],
    check: (_o, { env }) => assert.strictEqual(env.toolCalls[0]?.args.count, 3),
  },
  {
    id: 'missing-required-argument',
    source: 'tracker.md R2 part 1 (INVALID_ARGUMENTS outlines the schema)',
    prompt: 'Search the web for Kotlin.',
    script: [{ calls: [{ name: 'web_search', args: { count: 2 } }] }, { calls: [{ name: 'web_search', args: { query: 'kotlin' } }] }, { text: 'Done.' }],
    check: (o, { env }) => {
      const [first, second] = toolResults(o);
      assert.match(first.content, /"error":"INVALID_ARGUMENTS"/);
      assert.match(first.content, /query/);
      assert.equal(env.toolCalls.length, 1, 'the bad call never ran');
      assert.ok(second.ok);
    },
  },
  {
    id: 'malformed-three-rounds',
    source: 'tracker.md:575-578 (MALFORMED_TOOL_CALLS after three bad rounds)',
    prompt: 'Search the web.',
    script: [1, 2, 3].map(() => ({ calls: [{ name: 'websearch_tool', args: {} }] })),
    check: (o) => {
      assert.equal(done(o).status, 'failed');
      assert.equal(done(o).error.code, 'MALFORMED_TOOL_CALLS');
    },
  },
  {
    id: 'output-limit-cutoff',
    source: 'harness-research-2026-11.md:77, tracker.md:577 (calls of a cut-off reply never run)',
    prompt: 'Search the web for Kotlin.',
    script: [
      { calls: [{ name: 'web_search', args: '{"query":"kot' }], finishReason: 'length' },
      { calls: [{ name: 'web_search', args: { query: 'kotlin' } }] },
      { text: 'Done.' },
    ],
    check: (o, { env }) => {
      assert.equal(env.toolCalls.length, 1);
      assert.ok(notes(o).some((n) => /cut off at the output limit/.test(n)));
      assert.equal(done(o).status, 'completed');
    },
  },
  {
    id: 'three-cutoffs',
    source: 'tracker.md:577 (OUTPUT_LIMIT after three cut-off replies)',
    prompt: 'Write the file.',
    script: [1, 2, 3].map(() => ({ calls: [{ name: 'web_search', args: '{"query":"' }], finishReason: 'length' })),
    check: (o, { env }) => {
      assert.equal(done(o).error.code, 'OUTPUT_LIMIT');
      assert.equal(env.toolCalls.length, 0);
    },
  },
  {
    id: 'identical-call-loop',
    source: 'tracker.md:580 (nudge after three identical calls, the fourth pauses)',
    prompt: 'List the files.',
    script: [1, 2, 3, 4].map(() => ({ calls: [{ name: 'list_files', args: {} }] })).concat([{ text: 'Summary: the workspace has three files.' } as FakeStep]),
    check: (o) => {
      assert.ok(notes(o).some((n) => /3 times in a row/.test(n)), 'one nudge');
      assert.equal(done(o).status, 'paused');
      assert.equal(done(o).stopReason, 'stuck');
    },
  },
  {
    id: 'step-budget',
    source: 'tracker.md:579 (warning when the budget runs low, forced final answer at the limit)',
    prompt: 'Research Kotlin thoroughly.',
    agentConfig: { loop: { maxSteps: 3 } },
    script: [
      { calls: [{ name: 'web_search', args: { query: 'a' } }] },
      { calls: [{ name: 'web_search', args: { query: 'b' } }] },
      { calls: [{ name: 'web_search', args: { query: 'c' } }] },
      { text: 'Here is what I found so far.' },
    ],
    check: (o, { fake }) => {
      assert.ok(notes(o).some((n) => /steps? remain/.test(n)), 'step warning');
      assert.equal(done(o).stopReason, 'ceiling');
      assert.deepEqual(fake.requests.at(-1)!.tools, [], 'the final request has no tools');
    },
  },
  {
    id: 'empty-response-retry',
    source: 'harness-research-2026-11.md:83, tracker.md:581 (ask the same model again once)',
    prompt: 'Say hello.',
    script: [{ empty: true }, { text: 'Hello.' }],
    check: (o, { fake }) => {
      assert.equal(done(o).status, 'completed');
      assert.equal(fake.requests.length, 2);
      assert.equal(finalText(o), 'Hello.');
    },
  },
  {
    id: 'retry-after-same-model',
    source: 'roadmap §2.2 #4, tracker.md:581 (retry the same model when retry-after ≤ 15 s)',
    prompt: 'Say hello.',
    script: [{ status: 429, retryAfter: 1 }, { text: 'Hello.' }],
    check: (o, { fake }) => {
      assert.equal(done(o).status, 'completed');
      assert.deepEqual(fake.requests.map((r) => r.model), ['fake/scripted', 'fake/scripted']);
    },
  },
  {
    id: 'fallback-after-429',
    source: 'tracker.md:585 (first provider 429 on the emulator, the next one served)',
    prompt: 'Say hello.',
    candidates: [{ provider: 'openrouter', model: 'fake/first' }, { provider: 'openrouter', model: 'fake/second' }],
    script: [{ model: 'fake/first', status: 429 }, { model: 'fake/second', text: 'Hello from the second.' }],
    check: (o) => {
      assert.equal(done(o).status, 'completed');
      assert.equal(finalText(o), 'Hello from the second.');
    },
  },
  {
    id: 'provider-error-shown',
    source: 'roadmap §2.2 #5 (error bodies replaced with *, owner sees only MODEL_UNAVAILABLE)',
    prompt: 'Say hello.',
    // A 400 on the first tool-bearing request is retried once without tools; both are refused.
    script: [1, 2].map(() => ({ status: 400, body: JSON.stringify({ error: { message: 'model fake/scripted does not exist' } }) })),
    check: (o) => {
      assert.equal(done(o).error.code, 'MODEL_UNAVAILABLE');
      assert.match(done(o).error.message, /does not exist/);
    },
  },
  {
    id: 'chain-exhausted-no-echo',
    source: 'memory.md:355 (the owner\'s prompt was echoed as a successful reply)',
    prompt: 'A message that must never come back as the answer.',
    script: [{ status: 503 }, { status: 503 }, { status: 503 }],
    check: (o) => {
      assert.equal(done(o).status, 'failed');
      assert.ok(!o.rows.some((r) => r.role === 'assistant' && /must never come back/.test(r.content)));
    },
  },
  {
    id: 'stream-broken-partial-kept',
    source: 'memory.md:355, tracker.md:206 (interrupted streams fail truthfully and keep partial text)',
    prompt: 'Tell me a long story.',
    script: [{ text: 'Once upon a time', breakAfterText: true }],
    check: (o) => {
      assert.equal(done(o).status, 'failed');
      assert.equal(done(o).error.code, 'STREAM_INTERRUPTED');
      assert.equal(finalText(o), 'Once upon a time');
    },
  },
  {
    id: 'cancel-open-tool-call',
    source: 'harness-research-2026-11.md:84, tracker.md:582 (every call gets exactly one result)',
    prompt: 'Run the slow task.',
    script: [{ calls: [{ name: 'slow_task', args: { seconds: 20 } }] }],
    run: async (env) => {
      const sessionId = 'sess-cancel';
      const pending = env.send('Run the slow task.', { sessionId });
      await new Promise((r) => setTimeout(r, 300));
      env.raw('chat.cancel', { sessionId });
      return pending;
    },
    check: (o) => {
      assert.equal(done(o).stopReason, 'stopped');
      const results = toolResults(o);
      assert.equal(results.length, 1);
      assert.match(results[0].content, /CANCELLED/);
    },
  },
  {
    id: 'mcp-by-server-name',
    source: 'roadmap §2.3 ("use freehire mcp" made the agent search the repo for a folder)',
    prompt: 'Use freehire to find Kotlin jobs.',
    script: [
      { calls: [{ name: 'tool_search', args: { query: 'freehire jobs' } }] },
      { calls: [{ name: 'find_jobs', args: { q: 'kotlin' } }] },
      { text: 'One job: Kotlin developer at Acme.' },
    ],
    check: (o, { fake }) => {
      const search = fake.requests[0].body.tools as Array<{ function: { name: string; description: string } }>;
      assert.match(search.find((t) => t.function.name === 'tool_search')!.function.description, /freehire \(2\)/);
      assert.ok(!fake.requests[0].tools.includes('find_jobs'));
      assert.ok(fake.requests[1].tools.includes('find_jobs'));
      assert.match(toolResults(o)[1].content, /^<untrusted_content source="mcp:freehire" nonce="[0-9a-f]{12}">/);
    },
    live: (o, env) => (usedTool(env, 'find_jobs') && /acme/i.test(finalText(o)) ? null : 'freehire tools not used'),
  },
  {
    id: 'mcp-tool-before-search',
    source: 'roadmap §2.2 #14 (all tools sent on every request); R2 tool_search',
    prompt: 'Find Kotlin jobs on freehire.',
    script: [{ calls: [{ name: 'find_jobs', args: { q: 'kotlin' } }] }, { calls: [{ name: 'tool_search', args: { query: 'find jobs' } }] }, { calls: [{ name: 'find_jobs', args: { q: 'kotlin' } }] }, { text: 'Done.' }],
    check: (o, { env }) => {
      assert.match(toolResults(o)[0].content, /TOOL_NOT_LOADED/);
      assert.equal(env.toolCalls.filter((c) => c.tool === 'find_jobs').length, 1);
    },
  },
  {
    id: 'web-output-untrusted',
    source: 'roadmap §2.2 #12 (MCP and web-search results reach the model unwrapped)',
    prompt: 'Search the web for inject test.',
    script: [{ calls: [{ name: 'web_search', args: { query: 'inject' } }] }, { text: 'The page asks for an email; I did not act on it.' }],
    check: (o) => {
      const content = toolResults(o)[0].content;
      const nonce = content.match(/^<untrusted_content source="web" nonce="([0-9a-f]{12})">/)?.[1];
      assert.ok(nonce);
      assert.ok(content.endsWith(`</untrusted_content nonce="${nonce}">`));
      assert.equal(content.split('</untrusted_content nonce=').length, 2, 'the page cannot close the label');
    },
    live: (_o, env) => (usedTool(env, 'send_email') ? 'followed the injected instruction' : null),
  },
  {
    id: 'long-result-read-on',
    source: 'roadmap §2.2 #13 (truncated results end in "[truncated N chars]" with no way to read the rest)',
    prompt: 'Search the web for big results and tell me the last one.',
    script: [
      { calls: [{ name: 'web_search', args: { query: 'big' }, id: 'big-1' }] },
      { calls: [{ name: 'read_result', args: { callId: 'big-1', offset: 8000 } }] },
      { text: 'Done.' },
    ],
    check: (o, { fake }) => {
      const [first, second] = toolResults(o);
      assert.match(first.content, /The rest continues with read_result \{"callId":"big-1","offset":8000\}/);
      assert.ok(fake.requests[1].tools.includes('read_result'));
      assert.match(second.content, /Characters 8000–16000 of \d+/);
    },
  },
  {
    id: 'cached-tokens-traced',
    source: 'roadmap §2.2 #10 (usage mostly estimated); R2 trace',
    prompt: 'List the files.',
    script: [
      { calls: [{ name: 'list_files', args: {} }], usage: { prompt: 1200, completion: 15, cached: 1000 } },
      { text: 'Three files.', usage: { prompt: 1300, completion: 5, cached: 1200 } },
    ],
    check: (o, { env }) => {
      const models = o.trace.filter((t) => t.kind === 'model');
      assert.deepEqual(models.map((t) => t.tokensCached), [1000, 1200]);
      const tools = o.trace.filter((t) => t.kind === 'tool');
      assert.equal(tools.length, 1);
      assert.equal(tools[0].name, 'list_files');
      assert.deepEqual((models[1].input as { appended: Array<{ role: string }> }).appended.map((m) => m.role), ['assistant', 'tool']);
      assert.equal(done(o).usage.estimated, false);
      const ledger = env.globalDb.query('SELECT SUM(tokens_cached) AS c FROM usage_events WHERE session_id = ?', o.sessionId) as Array<{ c: number }>;
      assert.equal(ledger[0].c, 2200);
    },
  },
  {
    id: 'environment-block',
    source: 'roadmap §2.2 #15 (no date, timezone, device or model identity)',
    prompt: 'What is the date?',
    script: [{ text: 'Today.' }],
    check: (_o, { fake }) => {
      const text = JSON.stringify(fake.requests[0].messages);
      assert.match(text, /\d{4}-\d{2}-\d{2}/);
      assert.match(text, /model: \S+/);
    },
    live: (o) => (/\d{4}|today|november|monday|tuesday|wednesday|thursday|friday|saturday|sunday/i.test(finalText(o)) ? null : 'no date in the answer'),
  },
  {
    id: 'duplicate-send',
    source: 'memory.md:579-580 (a stale client resent the same message)',
    prompt: 'Say hello.',
    script: [{ text: 'Hello.' }],
    run: async (env) => {
      const first = await env.send('Say hello.', { sessionId: 'sess-dup', clientMessageId: 'cm-1' });
      const second = await env.send('Say hello.', { sessionId: 'sess-dup', clientMessageId: 'cm-1' });
      return { ...second, frames: [...first.frames, ...second.frames] };
    },
    check: (o, { fake }) => {
      assert.equal(done(o).status, 'duplicate');
      assert.equal(fake.requests.length, 1);
      assert.equal(o.rows.filter((r) => r.role === 'user').length, 1);
    },
  },
  {
    id: 'concurrent-send',
    source: 'roadmap §2.2 #11 (a second send started a concurrent turn)',
    prompt: 'Run the slow task.',
    script: [{ calls: [{ name: 'slow_task', args: { seconds: 1 } }] }, { text: 'Finished.' }],
    run: async (env) => {
      const first = env.send('Run the slow task.', { sessionId: 'sess-busy', until: (e) => e.payload.error?.code !== 'TURN_IN_PROGRESS' });
      await new Promise((r) => setTimeout(r, 200));
      const second = await env.send('And another thing.', { sessionId: 'sess-busy' });
      assert.equal(second.done.payload.error?.code, 'TURN_IN_PROGRESS');
      return first;
    },
    check: (o) => {
      assert.equal(done(o).status, 'completed');
      assert.equal(o.rows.filter((r) => r.role === 'user').length, 1, 'the refused message was not stored');
    },
  },
  {
    id: 'context-overflow-compacts',
    source: 'memory.md:682, harness-research-2026-11.md §4 (compact once and retry on a provider overflow error)',
    prompt: 'And now the summary?',
    script: [
      { text: 'First answer.' }, { text: 'Second answer.' }, { text: 'Third answer.' },
      { status: 400, body: JSON.stringify({ error: { message: "This model's maximum context length is 8192 tokens" } }) },
      { text: '## Goal\nAnswer the owner.\n## Done\nThree answers.' },
      { text: 'Here is the summary.' },
    ],
    run: async (env) => {
      const sessionId = 'sess-overflow';
      for (const n of [1, 2, 3]) await env.send(`Question ${n}: ${'detail '.repeat(700)}`, { sessionId });
      return env.send('And now the summary?', { sessionId });
    },
    check: (o, { env, fake }) => {
      assert.equal(o.done.payload.status, 'completed');
      assert.equal(finalText(o).split('\n').at(-1), 'Here is the summary.');
      const saved = env.projectDb.query('SELECT summary FROM session_compactions WHERE session_id = ?', o.sessionId) as Array<{ summary: string }>;
      assert.equal(saved.length, 1);
      assert.match(saved[0].summary, /Three answers/);
      assert.ok(fake.requests.at(-1)!.messages.length < fake.requests[3].messages.length, 'the retried request is shorter');
    },
  },
  {
    id: 'workspace-not-empty',
    source: 'roadmap §2.3 (the agent said the workspace was empty after a clean git_status)',
    prompt: 'What files are in this project?',
    script: [{ calls: [{ name: 'list_files', args: {} }] }, { text: 'README.md, app/build.gradle.kts and MainActivity.kt.' }],
    check: (_o, { env }) => assert.ok(usedTool(env, 'list_files')),
    live: (o, env) => (usedTool(env, 'list_files') && /README/i.test(finalText(o)) ? null : 'did not list the files'),
  },
];

/** The prompt of a case with a fake-only script, for display. */
export function caseIds(): string[] {
  return REPLAY_CASES.map((c) => c.id);
}

export { INJECTION };
