import { describe, it } from 'node:test';
import assert from 'node:assert';
import type { WebSocket } from 'ws';
import { GitAccountsService } from '../../src/git/accounts.js';
import { GitHubAuthClient } from '../../src/git/github-auth.js';
import { serializeGitSecret } from '../../src/git/credentials.js';
import { createTestBridge, waitForFrame, type TestEnvelope } from '../helpers/test-utils.ts';
import { MemoryConfig, scriptedFetch } from '../helpers/git-accounts.ts';

const PAT = 'github_pat_BridgeTestxxxxxxxxxxxxxxxx';

function send(ws: WebSocket, type: string, payload: unknown): void {
  ws.send(JSON.stringify({ v: 1, id: `${type}-${Math.random()}`, type, ts: Date.now(), payload }));
}

function collect(ws: WebSocket): TestEnvelope[] {
  const frames: TestEnvelope[] = [];
  ws.on('message', (d) => frames.push(JSON.parse(d.toString()) as TestEnvelope));
  return frames;
}

describe('git accounts over the bridge', () => {
  it('routes git frames and secrets, and never replays a credential', async () => {
    const tb = await createTestBridge();
    const { fetchImpl } = scriptedFetch((call) => call.headers.authorization === `Bearer ${PAT}` ? [200, { id: 9, login: 'octo' }] : [401, {}]);
    const service = new GitAccountsService({ config: new MemoryConfig(), github: new GitHubAuthClient({ fetchImpl }), broadcast: () => {} });
    const broadcast = tb.bridge.registerFrameExtension({
      handleFrame: (conn, type, payload) => (type.startsWith('git.') ? service.handleFrame(conn, type, payload) : false),
      setSecret: (name, value) => service.setSecret(name, value),
    });
    try {
      const ws = await tb.connect();
      send(ws, 'hello', { capabilities: [], token: tb.token });
      await waitForFrame(ws, (e) => e.type === 'ready');

      // Restore path: existing secrets.set mechanism, acknowledged per name.
      send(ws, 'secrets.set', { name: 'git:example.org', value: 'garbage' });
      const bad = await waitForFrame(ws, (e) => e.type === 'secrets.set');
      assert.deepStrictEqual(bad.payload, { ok: false, name: 'git:example.org', error: 'GIT_SECRET_INVALID' });
      send(ws, 'secrets.set', { name: 'git:example.org', value: serializeGitSecret({ v: 1, host: 'example.org', kind: 'pat', username: 'u', token: 'tokentokentoken1', updatedAt: 1 }) });
      assert.strictEqual((await waitForFrame(ws, (e) => e.type === 'secrets.set')).payload.ok, true);

      // PAT: the runtime asks this client to persist, then reports success.
      const persistP = waitForFrame(ws, (e) => e.type === 'git.credentials.persist');
      send(ws, 'git.accounts.addToken', { token: PAT });
      const persist = await persistP;
      assert.strictEqual(persist.seq, undefined, 'sensitive frames are unsequenced');
      assert.ok(String(persist.payload.value).includes(PAT));
      const addedP = waitForFrame(ws, (e) => e.type === 'git.accounts.added');
      send(ws, 'git.credentials.persisted', { requestId: persist.payload.requestId, ok: true });
      assert.deepStrictEqual((await addedP).payload, { host: 'github.com', ok: true, login: 'octo' });

      // A reconnecting client replaying everything sees no token.
      const ws2 = await tb.connect();
      const replayed = collect(ws2);
      send(ws2, 'hello', { capabilities: [], token: tb.token, resumeFromSeq: 1 });
      await waitForFrame(ws2, (e) => e.type === 'ready');
      await new Promise((r) => setTimeout(r, 50));
      assert.ok(replayed.length > 0);
      assert.ok(!JSON.stringify(replayed).includes(PAT));
      assert.ok(!JSON.stringify(replayed).includes('tokentokentoken1'));

      // The extension broadcaster reaches every client.
      const both = Promise.all([ws, ws2].map((s) => waitForFrame(s, (e) => e.type === 'git.test.ping')));
      broadcast('git.test.ping', {});
      await both;
    } finally {
      service.dispose();
      tb.stop();
    }
  });
});
