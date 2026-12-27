import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildToolRequest, parseToolCallArguments, toolResultContent, toolResultSummary,
  waitForApprovalDecision, LOOP_RUNAWAY_CEILING, DEFAULT_TURN_TOKEN_BUDGET, CONSECUTIVE_TOOL_ERROR_LIMIT, TOOL_RESULT_CONTENT_CAP,
  TOOL_TEXT_RESULT_CAP,
} from '../../src/chat/tool-loop.ts';
import { streamChatCompletions, toWireMessages, type ChatMessage } from '../../src/router/client.ts';
import { streamWithFallback, type ModelGroup } from '../../src/router/model-groups.ts';

function installFetchStub(
  handler: (req: Request) => Response | Promise<Response>,
): { requests: Request[]; remove: () => void } {
  const originalFetch = globalThis.fetch;
  const requests: Request[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (globalThis as any).fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    requests.push(req);
    return handler(req);
  };
  return { requests, remove: () => { globalThis.fetch = originalFetch; } };
}

function sse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const body = chunks
    .map((c) => `data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`)
    .join('') + 'data: [DONE]\n\n';
  const bytes = encoder.encode(body);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

test('buildToolRequest uses bare, rule-valid wire names and keeps an executable index', () => {
  // Live finding: `<uuid>.<tool>` names violate ^[a-zA-Z0-9_-]{1,64}$ (Kilo 400s)
  // and models call the bare name anyway, so wire names are bare when unique.
  const { tools, index } = buildToolRequest([
    { serverId: 'web-search', tool: 'web_search', name: 'web_search', description: 'search', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
    { serverId: 'web-search', tool: 'web_search', name: 'web_search', description: 'dup' },
    { serverId: 'git', tool: 'git_status', name: 'git_status', inputSchema: null },
    { serverId: '', tool: 'bad', name: 'bad' },
  ]);
  assert.equal(tools.length, 2);
  // R2: tools are sent in name order, whatever order the servers listed them in.
  assert.equal(tools[0].function.name, 'git_status');
  assert.equal(tools[1].function.name, 'web_search');
  assert.deepEqual(tools[0].function.parameters, { type: 'object', properties: {} });
  assert.equal(index.get('web_search')?.serverId, 'web-search');
  assert.equal(index.get('git_status')?.tool, 'git_status');
});

test('buildToolRequest leads a connected server\'s tool descriptions with the server name', () => {
  const { tools } = buildToolRequest([
    { serverId: 's1', serverName: 'freehire', connected: true, tool: 'search_jobs', name: 'search_jobs', description: 'Search job posts' },
    { serverId: 's1', serverName: 'free]hire\n[x', connected: true, tool: 'get_job', name: 'get_job' },
    { serverId: 's2', serverName: 'git', tool: 'git_status', name: 'git_status', description: 'Show status' },
  ]);
  const described = new Map(tools.map((t) => [t.function.name, t.function.description]));
  assert.equal(described.get('search_jobs'), '[freehire] Search job posts');
  assert.equal(described.get('get_job'), '[free hire x] Tool get_job');
  // Built-in tools keep their description as written.
  assert.equal(described.get('git_status'), 'Show status');
});

test('parseToolCallArguments accepts empty/object JSON and rejects malformed arrays', () => {
  assert.deepEqual(parseToolCallArguments({ callId: 'c', name: 't', arguments: '' }), { ok: true, args: {} });
  assert.deepEqual(parseToolCallArguments({ callId: 'c', name: 't', arguments: '{"query":"x"}' }), { ok: true, args: { query: 'x' } });
  const badJson = parseToolCallArguments({ callId: 'c', name: 't', arguments: '{oops' });
  assert.equal(badJson.ok, false);
  const arr = parseToolCallArguments({ callId: 'c', name: 't', arguments: '[1,2]' });
  assert.equal(arr.ok, false);
});

test('toolResultContent tells the model what a runtime refusal means and what to do next', () => {
  for (const code of ['APPROVAL_DENIED', 'APPROVAL_EXPIRED', 'APPROVAL_UNAVAILABLE', 'AGENT_TOOL_NOT_GRANTED', 'AGENT_MCP_NOT_ATTACHED', 'TOOL_DISABLED']) {
    const refusal = toolResultContent({ ok: false, status: 'error', error: code });
    assert.equal(refusal.ok, false);
    const body = JSON.parse(refusal.content);
    assert.equal(body.error, code, 'the code stays machine-readable');
    assert.ok(body.hint.length > 40 && /owner/.test(body.hint), `${code} explains itself`);
    // The owner-facing chip keeps the bare code, which the app turns into a sentence.
    assert.equal(toolResultSummary({ ok: false, status: 'error', error: code }), code);
  }
  assert.match(JSON.parse(toolResultContent({ ok: false, status: 'error', error: 'APPROVAL_DENIED' }).content).hint, /Do not repeat the same call/);
  // A tool's own error is passed through untouched.
  assert.equal(toolResultContent({ ok: false, status: 'error', error: 'BRANCH_NOT_FOUND: x' }).content, '{"error":"BRANCH_NOT_FOUND: x"}');
});

test('toolResultContent preserves failure truth and caps success payloads', () => {
  const failure = toolResultContent({ ok: false, status: 'error', error: 'BRAVE_API_KEY_MISSING' });
  assert.equal(failure.ok, false);
  assert.deepEqual(JSON.parse(failure.content), { error: 'BRAVE_API_KEY_MISSING' });

  const success = toolResultContent({ ok: true, status: 'ok', result: { results: [1, 2, 3] } });
  assert.equal(success.ok, true);
  assert.deepEqual(JSON.parse(success.content), { results: [1, 2, 3] });

  const big = toolResultContent({ ok: true, status: 'ok', result: 'x'.repeat(TOOL_RESULT_CONTENT_CAP + 100) });
  assert.ok(big.content.startsWith('x'.repeat(TOOL_RESULT_CONTENT_CAP)));
  assert.ok(big.content.endsWith('…[truncated 100 chars]'));
});

test('toolResultContent sends text-rendering tools (browser) as plain text, not escaped JSON', () => {
  const page = 'Page: Hacker News\n\nText:\n1. RIP, Harvest 512 points | 230 comments';
  const r = toolResultContent({ ok: true, status: 'ok', result: { ok: true, status: 'ok', taskId: 't1', text: page, data: { big: 'x'.repeat(50_000) } } });
  assert.equal(r.ok, true);
  assert.equal(r.content, `ok: true · status: ok · taskId: t1\n${page}`);
  const failed = toolResultContent({ ok: true, status: 'ok', result: { ok: false, status: 'error', error: 'NO_PAGE', text: 'Action failed: NO_PAGE' } });
  assert.equal(failed.ok, false);
  assert.match(failed.content, /^ok: false · status: error · error: NO_PAGE\nAction failed: NO_PAGE$/);
  const long = toolResultContent({ ok: true, status: 'ok', result: { text: 'y'.repeat(TOOL_TEXT_RESULT_CAP + 5) } });
  assert.match(long.content, /…\[truncated \d+ chars\]$/);
});

test('toolResultSummary produces the chip preview (counts for result lists)', () => {
  assert.equal(toolResultSummary({ ok: true, status: 'ok', result: { results: new Array(18).fill(0) } }), '18 RESULTS');
  assert.equal(toolResultSummary({ ok: true, status: 'ok', result: ['a', 'b'] }), '2 RESULTS');
  assert.equal(toolResultSummary({ ok: true, status: 'ok', result: 'plain text' }), 'plain text');
  assert.equal(toolResultSummary({ ok: false, status: 'error', error: 'denied' }), 'DENIED');
});

test('waitForApprovalDecision resolves approved/rejected/expired from the record', async () => {
  const manager = (status: string | undefined) => ({
    get: () => (status === undefined ? undefined : { status }),
    sweepExpired: () => {},
  });
  assert.equal(await waitForApprovalDecision(manager('approved'), 'a', Date.now() + 5_000, undefined), 'approved');
  assert.equal(await waitForApprovalDecision(manager('rejected'), 'a', Date.now() + 5_000, undefined), 'denied');
  assert.equal(await waitForApprovalDecision(manager('edited'), 'a', Date.now() + 5_000, undefined), 'denied');
  assert.equal(await waitForApprovalDecision(manager('expired'), 'a', Date.now() + 5_000, undefined), 'expired');
  assert.equal(await waitForApprovalDecision(manager(undefined), 'a', Date.now() + 5_000, undefined), 'denied');
  const controller = new AbortController();
  controller.abort();
  assert.equal(await waitForApprovalDecision(manager('pending'), 'a', Date.now() + 5_000, controller.signal), 'denied');
});

test('B7 guard constants match the termination design (no step caps)', () => {
  // The M1 ≤4 request / ≤6 execution caps are retired (design §3.4).
  assert.equal(LOOP_RUNAWAY_CEILING, 200);
  assert.equal(DEFAULT_TURN_TOKEN_BUDGET, 1_500_000);
  assert.equal(CONSECUTIVE_TOOL_ERROR_LIMIT, 3);
});

test('toWireMessages emits OpenAI tool-call anatomy without mutating plain turns', () => {
  const messages: ChatMessage[] = [
    { role: 'system', content: 's' },
    { role: 'user', content: 'u' },
    { role: 'assistant', content: '', toolCalls: [{ callId: 'call-1', name: 'web-search.web_search', arguments: '{"query":"x"}' }] },
    { role: 'tool', content: '{"results":[]}', toolCallId: 'call-1' },
  ];
  assert.deepEqual(toWireMessages(messages), [
    { role: 'system', content: 's' },
    { role: 'user', content: 'u' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'web-search.web_search', arguments: '{"query":"x"}' } }],
    },
    { role: 'tool', content: '{"results":[]}', tool_call_id: 'call-1' },
  ]);
});

test('streamChatCompletions sends the tools body parameter when offered', async () => {
  let captured: unknown = null;
  const stub = installFetchStub(async (req) => {
    captured = await req.json();
    return sse(['ok']);
  });
  try {
    for await (const _event of streamChatCompletions('gemini', 'gemini-1.5-flash', [{ role: 'user', content: 'hi' }], 'k', {
      tools: [{ type: 'function', function: { name: 'web-search.web_search', parameters: { type: 'object', properties: {} } } }],
    })) { /* drain */ }
  } finally {
    stub.remove();
  }
  const body = captured as { tools?: unknown; tool_choice?: unknown; messages?: unknown };
  assert.equal((body.tools as unknown[]).length, 1);
  assert.equal(body.tool_choice, 'auto');
  assert.deepEqual(body.messages, [{ role: 'user', content: 'hi' }]);
});

test('streamWithFallback pinCandidate requests the pinned candidate first', async () => {
  const requested: string[] = [];
  const stub = installFetchStub(async (req) => {
    const body = await req.json() as { model: string };
    requested.push(body.model);
    return sse(['pong']);
  });
  const group: ModelGroup = {
    id: 'test',
    name: 'test',
    candidates: [
      { provider: 'gemini', model: 'first-model' },
      { provider: 'nvidia', model: 'pinned-model' },
    ],
  };
  try {
    for await (const _event of streamWithFallback(group, [{ role: 'user', content: 'hi' }], {
      resolveApiKey: () => 'k',
      pinCandidate: { provider: 'nvidia', model: 'pinned-model' },
    })) { /* drain */ }
  } finally {
    stub.remove();
  }
  assert.deepEqual(requested, ['pinned-model']);
});
