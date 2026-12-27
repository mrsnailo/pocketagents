import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { Bridge } from '../../src/bridge/index.ts';
import { InMemorySecretStore } from '../../src/mcp/index.ts';
import { createTempDb } from '../helpers/test-utils.ts';

/** A bridge whose secret store and outgoing frames the test can see; fetch is stubbed per test. */
function harness(fetchImpl: typeof fetch) {
  const global = createTempDb('global');
  const project = createTempDb('project');
  const secrets = new InMemorySecretStore();
  const mcpManager = { getSecret: (n: string) => secrets.getSecret(n), setSecret: (n: string, v: string) => secrets.setSecret(n, v), deleteSecret: (n: string) => secrets.deleteSecret(n) };
  const bridge = new Bridge({ host: '127.0.0.1', port: 0, token: 't', globalDb: global.db, projectDb: project.db, projectId: 'p', mcpManager: mcpManager as any });
  const frames: Array<{ type: string; payload: any }> = [];
  const ws = { readyState: WebSocket.OPEN, send(s: string) { const f = JSON.parse(s); frames.push({ type: f.type, payload: f.payload }); } } as unknown as WebSocket;
  const realFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  const b = bridge as unknown as { handleSearchKeyTest(ws: WebSocket, p: any): Promise<void> };
  return {
    secrets, frames,
    test: (p: any) => b.handleSearchKeyTest(ws, p),
    last: () => frames[frames.length - 1].payload,
    cleanup: () => { globalThis.fetch = realFetch; project.cleanup(); global.cleanup(); },
  };
}

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

test('a Brave key is saved only after a real search returns results; the key goes in the header', async () => {
  let seenKey = '';
  const h = harness((async (_url: any, init: any) => { seenKey = init.headers['X-Subscription-Token']; return ok({ web: { results: [{ title: 'PocketAgents', url: 'https://example.com', description: 'x' }] } }); }) as any);
  try {
    await h.test({ provider: 'brave', apiKey: '  BSA-test-key  ', save: true });
    assert.equal(seenKey, 'BSA-test-key');
    assert.equal(h.last().ok, true);
    assert.equal(h.last().saved, true);
    assert.equal(h.secrets.getSecret('brave_api_key'), 'BSA-test-key');
    assert.equal(h.last().status.engine, 'brave', 'Automatic now uses Brave for every agent');
  } finally { h.cleanup(); }
});

test('rejected, rate-limited, empty or malformed keys are never saved', async () => {
  const cases: Array<[number, any, string]> = [
    [401, {}, 'KEY_REJECTED'],
    [403, {}, 'KEY_REJECTED'],
    [422, {}, 'KEY_REJECTED'],
    [429, {}, 'RATE_LIMITED'],
    [500, {}, 'TEST_FAILED'],
    [200, { web: { results: [] } }, 'NO_RESULTS'],
  ];
  for (const [status, body, code] of cases) {
    const h = harness((async () => new Response(JSON.stringify(body), { status })) as any);
    try {
      await h.test({ provider: 'brave', apiKey: 'BSA-bad', save: true });
      assert.equal(h.last().ok, false, `${status}`);
      assert.equal(h.last().error.code, code);
      assert.equal(h.secrets.getSecret('brave_api_key'), undefined);
    } finally { h.cleanup(); }
  }
  const h = harness((async () => { throw new Error('should not be called'); }) as any);
  try {
    for (const [p, code] of [[{ provider: 'google', apiKey: 'k' }, 'UNSUPPORTED_PROVIDER'], [{ provider: 'tavily', apiKey: 'has space' }, 'INVALID_KEY'], [{ provider: 'tavily', apiKey: '' }, 'INVALID_KEY']] as const) {
      await h.test({ ...p, save: true });
      assert.equal(h.last().error.code, code);
    }
  } finally { h.cleanup(); }
});

test('a Tavily key is tested with its own API and the failure message never contains the key', async () => {
  let body = '';
  const h = harness((async (_url: any, init: any) => { body = String(init.body); return new Response('{"detail":"Unauthorized: invalid api key tvly-secret"}', { status: 401 }); }) as any);
  try {
    await h.test({ provider: 'tavily', apiKey: 'tvly-secret', save: true });
    assert.match(body, /tvly-secret/);
    assert.equal(h.last().error.code, 'KEY_REJECTED');
    assert.doesNotMatch(JSON.stringify(h.frames), /tvly-secret/);
  } finally { h.cleanup(); }
});
