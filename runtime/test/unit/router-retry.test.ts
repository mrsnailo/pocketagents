/**
 * R2 loop guards in the router: an empty response is asked for again once, a short
 * `retry-after` is honoured on the same candidate, and when every candidate failed the
 * rate-limited ones get one more pass after a delay. Waits are injected; no real sleeping.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Router, streamWithFallback, AllCandidatesFailedError, type ModelGroup } from '../../src/router/index.ts';
import { RETRY_AFTER_MAX_WAIT_MS, RETRY_PASS_DELAY_MS } from '../../src/router/model-groups.ts';
import type { StreamEvent } from '../../src/router/client.ts';

const messages = [{ role: 'user' as const, content: 'Hello' }];
const key = () => 'test-key';
const success = (text = 'hello') => new Response(`data: {"choices":[{"delta":{"content":"${text}"}}]}\n\ndata: [DONE]\n\n`);
const empty = () => new Response('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
const limited = (headers: Record<string, string> = {}) => new Response('', { status: 429, headers });

const A = { provider: 'groq', model: 'model-a' };
const B = { provider: 'nvidia', model: 'model-b' };
const one: ModelGroup = { id: 'one', name: 'One', candidates: [A] };
const two: ModelGroup = { id: 'two', name: 'Two', candidates: [A, B] };

async function collect(stream: AsyncIterable<StreamEvent>): Promise<string> {
  let output = '';
  for await (const chunk of stream) if (chunk.type === 'text') output += chunk.delta;
  return output;
}

function waits(): { sleep: (ms: number) => Promise<void>; slept: number[] } {
  const slept: number[] = [];
  return { slept, sleep: async (ms) => { slept.push(ms); } };
}

test('an empty response is asked for again once on the same candidate, without waiting', async (t) => {
  const router = new Router();
  const { sleep, slept } = waits();
  const urls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: unknown) => { urls.push(String(url)); return urls.length === 1 ? empty() : success(); });
  assert.equal(await collect(streamWithFallback(two, messages, { router, resolveApiKey: key, sleep })), 'hello');
  assert.equal(urls.length, 2);
  assert.equal(urls[0], urls[1], 'same candidate');
  assert.deepEqual(slept, []);
  assert.equal(router.getCircuitState('api_provider', A.provider, A.model).failCount, 0);
  router.close();
});

test('a second empty response fails over to the next candidate', async (t) => {
  const router = new Router();
  const { sleep } = waits();
  const urls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: unknown) => { urls.push(String(url)); return urls.length <= 2 ? empty() : success('from b'); });
  assert.equal(await collect(streamWithFallback(two, messages, { router, resolveApiKey: key, sleep })), 'from b');
  assert.equal(urls.length, 3);
  assert.notEqual(urls[2], urls[0]);
  router.close();
});

test('a short retry-after is waited for and the same candidate is asked again', async (t) => {
  const router = new Router();
  const { sleep, slept } = waits();
  const urls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: unknown) => { urls.push(String(url)); return urls.length === 1 ? limited({ 'retry-after': '2' }) : success(); });
  assert.equal(await collect(streamWithFallback(two, messages, { router, resolveApiKey: key, sleep })), 'hello');
  assert.deepEqual(slept, [2000]);
  assert.equal(urls[0], urls[1]);
  assert.equal(router.getCircuitState('api_provider', A.provider, A.model).failCount, 0, 'a served retry is not a failure');
  router.close();
});

test('a retry-after longer than the cap fails over at once', async (t) => {
  const router = new Router();
  const { sleep, slept } = waits();
  const urls: string[] = [];
  const long = String(RETRY_AFTER_MAX_WAIT_MS / 1000 + 60);
  t.mock.method(globalThis, 'fetch', async (url: unknown) => { urls.push(String(url)); return urls.length === 1 ? limited({ 'retry-after': long }) : success('from b'); });
  assert.equal(await collect(streamWithFallback(two, messages, { router, resolveApiKey: key, sleep })), 'from b');
  assert.deepEqual(slept, []);
  assert.equal(urls.length, 2);
  router.close();
});

test('a 429 without retry-after fails over at once when another candidate can serve', async (t) => {
  const router = new Router();
  const { sleep, slept } = waits();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => (++calls === 1 ? limited() : success('from b')));
  assert.equal(await collect(streamWithFallback(two, messages, { router, resolveApiKey: key, sleep })), 'from b');
  assert.deepEqual(slept, []);
  assert.equal(calls, 2);
  router.close();
});

test('when every candidate was rate limited they get one more pass after the default delay', async (t) => {
  const router = new Router();
  const { sleep, slept } = waits();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => (++calls <= 2 ? limited() : success()));
  assert.equal(await collect(streamWithFallback(two, messages, { router, resolveApiKey: key, sleep })), 'hello');
  assert.deepEqual(slept, [RETRY_PASS_DELAY_MS]);
  assert.equal(calls, 3);
  router.close();
});

test('the extra pass happens once, counts once against the circuit and reports each candidate once', async (t) => {
  const router = new Router();
  const { sleep, slept } = waits();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return new Response('', { status: 503 }); });
  await assert.rejects(collect(streamWithFallback(two, messages, { router, resolveApiKey: key, sleep })), (error) => {
    assert.ok(error instanceof AllCandidatesFailedError);
    assert.equal(error.failures.length, 2);
    return true;
  });
  assert.equal(calls, 4, 'two passes over two candidates');
  assert.deepEqual(slept, [RETRY_PASS_DELAY_MS]);
  assert.equal(router.getCircuitState('api_provider', A.provider, A.model).failCount, 1);
  router.close();
});

test('a failure that is not transient gets no second pass', async (t) => {
  const router = new Router();
  const { sleep, slept } = waits();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return new Response('', { status: 401 }); });
  await assert.rejects(collect(streamWithFallback(one, messages, { router, resolveApiKey: key, sleep })), AllCandidatesFailedError);
  assert.equal(calls, 1);
  assert.deepEqual(slept, []);
  router.close();
});

test('cancel during a retry wait ends the request', async (t) => {
  const router = new Router();
  const controller = new AbortController();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return limited({ 'retry-after': '5' }); });
  const sleep = async (_ms: number, signal?: AbortSignal) => { controller.abort(); signal?.throwIfAborted(); };
  await assert.rejects(collect(streamWithFallback(one, messages, { router, resolveApiKey: key, sleep, signal: controller.signal })), /abort/i);
  assert.equal(calls, 1);
  router.close();
});

test('no retry after content was emitted', async (t) => {
  const router = new Router();
  const { sleep, slept } = waits();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (pulls++ === 0) c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"par"}}]}\n\n'));
        else c.error(new Error('socket closed'));
      },
    });
    return new Response(body);
  });
  let text = '';
  await assert.rejects(async () => {
    for await (const e of streamWithFallback(two, messages, { router, resolveApiKey: key, sleep })) if (e.type === 'text') text += e.delta;
  });
  assert.equal(text, 'par');
  assert.equal(calls, 1);
  assert.deepEqual(slept, []);
  router.close();
});
