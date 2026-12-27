import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { Db } from '../../src/db/index.ts';
import { McpManager, InMemorySecretStore } from '../../src/mcp/index.ts';
import { Router } from '../../src/router/index.ts';
import { resolveApiKey, ProviderKeyMissingError } from '../../src/router/keys.ts';
import { createTempDb, MIGRATIONS_DIR } from '../helpers/test-utils.ts';

function withoutHostKey(t: test.TestContext) {
  const previous = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  t.after(() => { if (previous === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = previous; });
}

test('Provider credentials: native handoff is runtime-scoped and never writes provider secrets to SQLite or WAL', async t => {
  withoutHostKey(t);
  const a = createTempDb('global'), b = createTempDb('global');
  const router = new Router({ db: a.db });
  try {
    const mcp = new McpManager(a.db, new InMemorySecretStore());
    const before = a.db.query<{ changes: number }>('SELECT total_changes() AS changes')[0].changes;
    mcp.setSecret('gemini_api_key', 'native-handoff-private-value');
    assert.equal(a.db.query<{ changes: number }>('SELECT total_changes() AS changes')[0].changes, before);
    assert.equal(a.db.query("SELECT name FROM secrets WHERE name = 'gemini_api_key'").length, 0);
    assert.equal(resolveApiKey('gemini', a.db), 'native-handoff-private-value');
    assert.throws(() => resolveApiKey('gemini', b.db), ProviderKeyMissingError);
    let authorization: unknown;
    t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
      authorization = (init.headers as Record<string, string>).Authorization;
      return new Response('data: {"choices":[{"delta":{"content":"ready"}}]}\n\ndata: [DONE]\n\n');
    });
    for await (const _ of router.streamWithFallback({ id: 'native', name: 'Native', candidates: [{ provider: 'gemini', model: 'gemini-flash-latest' }] }, [])) { /* drain */ }
    assert.equal(authorization, 'Bearer native-handoff-private-value');
    for (const path of [a.path, `${a.path}-wal`]) {
      if (existsSync(path)) assert.equal(readFileSync(path).includes(Buffer.from('native-handoff-private-value')), false);
    }
    mcp.deleteSecret('gemini_api_key');
    assert.throws(() => resolveApiKey('gemini', a.db), ProviderKeyMissingError);
  } finally { router.close(); a.cleanup(); b.cleanup(); }
});

test('Provider credentials: reopening after sleep ignores legacy rows and requires a new native handoff', async t => {
  withoutHostKey(t);
  const f = createTempDb('global');
  let reopened: Db | undefined;
  let afterWakeRouter: Router | undefined;
  try {
    const legacy = '{"iv":"legacy","tag":"legacy","ct":"legacy"}';
    f.db.run('INSERT INTO secrets (name, value_blob, updated_at) VALUES (?, ?, ?)', 'gemini_api_key', legacy, 1);
    const first = new McpManager(f.db, new InMemorySecretStore());
    assert.equal(first.hasSecret('gemini_api_key'), false);
    first.setSecret('gemini_api_key', 'before-sleep-value');
    assert.equal(resolveApiKey('gemini', f.db), 'before-sleep-value');
    f.db.close();
    reopened = new Db({ path: f.path, migrationsDir: MIGRATIONS_DIR });
    const next = new McpManager(reopened, new InMemorySecretStore());
    assert.equal(next.hasSecret('gemini_api_key'), false);
    assert.throws(() => resolveApiKey('gemini', reopened), ProviderKeyMissingError);
    next.setSecret('gemini_api_key', 'new-native-bootstrap-value');
    assert.equal(resolveApiKey('gemini', reopened), 'new-native-bootstrap-value');
    let authorization: unknown;
    t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
      authorization = (init.headers as Record<string, string>).Authorization;
      return new Response('data: {"choices":[{"delta":{"content":"after wake"}}]}\n\ndata: [DONE]\n\n');
    });
    afterWakeRouter = new Router({ db: reopened });
    let answer = '';
    for await (const event of afterWakeRouter.streamWithFallback({ id: 'native', name: 'Native', candidates: [{ provider: 'gemini', model: 'gemini-flash-latest' }] }, [])) {
      if (event.type === 'text') answer += event.delta;
    }
    assert.equal(answer, 'after wake');
    assert.equal(authorization, 'Bearer new-native-bootstrap-value');
    assert.equal(reopened.query<{ value_blob: string }>("SELECT value_blob FROM secrets WHERE name = 'gemini_api_key'")[0].value_blob, legacy,
      'ignored legacy ciphertext is retained for owner-managed migration');
    assert.throws(() => resolveApiKey('unknown', reopened), ProviderKeyMissingError);
  } finally { afterWakeRouter?.close(); reopened?.close(); f.cleanup(); }
});
