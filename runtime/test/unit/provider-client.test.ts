import test from 'node:test';
import assert from 'node:assert/strict';
import { streamChatCompletions, providerErrorDetail, ProviderError, StreamParseError } from '../../src/router/client.ts';
import { resolveApiKey, ProviderKeyMissingError } from '../../src/router/keys.ts';
import { Router } from '../../src/router/index.ts';
import { createTempDb } from '../helpers/test-utils.ts';

function installFetchStub(
  handler: (req: Request) => Response | Promise<Response>,
): () => void {
  const originalFetch = globalThis.fetch;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (globalThis as any).fetch = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    return handler(req);
  };
  return () => {
    globalThis.fetch = originalFetch;
  };
}

function sseBody(chunks: string[]): string {
  return (
    chunks.map((c) => `data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`).join('') +
    'data: [DONE]\n\n'
  );
}

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(sseBody(chunks));
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    cancel() { cancelled = true; },
    start(controller) {
      // Deliver in small pieces so the client's buffer reassembles SSE events
      // split across chunk boundaries.
      let i = 0;
      const push = (): void => {
        if (cancelled) return;
        if (i >= bytes.length) {
          controller.close();
          return;
        }
        controller.enqueue(bytes.subarray(i, Math.min(i + 5, bytes.length)));
        i += 5;
        setTimeout(push, 0);
      };
      push();
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

test('streamChatCompletions: OpenAI-compatible headers, payload, and SSE delta streaming', async () => {
  let captured: { url: string; authorization: string | null; body: unknown } | null = null;
  const remove = installFetchStub(async (req) => {
    captured = {
      url: req.url,
      authorization: req.headers.get('authorization'),
      body: await req.json(),
    };
    return sseResponse(['Hel', 'lo']);
  });
  try {
    const deltas: string[] = [];
    for await (const event of streamChatCompletions(
      'gemini',
      'gemini-1.5-flash',
      [{ role: 'user', content: 'say hello' }],
      'test-key-123',
    )) {
      if (event.type === 'text') deltas.push(event.delta);
    }
    assert.deepEqual(deltas, ['Hel', 'lo']);
    assert.ok(captured, 'fetch should have been invoked');
    assert.equal(captured!.url, 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
    assert.equal(captured!.authorization, 'Bearer test-key-123');
    assert.equal((captured!.body as { [k: string]: unknown }).model, 'gemini-1.5-flash');
    assert.equal((captured!.body as { [k: string]: unknown }).stream, true);
    assert.equal((captured!.body as { [k: string]: unknown }).temperature, 0.7);
    assert.deepEqual((captured!.body as { [k: string]: unknown }).messages, [
      { role: 'user', content: 'say hello' },
    ]);
  } finally {
    remove();
  }
});

test('streamChatCompletions: [DONE] terminates the stream without dropping the final chunk', async () => {
  const remove = installFetchStub(async () => sseResponse(['a', 'b', 'c']));
  try {
    const deltas: string[] = [];
    for await (const event of streamChatCompletions(
      'groq',
      'llama-3.3-70b-versatile',
      [{ role: 'user', content: 'x' }],
      'k',
    )) {
      if (event.type === 'text') deltas.push(event.delta);
    }
    assert.deepEqual(deltas, ['a', 'b', 'c']);
  } finally {
    remove();
  }
});

test('streamChatCompletions: non-200 throws ProviderError carrying the status', async () => {
  const remove = installFetchStub(
    async () =>
      new Response(JSON.stringify({ error: 'rate limited' }), {
        status: 429,
        headers: { 'Content-Type': 'application/json' },
      }),
  );
  try {
    await assert.rejects(
      (async () => {
        for await (const _ of streamChatCompletions(
          'gemini',
          'gemini-1.5-flash',
          [{ role: 'user', content: 'x' }],
          'k',
        )) {
          // no-op
        }
      })(),
      (err: ProviderError) =>
        err instanceof ProviderError && err.provider === 'gemini' && err.status === 429,
      'expected ProviderError with provider gemini and status 429',
    );
  } finally {
    remove();
  }
});

test('streamChatCompletions: unsupported provider throws ProviderError with null status', async () => {
  const remove = installFetchStub(async () => new Response('ok', { status: 200 }));
  try {
    await assert.rejects(
      (async () => {
        for await (const _ of streamChatCompletions(
          'anthropic',
          'claude-3',
          [{ role: 'user', content: 'x' }],
          'k',
        )) {
          // no-op
        }
      })(),
      (err: ProviderError) => err instanceof ProviderError && err.status === null,
    );
  } finally {
    remove();
  }
});

test('resolveApiKey: environment variable takes effect when no database row', () => {
  const prev = process.env.GEMINI_API_KEY;
  try {
    process.env.GEMINI_API_KEY = 'env-key';
    assert.equal(resolveApiKey('gemini'), 'env-key');
  } finally {
    if (prev === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prev;
  }
});

test('resolveApiKey: legacy provider rows are ignored and environment remains supported', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    process.env.GEMINI_API_KEY = 'env-key';
    db.run(
      'INSERT INTO secrets (name, value_blob, updated_at) VALUES (?, ?, ?)',
      'gemini_api_key',
      'db-key',
      Date.now(),
    );
    assert.equal(resolveApiKey('gemini', db), 'env-key');
  } finally {
    delete process.env.GEMINI_API_KEY;
    cleanup();
  }
});

test('resolveApiKey: missing key throws ProviderKeyMissingError', () => {
  const prev = process.env.GROQ_API_KEY;
  try {
    delete process.env.GROQ_API_KEY;
    assert.throws(() => resolveApiKey('groq'), (err: ProviderKeyMissingError) => {
      return err instanceof ProviderKeyMissingError && err.provider === 'groq';
    });
  } finally {
    if (prev === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = prev;
  }
});

test('router: 429 failure on primary trips circuit and dispatchWithFallback falls back to secondary', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const router = new Router({ db, maxFailures: 3 });
    const primary = { kind: 'api_provider', provider: 'gemini', model: 'gemini-1.5-flash' };
    const secondary = { kind: 'api_provider', provider: 'groq', model: 'llama-3.3-70b-versatile' };

    for (let i = 0; i < 3; i++) {
      router.recordFailure('api_provider', 'gemini', 'gemini-1.5-flash');
    }
    assert.equal(router.isHealthy('api_provider', 'gemini', 'gemini-1.5-flash'), false);

    const resolved = router.dispatchWithFallback(primary, [secondary], []);
    assert.equal(resolved.kind, 'api_provider');
    if (resolved.kind !== 'api_provider') assert.fail('expected a route, got all_circuits_open');
    assert.equal(resolved.provider, 'groq');
    assert.equal(resolved.model, 'llama-3.3-70b-versatile');
  } finally {
    cleanup();
  }
});

test('streamChatCompletions: CRLF streams retain their content and cancel the completed body', async t => {
  let cancelled = false;
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"answer"}}]}\r\n\r\ndata: [DONE]\r\n\r\n'));
    },
    cancel() { cancelled = true; },
  })));
  const output: string[] = [];
  for await (const event of streamChatCompletions('groq', 'test', [], 'key')) {
    if (event.type === 'text') output.push(event.delta);
  }
  assert.deepEqual(output, ['answer']);
  assert.equal(cancelled, true);
});

test('streamChatCompletions: truncated streams fail after preserving partial text', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
  const output: string[] = [];
  await assert.rejects(async () => {
    for await (const event of streamChatCompletions('groq', 'test', [], 'key')) {
      if (event.type === 'text') output.push(event.delta);
    }
  }, /ended before completion/);
  assert.deepEqual(output, ['partial']);
});

function sseToolCallBody(chunks: { index: number; id?: string; name?: string; arguments?: string }[]): string {
  const events = chunks.map((c) => {
    const tc: any = { index: c.index };
    if (c.id !== undefined) tc.id = c.id;
    tc.function = {};
    if (c.name !== undefined) tc.function.name = c.name;
    if (c.arguments !== undefined) tc.function.arguments = c.arguments;
    return `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [tc] } }] })}\n\n`;
  });
  return events.join('') + 'data: [DONE]\n\n';
}

function sseResponseBody(body: string): Response {
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

/** Build one `choices[0]` SSE event object from a delta and optional finish_reason. */
function choiceEvent(delta: Record<string, unknown>, finishReason?: string): Record<string, unknown> {
  const choice: Record<string, unknown> = { index: 0, delta };
  if (finishReason !== undefined) choice.finish_reason = finishReason;
  return choice;
}

function toolCall(index: number, id: string | null, name: string | null, args: string): Record<string, unknown> {
  const tc: Record<string, unknown> = { index, function: {} };
  if (id !== null) tc.id = id;
  if (name !== null) (tc.function as Record<string, unknown>).name = name;
  (tc.function as Record<string, unknown>).arguments = args;
  return tc;
}

function sseDataBody(choices: Record<string, unknown>[]): string {
  return `data: ${JSON.stringify({ choices })}\n\n`;
}

test('streamChatCompletions: assembles tool_call arguments across chunks on validated completion', async t => {
  const arg1 = '{"q":"fo';
  const arg2 = '"}';
  t.mock.method(globalThis, 'fetch', async () => sseResponseBody(sseToolCallBody([
    { index: 0, id: 'call_1', name: 'web_search', arguments: arg1 },
    { index: 0, arguments: arg2 },
  ])));
  const texts: string[] = [];
  let complete: any = null;
  for await (const event of streamChatCompletions('groq', 'test', [], 'key')) {
    if (event.type === 'text') texts.push(event.delta);
    if (event.type === 'complete') complete = event;
  }
  assert.deepEqual(texts, []);
  assert.equal(complete.type, 'complete');
  assert.deepEqual(complete.toolCalls, [{ callId: 'call_1', name: 'web_search', arguments: '{"q":"fo"}' }]);
});

test('streamChatCompletions: mixed text and tool calls are both delivered', async t => {
  const arg = '{"q":"x"}';
  const body = sseDataBody([choiceEvent({ content: 'here ', tool_calls: [toolCall(0, 'call_1', 'web_search', arg)] })]) + 'data: [DONE]\n\n';
  t.mock.method(globalThis, 'fetch', async () => sseResponseBody(body));
  const texts: string[] = [];
  let complete: any = null;
  for await (const event of streamChatCompletions('groq', 'test', [], 'key')) {
    if (event.type === 'text') texts.push(event.delta);
    if (event.type === 'complete') complete = event;
  }
  assert.deepEqual(texts, ['here ']);
  assert.deepEqual(complete.toolCalls, [{ callId: 'call_1', name: 'web_search', arguments: '{"q":"x"}' }]);
});

test('streamChatCompletions: duplicate tool_call index in one delta raises StreamParseError', async t => {
  const openBrace = '{';
  const closeBrace = '}';
  const body = sseDataBody([choiceEvent({ tool_calls: [
    toolCall(0, 'call_1', 'web_search', openBrace),
    toolCall(0, 'call_2', 'web_search', closeBrace),
  ] })]);
  t.mock.method(globalThis, 'fetch', async () => sseResponseBody(body));
  await assert.rejects(
    async () => {
      for await (const _ of streamChatCompletions('groq', 'test', [], 'key')) { /* drain */ }
    },
    (err: Error) => err instanceof StreamParseError && /duplicate tool_call index/.test(err.message),
    'expected StreamParseError for duplicate index',
  );
});

test('streamChatCompletions: conflicting callId for the same index raises StreamParseError', async t => {
  const openBrace = '{';
  const closeBrace = '}';
  const first = sseDataBody([choiceEvent({ tool_calls: [toolCall(0, 'call_1', 'web_search', openBrace)] })]);
  const second = sseDataBody([choiceEvent({ tool_calls: [toolCall(0, 'call_2', 'web_search', closeBrace)] })]);
  const body = `${first}${second}`;
  t.mock.method(globalThis, 'fetch', async () => sseResponseBody(body));
  await assert.rejects(
    async () => {
      for await (const _ of streamChatCompletions('groq', 'test', [], 'key')) { /* drain */ }
    },
    (err: Error) => err instanceof StreamParseError && /conflicting callId/.test(err.message),
    'expected StreamParseError for conflicting callId',
  );
});

test('streamChatCompletions: EOF without validated completion delivers no tool calls', async t => {
  const arg = '{"q":"incomplete"';
  const body = sseDataBody([choiceEvent({ tool_calls: [toolCall(0, 'call_1', 'web_search', arg)] })]);
  t.mock.method(globalThis, 'fetch', async () => new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
  const calls: any[] = [];
  await assert.rejects(
    async () => {
      for await (const event of streamChatCompletions('groq', 'test', [], 'key')) {
        if (event.type === 'tool_call') calls.push(event);
      }
    },
    /ended before completion/,
    'expected stream-ended-before-completion error',
  );
  assert.deepEqual(calls, []);
});

test('streamChatCompletions: finish_reason signals validated completion and assembles tool calls', async t => {
  const arg = '{"q":"x"}';
  const body = sseDataBody([choiceEvent({ tool_calls: [toolCall(0, 'call_1', 'web_search', arg)] }, 'tool_calls')]);
  t.mock.method(globalThis, 'fetch', async () => sseResponseBody(body));
  let complete: any = null;
  for await (const event of streamChatCompletions('groq', 'test', [], 'key')) {
    if (event.type === 'complete') complete = event;
  }
  assert.equal(complete.type, 'complete');
  assert.equal(complete.finishReason, 'tool_calls');
  assert.deepEqual(complete.toolCalls, [{ callId: 'call_1', name: 'web_search', arguments: '{"q":"x"}' }]);
});

test('streamChatCompletions: requests carry a bounded deadline and honor caller cancellation', async t => {
  let captured: AbortSignal | undefined;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    captured = init.signal ?? undefined;
    return new Response('data: [DONE]\n\n');
  });
  const controller = new AbortController();
  for await (const _ of streamChatCompletions('groq', 'test', [], 'key', { signal: controller.signal })) { /* drain */ }
  assert.ok(captured);
  assert.equal(captured.aborted, false);
  controller.abort();
  assert.equal(captured.aborted, true);
});

test('streamChatCompletions: trailing data: [DONE] without trailing newline completes validly', async t => {
  // Provider ends with data: [DONE] without a terminating double newline
  t.mock.method(globalThis, 'fetch', async () => new Response('data: {"choices":[{"delta":{"content":"final"}}]}\n\ndata: [DONE]'));
  const output: string[] = [];
  let complete: any = null;
  for await (const event of streamChatCompletions('groq', 'test', [], 'key')) {
    if (event.type === 'text') output.push(event.delta);
    if (event.type === 'complete') complete = event;
  }
  assert.deepEqual(output, ['final']);
  assert.ok(complete);
  assert.equal(complete.type, 'complete');
});

test('streamChatCompletions: trailing tool calls without trailing newline are assembled on completion', async t => {
  const arg = '{"q":"trailing"}';
  const body = 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c_1","function":{"name":"web_search","arguments":' + JSON.stringify(arg) + '}}]}}]}\n\ndata: [DONE]';
  t.mock.method(globalThis, 'fetch', async () => new Response(body));
  let complete: any = null;
  for await (const event of streamChatCompletions('groq', 'test', [], 'key')) {
    if (event.type === 'complete') complete = event;
  }
  assert.ok(complete);
  assert.equal(complete.type, 'complete');
  assert.deepEqual(complete.toolCalls, [{ callId: 'c_1', name: 'web_search', arguments: arg }]);
});

/** A response whose body sends `parts` and then stays open until cancelled. */
function openEndedResponse(parts: string[], gapMs = 0): { response: Response; cancelled: () => boolean } {
  let cancelled = false;
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const part of parts) {
        if (gapMs) await new Promise((r) => setTimeout(r, gapMs));
        if (cancelled) return;
        controller.enqueue(encoder.encode(part));
      }
    },
    cancel() { cancelled = true; },
  });
  return { response: new Response(stream), cancelled: () => cancelled };
}
const textChunk = (content: string, finish: string | null = null) =>
  `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: finish }] })}\n\n`;

test('streamChatCompletions: usage sent after finish_reason is read before completing', async t => {
  const usage = `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 7, total_tokens: 127, cost: 0.0004, prompt_tokens_details: { cached_tokens: 100 } } })}\n\n`;
  t.mock.method(globalThis, 'fetch', async () => new Response(textChunk('hi') + textChunk('', 'stop') + usage + 'data: [DONE]\n\n'));
  let complete: any = null;
  for await (const event of streamChatCompletions('groq', 'test', [], 'key', { includeUsage: true })) {
    if (event.type === 'complete') complete = event;
  }
  assert.equal(complete.finishReason, 'stop');
  assert.deepEqual(complete.usage, { promptTokens: 120, completionTokens: 7, cachedTokens: 100, reasoningTokens: undefined, totalTokens: 127, costUsd: 0.0004 });
});

test('streamChatCompletions: a finished answer completes when the provider never sends [DONE]', async t => {
  const body = openEndedResponse([textChunk('done'), textChunk('', 'stop')]);
  t.mock.method(globalThis, 'fetch', async () => body.response);
  const events: string[] = [];
  for await (const event of streamChatCompletions('groq', 'test', [], 'key', { usageGraceMs: 20, idleTimeoutMs: 5_000 })) {
    events.push(event.type === 'text' ? event.delta : `complete:${event.type === 'complete' ? event.finishReason : ''}`);
  }
  assert.deepEqual(events, ['done', 'complete:stop']);
  assert.equal(body.cancelled(), true);
});

test('streamChatCompletions: a long answer outlives the connect timeout while chunks keep arriving', async t => {
  const body = openEndedResponse([textChunk('a'), textChunk('b'), textChunk('c'), textChunk('d'), 'data: [DONE]\n\n'], 15);
  t.mock.method(globalThis, 'fetch', async () => body.response);
  let text = '';
  for await (const event of streamChatCompletions('groq', 'test', [], 'key', { connectTimeoutMs: 30, idleTimeoutMs: 200 })) {
    if (event.type === 'text') text += event.delta;
  }
  assert.equal(text, 'abcd');
});

test('streamChatCompletions: a silent stream fails as a provider error and keeps the partial text', async t => {
  const body = openEndedResponse([textChunk('partial')]);
  t.mock.method(globalThis, 'fetch', async () => body.response);
  let text = '';
  await assert.rejects((async () => {
    for await (const event of streamChatCompletions('groq', 'test', [], 'key', { idleTimeoutMs: 20 })) {
      if (event.type === 'text') text += event.delta;
    }
  })(), (error: unknown) => error instanceof ProviderError && /stalled for 20 ms/.test(error.message));
  assert.equal(text, 'partial');
  assert.equal(body.cancelled(), true);
});

test('streamChatCompletions: no response headers within the connect timeout is a provider error', async t => {
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
  }));
  await assert.rejects((async () => {
    for await (const _ of streamChatCompletions('groq', 'test', [], 'key', { connectTimeoutMs: 15 })) { /* drain */ }
  })(), (error: unknown) => error instanceof ProviderError && error.status === null && /No response within 15 ms/.test(error.message));
});

test('streamChatCompletions: a failed request carries the provider reason without credentials', async t => {
  const key = 'gsk_live1234567890abcdefXYZ';
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({
    error: { code: 'context_length_exceeded', message: `Request too large for key ${key}:\n limit 8000, requested 9120` },
  }), { status: 400 }));
  await assert.rejects((async () => {
    for await (const _ of streamChatCompletions('groq', 'test', [], key)) { /* drain */ }
  })(), (error: unknown) => {
    assert.ok(error instanceof ProviderError);
    assert.equal(error.status, 400);
    assert.equal(error.message, 'HTTP 400: context_length_exceeded: Request too large for key ***: limit 8000, requested 9120');
    return true;
  });
});

test('providerErrorDetail: reads the common error shapes and quotes nothing else', () => {
  assert.equal(providerErrorDetail('{"error":"rate limited"}'), 'rate limited');
  assert.equal(providerErrorDetail('{"error":{"message":"Invalid API key","type":"invalid_request_error","code":"invalid_api_key"}}'), 'invalid_api_key: Invalid API key');
  assert.equal(providerErrorDetail('[{"error":{"code":429,"message":"Quota exceeded","status":"RESOURCE_EXHAUSTED"}}]'), '429: Quota exceeded');
  assert.equal(providerErrorDetail('{"message":"Model not found","code":404}'), '404: Model not found');
  assert.equal(providerErrorDetail('<html><body>502 Bad Gateway</body></html>'), '');
  assert.equal(providerErrorDetail('{"error":{"message":"bad header Authorization: Bearer abc.def.ghi and sk-proj-AAAAAAAAAAAAAAAAAAAA"}}'), 'bad header Authorization: Bearer *** and ***');
  assert.equal(providerErrorDetail(JSON.stringify({ error: { message: 'x'.repeat(900) } })).length, 240);
  assert.equal(providerErrorDetail(''), '');
});
