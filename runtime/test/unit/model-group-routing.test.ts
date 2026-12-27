import test from 'node:test';
import assert from 'node:assert/strict';
import { Router, resolveModelGroup, streamWithFallback, AllCandidatesFailedError, describeRouteFailure, type ModelGroup } from '../../src/router/index.ts';
import { ProviderError, PROVIDER_ENDPOINTS, type StreamEvent } from '../../src/router/client.ts';
import { ProviderKeyMissingError, resolveApiKey } from '../../src/router/keys.ts';

const messages = [{ role: 'user' as const, content: 'Hello' }];
const key = () => 'test-key';
const success = () => new Response('data: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: [DONE]\n\n');
async function collect(stream: AsyncIterable<StreamEvent>): Promise<string> {
  let output = '';
  for await (const chunk of stream) {
    if (chunk.type === 'text') output += chunk.delta;
  }
  return output;
}

for (const tier of ['@fast', '@reasoning']) {
  test(`resolves ${tier} in prioritized provider order and isolates presets`, () => {
    const group = resolveModelGroup(tier);
    assert.deepEqual(group.candidates.map(c => c.provider), ['opencode', 'kilo', 'gemini', 'nvidia', 'groq', 'openrouter']);
    assert.ok(group.candidates.every(c => c.tier === tier.slice(1)));
    assert.ok(group.candidates.slice(0, 2).every(c => c.isFree));
    group.candidates.length = 0;
    assert.equal(resolveModelGroup(tier).candidates.length, 6);
  });
}

test('resolves custom groups and rejects unknown IDs', () => {
  const group: ModelGroup = { id: 'custom', name: 'Custom', candidates: [{ provider: 'local', model: 'm' }] };
  assert.deepEqual(resolveModelGroup(group), group);
  assert.throws(() => resolveModelGroup('@unknown'), /Unknown model group/);
});

for (const status of [401, 402, 403, 404]) {
  test(`falls back on HTTP ${status} and opens the failed route circuit at once`, async t => {
    const router = new Router();
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async () => ++calls === 1 ? new Response('', { status }) : success());
    assert.equal(await collect(router.streamWithFallback('@fast', messages, { resolveApiKey: key })), 'hello');
    assert.equal(calls, 2);
    const [first, second] = resolveModelGroup('@fast').candidates;
    assert.equal(router.isHealthy('api_provider', first.provider, first.model), false);
    assert.equal(router.getCircuitState('api_provider', second.provider, second.model).failCount, 0);
    router.close();
  });
}

for (const status of [429, 503]) {
  test(`falls back on HTTP ${status} and opens the circuit only after repeated failures`, async t => {
    const router = new Router();
    const [first, second] = resolveModelGroup('@fast').candidates;
    const firstUrl = PROVIDER_ENDPOINTS[first.provider];
    t.mock.method(globalThis, 'fetch', async (url: unknown) => String(url) === firstUrl ? new Response('', { status }) : success());
    for (const failCount of [1, 2]) {
      assert.equal(await collect(router.streamWithFallback('@fast', messages, { resolveApiKey: key })), 'hello');
      assert.equal(router.getCircuitState('api_provider', first.provider, first.model).failCount, failCount);
      assert.equal(router.isHealthy('api_provider', first.provider, first.model), true, 'one bad minute must not bench the provider');
    }
    assert.equal(await collect(router.streamWithFallback('@fast', messages, { resolveApiKey: key })), 'hello');
    assert.equal(router.isHealthy('api_provider', first.provider, first.model), false);
    assert.equal(router.getCircuitState('api_provider', second.provider, second.model).failCount, 0);
    router.close();
  });
}

test('a success between transient failures clears the count', async t => {
  const router = new Router();
  const first = resolveModelGroup('@fast').candidates[0];
  const firstUrl = PROVIDER_ENDPOINTS[first.provider];
  let failing = true;
  t.mock.method(globalThis, 'fetch', async (url: unknown) => failing && String(url) === firstUrl ? new Response('', { status: 429 }) : success());
  await collect(router.streamWithFallback('@fast', messages, { resolveApiKey: key }));
  await collect(router.streamWithFallback('@fast', messages, { resolveApiKey: key }));
  failing = false;
  await collect(router.streamWithFallback('@fast', messages, { resolveApiKey: key }));
  assert.equal(router.getCircuitState('api_provider', first.provider, first.model).failCount, 0);
  router.close();
});

for (const status of [400, 413, 422]) {
  test(`HTTP ${status} refuses one request and leaves the route circuit untouched`, async t => {
    const router = new Router();
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async () => ++calls === 1 ? new Response('', { status }) : success());
    assert.equal(await collect(router.streamWithFallback('@fast', messages, { resolveApiKey: key })), 'hello');
    const first = resolveModelGroup('@fast').candidates[0];
    assert.equal(router.getCircuitState('api_provider', first.provider, first.model).failCount, 0);
    router.close();
  });
}

test('describeRouteFailure names each provider with its own reason', async t => {
  const router = new Router();
  const candidates = resolveModelGroup('@fast').candidates;
  router.recordFailure('api_provider', candidates[0].provider, candidates[0].model, true);
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ error: { code: 'rate_limit_exceeded', message: 'Rate limit reached for sk-abcdefghijklmnopqrstuv' } }), { status: 429 }));
  const resolve = (provider: string) => { if (provider === 'gemini') throw new ProviderKeyMissingError(provider); return 'test-key'; };
  await assert.rejects(collect(router.streamWithFallback('@fast', messages, { resolveApiKey: resolve })), (error) => {
    const text = describeRouteFailure(error, 2000);
    assert.match(text, new RegExp(`${candidates[0].provider}: paused after repeated failures`));
    assert.match(text, /gemini: no API key saved/);
    assert.match(text, /groq: HTTP 429: rate_limit_exceeded: Rate limit reached for \*\*\*/);
    assert.doesNotMatch(text, /sk-abcdefghijkl|test-key/);
    assert.ok(describeRouteFailure(error, 80).length <= 80);
    return true;
  });
  router.close();
});

test('skips unhealthy candidates without resolving a key or fetching', async t => {
  const router = new Router();
  const first = resolveModelGroup('@fast').candidates[0];
  router.recordFailure('api_provider', first.provider, first.model, true);
  const providers: string[] = [];
  t.mock.method(globalThis, 'fetch', async () => success());
  await collect(streamWithFallback('@fast', messages, { router, resolveApiKey: provider => { providers.push(provider); return key(); } }));
  assert.deepEqual(providers, ['kilo']);
});

test('falls back through all six providers including a network failure', async t => {
  const urls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    urls.push(String(url));
    if (urls.length === 1) return new Response('', { status: 429 });
    if (urls.length === 2) return new Response('', { status: 402 });
    if (urls.length === 3) throw new TypeError('fetch failed');
    if (urls.length === 4 || urls.length === 5) return new Response('', { status: 402 });
    return success();
  });
  assert.equal(await collect(streamWithFallback('@reasoning', messages, { router: new Router(), resolveApiKey: key })), 'hello');
  assert.deepEqual(urls, ['opencode', 'kilo', 'gemini', 'nvidia', 'groq', 'openrouter'].map(p => PROVIDER_ENDPOINTS[p]));
});

test('aggregates every failed candidate and HTTP status', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 402 }));
  await assert.rejects(collect(streamWithFallback('@fast', messages, { router: new Router(), resolveApiKey: key })), error => {
    assert.ok(error instanceof AllCandidatesFailedError);
    assert.equal(error.failures.length, 6);
    assert.equal(error.errors.length, 6);
    assert.ok(error.failures.every(f => f.error instanceof ProviderError && f.error.status === 402));
    return true;
  });
});

test('reports circuits skipped when all candidates are unhealthy', async t => {
  const router = new Router();
  for (const c of resolveModelGroup('@fast').candidates) router.recordFailure('api_provider', c.provider, c.model, true);
  const fetch = t.mock.method(globalThis, 'fetch', async () => success());
  await assert.rejects(collect(router.streamWithFallback('@fast', messages, { resolveApiKey: key })), error => {
    assert.ok(error instanceof AllCandidatesFailedError);
    assert.equal(error.failures.length, 6);
    return true;
  });
  assert.equal(fetch.mock.callCount(), 0);
});

test('honors candidate, request and provider URL overrides in that order', async t => {
  const urls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => { urls.push(String(url)); return success(); });
  for (const candidateUrl of ['https://candidate.test/v1', undefined]) {
    const group: ModelGroup = { id: 'custom', name: 'Custom', candidates: [{ provider: 'custom', model: 'm', baseUrl: candidateUrl }] };
    await collect(streamWithFallback(group, messages, { router: new Router(), resolveApiKey: key, baseUrl: 'https://request.test/v1/chat/completions', providerBaseUrls: { custom: 'https://provider.test/v1' } }));
    await collect(streamWithFallback(group, messages, { router: new Router(), resolveApiKey: key, providerBaseUrls: { custom: 'https://provider.test/v1' } }));
  }
  assert.deepEqual(urls, ['https://candidate.test/v1/chat/completions', 'https://candidate.test/v1/chat/completions', 'https://request.test/v1/chat/completions', 'https://provider.test/v1/chat/completions']);
});

test('fails over on permanent HTTP failures and aborts on caller cancellation', async t => {
  const router = new Router();
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 401 }));
  // Every 401 tier (one per candidate) is a failover, not a chain abort: the
  // whole group must be exhausted before the turn fails.
  await assert.rejects(collect(router.streamWithFallback('@fast', messages, { resolveApiKey: key })), error => {
    assert.ok(error instanceof AllCandidatesFailedError);
    assert.equal(error.failures.length, 6);
    return true;
  });
  assert.equal(fetch.mock.callCount(), 6);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(collect(router.streamWithFallback('@fast', messages, { resolveApiKey: key, signal: controller.signal })), { name: 'AbortError' });
  assert.equal(fetch.mock.callCount(), 6);
  const first = resolveModelGroup('@fast').candidates[0];
  assert.equal(router.getCircuitState('api_provider', first.provider, first.model).failCount, 3);
});

test('does not splice a fallback completion into a partially emitted response', async t => {
  let reads = 0;
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    pull(controller) {
      if (reads++ === 0) controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
      else controller.error(new TypeError('connection reset'));
    },
  })));
  const output: string[] = [];
  await assert.rejects(async () => {
    for await (const chunk of streamWithFallback('@fast', messages, { router: new Router(), resolveApiKey: key })) {
      if (chunk.type === 'text') output.push(chunk.delta);
    }
  }, ProviderError);
  assert.deepEqual(output, ['partial']);
  assert.equal(fetch.mock.callCount(), 1);
});

test('resolves new provider environment keys', t => {
  for (const provider of ['opencode', 'kilo', 'nvidia']) {
    const name = `${provider.toUpperCase()}_API_KEY`;
    const previous = process.env[name];
    process.env[name] = 'test-key';
    try {
      assert.equal(resolveApiKey(provider), 'test-key');
    } finally {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    }
  }
});

test('agents independently select a tier, custom group, or individual model', async t => {
  const models: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    models.push((JSON.parse(String(init.body)) as { model: string }).model);
    return success();
  });
  const router = new Router();
  for (const model of ['@fast', { provider: 'gemini', model: 'individual' }, { id: 'custom', name: 'Custom', candidates: [{ provider: 'nvidia', model: 'custom-model' }] }]) {
    assert.equal(await collect(router.streamForAgent({ model }, messages, { resolveApiKey: key })), 'hello');
  }
  assert.deepEqual(models, [resolveModelGroup('@fast').candidates[0].model, 'individual', 'custom-model']);
});

test('opencode and kilo free candidates succeed without an API key (no Authorization header sent)', async t => {
  let capturedHeaders: Record<string, string> | undefined;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    capturedHeaders = (init.headers ?? {}) as Record<string, string>;
    return success();
  });
  const router = new Router();
  const result = await collect(router.streamWithFallback('@fast', messages, {
    resolveApiKey: (provider: string) => {
      throw new Error(`No key for ${provider}`);
    },
  }));
  assert.equal(result, 'hello');
  assert.equal(capturedHeaders?.['Authorization'], undefined);
  router.close();
});

test('a missing key does not prevent using a newly configured provider on the next turn', async t => {
  const router = new Router();
  const group: ModelGroup = { id: 'keyed', name: 'Keyed', candidates: [{ provider: 'gemini', model: 'test-model' }] };
  t.mock.method(globalThis, 'fetch', async () => success());
  await assert.rejects(collect(router.streamWithFallback(group, messages, { resolveApiKey: provider => { throw new ProviderKeyMissingError(provider); } })), AllCandidatesFailedError);
  assert.equal(router.isHealthy('api_provider', 'gemini', 'test-model'), true);
  assert.equal(await collect(router.streamWithFallback(group, messages, { resolveApiKey: key })), 'hello');
});

test('Fast and Pro labels normalize to stable preset IDs without changing tier candidates', () => {
  assert.deepEqual(resolveModelGroup('Fast'), resolveModelGroup('@fast'));
  for (const alias of ['Pro', '@pro', 'reasoning', '@reasoning']) {
    assert.deepEqual(resolveModelGroup(alias), resolveModelGroup('@reasoning'));
  }
});

test('empty successful streams fail over instead of completing a blank answer', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => ++calls === 1 ? new Response('data: [DONE]\n\n') : success());
  assert.equal(await collect(new Router().streamWithFallback('@fast', messages, { resolveApiKey: key })), 'hello');
  assert.equal(calls, 2);
});

test('caller cancellation during a request never penalizes the provider or starts fallback', async t => {
  const controller = new AbortController();
  const router = new Router();
  const fetch = t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    controller.abort();
    throw init.signal?.reason;
  });
  await assert.rejects(collect(router.streamWithFallback('@fast', messages, { resolveApiKey: key, signal: controller.signal })), { name: 'AbortError' });
  assert.equal(fetch.mock.callCount(), 1);
  const candidate = resolveModelGroup('@fast').candidates[0];
  assert.equal(router.getCircuitState('api_provider', candidate.provider, candidate.model).failCount, 0);
});

test('the total group deadline aborts an in-flight candidate and prevents later fallbacks', async t => {
  const router = new Router();
  const keepAlive = setTimeout(() => {}, 1000);
  const fetch = t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    return new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
    });
  });
  try {
    await assert.rejects(collect(router.streamWithFallback('@fast', messages, { resolveApiKey: key, totalTimeoutMs: 10 })), { name: 'TimeoutError' });
    assert.equal(fetch.mock.callCount(), 1);
    const first = resolveModelGroup('@fast').candidates[0];
    assert.equal(router.getCircuitState('api_provider', first.provider, first.model).failCount, 0);
  } finally { clearTimeout(keepAlive); router.close(); }
});

test('a provider that never answers falls back without tripping its circuit', async t => {
  const router = new Router();
  const keepAlive = setTimeout(() => {}, 1000);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    if (++calls > 1) return success();
    return new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
    });
  });
  try {
    assert.equal(await collect(router.streamWithFallback('@fast', messages, { resolveApiKey: key, connectTimeoutMs: 10, totalTimeoutMs: 500 })), 'hello');
    assert.equal(calls, 2);
    const first = resolveModelGroup('@fast').candidates[0];
    assert.equal(router.getCircuitState('api_provider', first.provider, first.model).failCount, 1);
    assert.equal(router.isHealthy('api_provider', first.provider, first.model), true);
  } finally { clearTimeout(keepAlive); router.close(); }
});

test('tool-only completion succeeds without triggering fallback or duplicate completions', async t => {
  const router = new Router();
  let calls = 0;
  const toolCallPayload = 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c_1","function":{"name":"search","arguments":"{}"}}]}}]}\n\ndata: [DONE]\n\n';
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return new Response(toolCallPayload);
  });
  const events: any[] = [];
  for await (const event of router.streamWithFallback('@fast', messages, { resolveApiKey: key })) {
    events.push(event);
  }
  assert.equal(calls, 1, 'should not fall back to second candidate');
  const completes = events.filter((e) => e.type === 'complete');
  assert.equal(completes.length, 1);
  assert.deepEqual(completes[0].toolCalls, [{ callId: 'c_1', name: 'search', arguments: '{}' }]);
});
