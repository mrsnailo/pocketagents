import test from 'node:test';
import assert from 'node:assert';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { McpManager, InMemorySecretStore } from '../../src/mcp/index.ts';
import { SecretCustody } from '../../src/secrets/custody.ts';
import type { BridgeConnection } from '../../src/bridge/extensions.ts';
import { createTempDb, createTestBridge, waitForFrame, type TestEnvelope } from '../helpers/test-utils.ts';

const VALUE = 'fixture-secret-value-71c0';

interface FakeConn extends BridgeConnection {
  frames: Array<{ type: string; payload: any; sensitive: boolean }>;
  close(): void;
}

function fakeConn(gateway = false): FakeConn {
  const closers: Array<() => void> = [];
  let open = true;
  const frames: FakeConn['frames'] = [];
  return {
    frames,
    send: (type, payload) => { frames.push({ type, payload, sensitive: false }); },
    sendSensitive: (type, payload) => { frames.push({ type, payload, sensitive: true }); },
    onClose: (listener) => { closers.push(listener); },
    isOpen: () => open,
    isGateway: () => gateway,
    close: () => { open = false; for (const c of closers) c(); },
  };
}

const tick = () => new Promise<void>((r) => setImmediate(r));

function setup(options: { persistTimeoutMs?: number } = {}) {
  const { db, cleanup } = createTempDb('global');
  const mgr = new McpManager(db, new InMemorySecretStore());
  const logs: any[] = [];
  const custody = new SecretCustody(mgr, { ...options, log: (e) => logs.push(e) });
  mgr.setSecretCustody(custody);
  return { db, cleanup, mgr, custody, logs };
}

const answered = new WeakSet<object>();

/** Answer every outstanding secrets.persist on `conn`. */
async function ack(custody: SecretCustody, conn: FakeConn, ok = true): Promise<any[]> {
  const seen: any[] = [];
  for (let i = 0; i < 20; i++) {
    await tick();
    const next = conn.frames.filter((f) => f.type === 'secrets.persist' && !answered.has(f.payload));
    if (next.length === 0) break;
    for (const frame of next) {
      seen.push(frame.payload);
      answered.add(frame.payload);
      await custody.extension.handleFrame(conn, 'secrets.persisted', { requestId: frame.payload.requestId, ok, ...(ok ? {} : { error: 'KEYSTORE_FAILED' }) });
    }
  }
  return seen;
}

test('custody: a secret set before the app attaches is persisted on attach, as a sensitive frame', async () => {
  const t = setup();
  try {
    t.mgr.setSecret('brave_api_key', VALUE);
    assert.equal(t.custody.isPending('brave_api_key'), true);
    assert.equal(t.db.query('SELECT * FROM secrets').length, 0, 'never written to SQLite');

    const conn = fakeConn();
    await t.custody.extension.handleFrame(conn, 'secrets.attach', {});
    assert.deepEqual(conn.frames[0], { type: 'secrets.attached', payload: { ok: true }, sensitive: false });
    const persisted = await ack(t.custody, conn);
    assert.equal(persisted.length, 1);
    assert.deepEqual({ op: persisted[0].op, name: persisted[0].name, value: persisted[0].value }, { op: 'save', name: 'brave_api_key', value: VALUE });
    assert.ok(conn.frames.filter((f) => f.type === 'secrets.persist').every((f) => f.sensitive), 'values only travel in sensitive frames');
    assert.equal(t.custody.isPending('brave_api_key'), false);
    assert.ok(!JSON.stringify(t.logs).includes(VALUE), 'value never logged');
  } finally {
    t.cleanup();
  }
});

test('custody: delete sends a remove; a failed save stays pending and is retried on the next attach', async () => {
  const t = setup();
  try {
    const first = fakeConn();
    await t.custody.extension.handleFrame(first, 'secrets.attach', {});
    t.mgr.setSecret('tavily_api_key', VALUE);
    await ack(t.custody, first, false);
    assert.equal(t.custody.isPending('tavily_api_key'), true, 'a refused write is not forgotten');
    first.close();

    const second = fakeConn();
    await t.custody.extension.handleFrame(second, 'secrets.attach', {});
    const saved = await ack(t.custody, second);
    assert.equal(saved[0].op, 'save');
    assert.equal(t.custody.isPending('tavily_api_key'), false);

    t.mgr.deleteSecret('tavily_api_key');
    const removed = await ack(t.custody, second);
    assert.deepEqual({ op: removed[0].op, name: removed[0].name, value: removed[0].value }, { op: 'remove', name: 'tavily_api_key', value: undefined });
  } finally {
    t.cleanup();
  }
});

test('custody: confirmed() resolves after the store confirms and rejects when it does not', async () => {
  const t = setup({ persistTimeoutMs: 40 });
  try {
    t.mgr.setSecret('mcp_a_oauth', VALUE);
    await assert.rejects(t.custody.confirmed('mcp_a_oauth', 30), /did not confirm/);

    const conn = fakeConn();
    await t.custody.extension.handleFrame(conn, 'secrets.attach', {});
    const wait = t.custody.confirmed('mcp_a_oauth', 1000);
    await ack(t.custody, conn);
    await wait;
    await t.custody.confirmed('mcp_a_oauth');
  } finally {
    t.cleanup();
  }
});

test('custody: a value that changes during the write is written again', async () => {
  const t = setup();
  try {
    const conn = fakeConn();
    await t.custody.extension.handleFrame(conn, 'secrets.attach', {});
    t.mgr.setSecret('mcp_a_token', 'first-fixture');
    await tick();
    t.mgr.setSecret('mcp_a_token', 'second-fixture');
    const persisted = await ack(t.custody, conn);
    assert.deepEqual(persisted.map((p) => p.value), ['first-fixture', 'second-fixture']);
    assert.equal(t.custody.isPending('mcp_a_token'), false);
  } finally {
    t.cleanup();
  }
});

test('custody: restore installs values in memory without writing them back', async () => {
  const t = setup();
  try {
    const conn = fakeConn();
    t.mgr.setSecret('mcp_new_token', 'newer-local-fixture');
    await t.custody.extension.handleFrame(conn, 'secrets.restore', {
      entries: [
        { name: 'brave_api_key', value: VALUE },
        { name: 'mcp_new_token', value: 'stale-stored-fixture' },
        { name: 'gemini_api_key', value: 'provider-keys-are-not-ours' },
        { name: 'bad name', value: 'x' },
        { name: 'empty', value: '' },
      ],
    });
    assert.deepEqual(conn.frames[0], { type: 'secrets.restored', payload: { ok: true, count: 1 }, sensitive: false });
    assert.equal(t.mgr.getSecret('brave_api_key'), VALUE);
    assert.equal(t.mgr.getSecret('mcp_new_token'), 'newer-local-fixture', 'a newer local value wins');
    assert.equal(t.mgr.hasSecret('gemini_api_key'), false);
    assert.equal(t.custody.isPending('brave_api_key'), false, 'a restored value is not written back');
    assert.equal(t.db.query('SELECT * FROM secrets').length, 0);
  } finally {
    t.cleanup();
  }
});

test('custody: a paired computer can neither attach nor restore', async () => {
  const t = setup();
  try {
    const gateway = fakeConn(true);
    t.mgr.setSecret('brave_api_key', VALUE);
    for (const type of ['secrets.attach', 'secrets.restore', 'secrets.persisted']) {
      assert.equal(await t.custody.extension.handleFrame(gateway, type, { entries: [{ name: 'tavily_api_key', value: 'x' }] }), true);
    }
    await tick();
    assert.ok(gateway.frames.every((f) => f.type === 'error' && f.payload.code === 'FORBIDDEN'));
    assert.ok(!JSON.stringify(gateway.frames).includes(VALUE));
    assert.equal(t.mgr.hasSecret('tavily_api_key'), false);
    assert.equal(await t.custody.extension.handleFrame(gateway, 'mcp.list', {}), false, 'other frames are not ours');
  } finally {
    t.cleanup();
  }
});

/** A row as builds before R3 wrote it (AES-GCM under a hash of the bridge token). */
function legacyBlob(plaintext: string, seed: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', createHash('sha256').update(seed).digest(), iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return JSON.stringify({ iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ct: ct.toString('base64') });
}

test('custody: rows written by an older build move to the store and are then deleted', async () => {
  const { db, cleanup } = createTempDb('global');
  const before = { token: process.env.BRIDGE_TOKEN, key: process.env.RUNTIME_KEY };
  process.env.BRIDGE_TOKEN = 'legacy-bridge-token-fixture';
  delete process.env.RUNTIME_KEY;
  try {
    const insert = 'INSERT INTO secrets (name, value_blob, updated_at) VALUES (?, ?, ?)';
    db.run(insert, 'mcp_old_token', legacyBlob(VALUE, 'legacy-bridge-token-fixture'), 1);
    db.run(insert, 'brave_api_key', legacyBlob('unreadable-fixture', 'some-other-key'), 1);

    const mgr = new McpManager(db, new InMemorySecretStore());
    const custody = new SecretCustody(mgr);
    mgr.setSecretCustody(custody);
    assert.equal(mgr.getSecret('mcp_old_token'), VALUE, 'still usable before the app attaches');
    assert.equal(mgr.hasSecret('brave_api_key'), false, 'an unreadable row is ignored');
    assert.equal(db.query('SELECT * FROM secrets').length, 2, 'nothing deleted before the store has it');

    const conn = fakeConn();
    await custody.extension.handleFrame(conn, 'secrets.attach', {});
    const persisted = await ack(custody, conn);
    assert.deepEqual(persisted.map((p) => [p.op, p.name, p.value]), [['save', 'mcp_old_token', VALUE]]);
    assert.deepEqual(db.query<{ name: string }>('SELECT name FROM secrets').map((r) => r.name), ['brave_api_key']);
    assert.deepEqual(mgr.legacySecretNames(), []);
  } finally {
    if (before.token === undefined) delete process.env.BRIDGE_TOKEN; else process.env.BRIDGE_TOKEN = before.token;
    if (before.key !== undefined) process.env.RUNTIME_KEY = before.key;
    cleanup();
  }
});

test('custody: host=node with RUNTIME_KEY keeps its own encrypted table', () => {
  const { db, cleanup } = createTempDb('global');
  const before = process.env.RUNTIME_KEY;
  process.env.RUNTIME_KEY = 'operator-key-fixture';
  try {
    const mgr = new McpManager(db, new InMemorySecretStore());
    const changed: string[] = [];
    mgr.setSecretCustody({ changed: (n) => changed.push(n) });
    mgr.setSecret('brave_api_key', VALUE);
    const row = db.query<{ value_blob: string }>('SELECT value_blob FROM secrets WHERE name = ?', 'brave_api_key')[0];
    assert.ok(row && !row.value_blob.includes(VALUE));
    assert.deepEqual(changed, []);
    assert.equal(new McpManager(db, new InMemorySecretStore()).getSecret('brave_api_key'), VALUE, 'read back after a restart');
    mgr.deleteSecret('brave_api_key');
    assert.equal(db.query('SELECT * FROM secrets').length, 0);
  } finally {
    if (before === undefined) delete process.env.RUNTIME_KEY; else process.env.RUNTIME_KEY = before;
    cleanup();
  }
});

test('custody over the bridge: restore, attach and persist round trip; the value is never replayed', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new McpManager(db, new InMemorySecretStore());
    const custody = new SecretCustody(mgr);
    mgr.setSecretCustody(custody);
    const tb = await createTestBridge({ globalDb: db, mcpManager: mgr });
    tb.bridge.registerFrameExtension(custody.extension);
    const ws = await tb.connect();
    try {
      const send = (type: string, payload: unknown) => ws.send(JSON.stringify({ v: 1, id: type, type, ts: Date.now(), payload }));
      send('secrets.restore', { entries: [{ name: 'tavily_api_key', value: VALUE }] });
      const restored = await waitForFrame<TestEnvelope>(ws, (e) => e.type === 'secrets.restored');
      assert.deepEqual(restored.payload, { ok: true, count: 1 });
      assert.equal(mgr.getSecret('tavily_api_key'), VALUE);

      send('secrets.attach', {});
      await waitForFrame<TestEnvelope>(ws, (e) => e.type === 'secrets.attached');
      const persistFrame = waitForFrame<TestEnvelope>(ws, (e) => e.type === 'secrets.persist');
      send('secrets.set', { name: 'brave_api_key', value: 'fixture-brave-2b' });
      const persist = await persistFrame;
      assert.equal(persist.seq, undefined, 'a sensitive frame is not sequenced for replay');
      assert.deepEqual({ op: persist.payload.op, name: persist.payload.name, value: persist.payload.value }, { op: 'save', name: 'brave_api_key', value: 'fixture-brave-2b' });
      send('secrets.persisted', { requestId: persist.payload.requestId, ok: true });
      await custody.confirmed('brave_api_key', 2000);
      assert.equal(db.query('SELECT * FROM secrets').length, 0);
    } finally {
      ws.close();
      tb.stop();
    }
  } finally {
    cleanup();
  }
});
