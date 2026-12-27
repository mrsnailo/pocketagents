import test from 'node:test';
import assert from 'node:assert';
import { McpManager, InMemorySecretStore } from '../../src/mcp/index.ts';
import { createTempDb, createTestBridge, waitForFrame, type TestEnvelope } from '../helpers/test-utils.ts';

const TOKEN = 'super-secret-bearer-token-9f2c';

function seedAgent(db: any, agentId: string): void {
  db.run(`INSERT OR IGNORE INTO projects (id, name, created_at) VALUES ('proj-s', 'Project', ?)`, Date.now());
  db.run(
    `INSERT INTO agents (id, project_id, name, description, instructions, created_at, updated_at)
     VALUES (?, 'proj-s', 'Agent', 'd', 'i', ?, ?)`,
    agentId,
    Date.now(),
    Date.now(),
  );
}

test('secrets: server token is never written to the database or mcp.list payloads', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new McpManager(db, new InMemorySecretStore());
    const s = mgr.upsertServer({ name: 'hub', kind: 'remote', transport: 'streamable_http', url: 'https://hub.test/mcp', enabled: true, auth: 'token' });

    mgr.setServerToken(s.serverId, TOKEN);
    assert.equal(mgr.hasServerToken(s.serverId), true);

    assert.equal(db.query('SELECT * FROM secrets').length, 0, 'the Keystore store owns persistence: no row');
    assert.deepEqual(mgr.secretNames(), [`mcp_${s.serverId}_token`]);

    for (const entry of mgr.listServers()) {
      const serialized = JSON.stringify(entry);
      assert.ok(!serialized.includes(TOKEN), 'mcp.list payload never contains token text');
      assert.equal(typeof entry.hasToken, 'boolean');
    }
    assert.equal(mgr.listServers().find((e) => e.id === s.serverId)?.hasToken, true);

    seedAgent(db, 'agent-x');
    mgr.attachServerForAgent('agent-x', s.serverId);
    for (const entry of mgr.listAgentMcp('agent-x')) {
      assert.ok(!JSON.stringify(entry).includes(TOKEN));
    }
  } finally {
    cleanup();
  }
});

test('secrets: deleting a server deletes its token and OAuth state', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new McpManager(db, new InMemorySecretStore());
    const s = mgr.upsertServer({ name: 'hub', kind: 'remote', transport: 'streamable_http', url: 'https://hub.test/mcp', enabled: true });
    const changed: string[] = [];
    mgr.setSecretCustody({ changed: (name) => changed.push(name) });
    mgr.setServerToken(s.serverId, TOKEN);
    mgr.setSecret(`mcp_${s.serverId}_oauth`, '{"accessToken":"fixture"}');

    mgr.deleteServer(s.serverId);
    assert.deepEqual(mgr.secretNames(), [], 'nothing left in memory');
    assert.deepEqual(changed.slice(-2), [`mcp_${s.serverId}_token`, `mcp_${s.serverId}_oauth`], 'the store is told to remove both');
    assert.equal(mgr.hasServerToken(s.serverId), false);
    assert.equal(mgr.listServers().length, 0);
  } finally {
    cleanup();
  }
});

test('secrets: mcp.test with a draft token persists nothing', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new McpManager(db, new InMemorySecretStore());
    // https-only gate: a plain http draft is rejected before any connect
    const httpAttempt = await mgr.testServer({ url: 'http://127.0.0.1:9/mcp', token: 'fixture-draft-token' });
    assert.equal(httpAttempt.ok, false);
    assert.equal(httpAttempt.error, 'MCP_HTTPS_ONLY');
    assert.ok(!JSON.stringify(httpAttempt).includes('fixture-draft-token'), 'token never echoed in the error payload');
    assert.equal(db.query('SELECT * FROM secrets').length, 0, 'draft token never persisted');

    // an unreachable https endpoint fails cleanly and still persists nothing
    const httpsAttempt = await mgr.testServer({ url: 'https://127.0.0.1:9/mcp', token: 'fixture-draft-token', timeoutMs: 500 });
    assert.equal(httpsAttempt.ok, false);
    assert.ok(!JSON.stringify(httpsAttempt).includes('fixture-draft-token'));
    assert.equal(db.query('SELECT * FROM secrets').length, 0);
  } finally {
    cleanup();
  }
});

test('secrets: bridge mcp.token stores the token; responses never echo it', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    seedAgent(db, 'agent-t');
    const mgr = new McpManager(db, new InMemorySecretStore());
    const s = mgr.upsertServer({ name: 'hub', kind: 'remote', transport: 'streamable_http', url: 'https://hub.test/mcp', enabled: true });
    const tb = await createTestBridge({ globalDb: db, mcpManager: mgr });
    const ws = await tb.connect();
    try {
      ws.send(JSON.stringify({ v: 1, id: 't1', type: 'mcp.token', ts: Date.now(), payload: { serverId: s.serverId, token: TOKEN } }));
      const setEnv = await waitForFrame<TestEnvelope>(ws, (e) => e.type === 'mcp.token_set');
      assert.equal(setEnv.payload.ok, true);
      assert.ok(!JSON.stringify(setEnv.payload).includes(TOKEN));

      ws.send(JSON.stringify({ v: 1, id: 't2', type: 'mcp.list', ts: Date.now(), payload: {} }));
      const listEnv = await waitForFrame<TestEnvelope>(ws, (e) => e.type === 'mcp.servers');
      assert.ok(!JSON.stringify(listEnv.payload).includes(TOKEN), 'mcp.servers payload has no token');
      assert.equal(listEnv.payload.servers.find((x: any) => x.id === s.serverId)?.hasToken, true);

      ws.send(JSON.stringify({ v: 1, id: 't3', type: 'mcp.delete', ts: Date.now(), payload: { serverId: s.serverId } }));
      await waitForFrame<TestEnvelope>(ws, (e) => e.type === 'mcp.deleted');
      assert.equal(db.query('SELECT * FROM secrets').length, 0, 'delete removes the secret row');
    } finally {
      ws.close();
      tb.stop();
    }
  } finally {
    cleanup();
  }
});
