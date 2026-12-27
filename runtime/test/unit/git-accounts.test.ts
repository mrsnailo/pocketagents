import { describe, it } from 'node:test';
import assert from 'node:assert';
import { GitAccountsService } from '../../src/git/accounts.js';
import {
  GitAccountMetadataStore,
  GitCredentialVault,
  GitUrlError,
  hasUrlUserinfo,
  hostFromSecretName,
  normalizeGitHost,
  parseGitSecret,
  parseHttpsRemote,
  readGithubClientId,
  serializeGitSecret,
  type GitCredentialSecret,
} from '../../src/git/credentials.js';
import { GitHubAuthClient } from '../../src/git/github-auth.js';
import { scrubSecrets } from '../../src/git/scrub.js';
import { DbConfigManager } from '../../src/config/index.js';
import { FakeConnection, MemoryConfig, scriptedFetch, waitFor, type FetchCall } from '../helpers/git-accounts.ts';
import { createTempDb } from '../helpers/test-utils.ts';

const CLIENT_ID = 'Iv23liTestClient01';
const T0 = 1_800_000_000_000;

function secret(overrides: Partial<GitCredentialSecret> = {}): GitCredentialSecret {
  return { v: 1, host: 'github.com', kind: 'github_app', username: 'x-access-token', token: 'ghu_aaaaaaaaaaaaaaaaaaaaaaaa', updatedAt: T0, ...overrides };
}

function form(call: FetchCall): URLSearchParams {
  return new URLSearchParams(call.body);
}

interface Harness {
  service: GitAccountsService;
  config: MemoryConfig;
  conn: FakeConnection;
  broadcasts: Array<{ type: string; payload: unknown }>;
  sleeps: number[];
  clock: { now: number };
  literals: string[];
}

function harness(fetchHandler: (call: FetchCall) => [number, unknown], opts: { clientId?: string | null; validateRemote?: ConstructorParameters<typeof GitAccountsService>[0]['validateRemote'] } = {}): Harness & { calls: FetchCall[] } {
  const config = new MemoryConfig();
  if (opts.clientId !== null) config.values.set('git.github.client_id', JSON.stringify(opts.clientId ?? CLIENT_ID));
  const clock = { now: T0 };
  const { fetchImpl, calls } = scriptedFetch(fetchHandler);
  const broadcasts: Array<{ type: string; payload: unknown }> = [];
  const sleeps: number[] = [];
  const h = {
    config,
    clock,
    broadcasts,
    sleeps,
    calls,
    literals: [] as string[],
    conn: new FakeConnection(),
  } as Harness & { calls: FetchCall[] };
  h.service = new GitAccountsService({
    config,
    github: new GitHubAuthClient({ fetchImpl, now: () => clock.now }),
    broadcast: (type, payload) => broadcasts.push({ type, payload }),
    now: () => clock.now,
    sleep: async (ms, signal) => {
      if (signal.aborted) throw new Error('aborted');
      sleeps.push(ms);
      clock.now += ms;
      await new Promise((r) => setImmediate(r));
      if (signal.aborted) throw new Error('aborted');
    },
    persistTimeoutMs: 200,
    validateRemote: opts.validateRemote,
    onSecretsChanged: (l) => {
      h.literals = l;
    },
  });
  h.conn.service = h.service;
  return h;
}

describe('git credential primitives', () => {
  it('normalises hosts and secret names', () => {
    assert.strictEqual(normalizeGitHost('GitHub.com'), 'github.com');
    assert.strictEqual(normalizeGitHost('https://gitlab.example.org:443/'), 'gitlab.example.org');
    assert.strictEqual(normalizeGitHost('git.example.org:8443'), 'git.example.org:8443');
    for (const bad of ['', 'a b', 'user@host', 'host/path', 'host:99999', '-bad.com', 'x'.repeat(260)]) {
      assert.throws(() => normalizeGitHost(bad), /GIT_HOST_INVALID/, bad);
    }
    assert.strictEqual(hostFromSecretName('git:GitHub.com'), 'github.com');
    assert.strictEqual(hostFromSecretName('gemini_api_key'), null);
  });

  it('accepts only https remotes without userinfo', () => {
    assert.deepStrictEqual(parseHttpsRemote('https://github.com/o/r.git'), { url: 'https://github.com/o/r.git', host: 'github.com' });
    const code = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        return (e as GitUrlError).code;
      }
      return 'none';
    };
    assert.strictEqual(code(() => parseHttpsRemote('https://user:ghp_x@github.com/o/r')), 'GIT_URL_USERINFO_REJECTED');
    assert.strictEqual(code(() => parseHttpsRemote('https://token@github.com/o/r')), 'GIT_URL_USERINFO_REJECTED');
    assert.strictEqual(code(() => parseHttpsRemote('http://github.com/o/r')), 'GIT_URL_NOT_HTTPS');
    assert.strictEqual(code(() => parseHttpsRemote('git@github.com:o/r.git')), 'GIT_URL_NOT_HTTPS');
    assert.strictEqual(code(() => parseHttpsRemote('file:///etc')), 'GIT_URL_NOT_HTTPS');
    assert.ok(hasUrlUserinfo('https://a:b@h/x'));
    assert.ok(!hasUrlUserinfo('https://h/x@y'));
  });

  it('validates secret blobs and binds them to their host', () => {
    const value = serializeGitSecret(secret());
    assert.strictEqual(parseGitSecret('github.com', value).token, 'ghu_aaaaaaaaaaaaaaaaaaaaaaaa');
    assert.throws(() => parseGitSecret('gitlab.com', value), /GIT_SECRET_HOST_MISMATCH/);
    assert.throws(() => parseGitSecret('github.com', '{"v":1}'), /GIT_SECRET_INVALID/);
    assert.throws(() => parseGitSecret('github.com', JSON.stringify({ ...secret(), token: 'a\nb' })), /GIT_SECRET_INVALID/);
    assert.throws(() => parseGitSecret('github.com', 'x'.repeat(9000)), /GIT_SECRET_INVALID/);
  });

  it('vault never lets an older credential replace a newer one', () => {
    const vault = new GitCredentialVault();
    assert.ok(vault.set(secret({ token: 'ghu_new_tokenxxxxxxxxxxxxxx', updatedAt: T0 + 10 })));
    assert.strictEqual(vault.set(secret({ token: 'ghu_old_tokenxxxxxxxxxxxxxx', updatedAt: T0 })), false);
    assert.strictEqual(vault.get('github.com')?.token, 'ghu_new_tokenxxxxxxxxxxxxxx');
  });

  it('metadata store refuses token-shaped fields', () => {
    const store = new GitAccountMetadataStore(new MemoryConfig());
    assert.throws(() => store.upsert({ host: 'github.com', provider: 'github', kind: 'pat', login: 'a', verified: true, createdAt: 1, updatedAt: 1, token: 'x' } as never), /GIT_METADATA_SECRET_FIELD/);
  });

  it('config validates the client id and keeps tokens out of git.accounts', () => {
    const { db, cleanup } = createTempDb('global');
    try {
      const config = new DbConfigManager(db);
      config.setConfig('git.github.client_id', JSON.stringify({ client_id: CLIENT_ID }), 'test');
      assert.strictEqual(config.getConfig('git.github.client_id'), JSON.stringify(CLIENT_ID));
      assert.strictEqual(readGithubClientId(config), CLIENT_ID);
      assert.throws(() => config.setConfig('git.github.client_id', JSON.stringify('bad id!'), 'test'), /INVALID_GITHUB_CLIENT_ID/);
      config.setConfig('git.github.client_id', JSON.stringify(''), 'test');
      assert.strictEqual(readGithubClientId(config), null);
      assert.throws(() => config.setConfig('git.accounts', JSON.stringify({ v: 1, accounts: [{ host: 'github.com', accessToken: 'x' }] }), 'test'), /GIT_ACCOUNTS_SECRET_REJECTED/);
    } finally {
      cleanup();
    }
  });

  it('scrubs GitHub user/refresh tokens and registered literals', () => {
    const out = scrubSecrets('fatal: ghu_abcdefghijklmnopqrstu and ghr_abcdefghijklmnopqrstu, custom-long-token-1234', ['custom-long-token-1234']);
    assert.ok(!out.includes('ghu_abcdefghijklmnopqrstu'));
    assert.ok(!out.includes('ghr_abcdefghijklmnopqrstu'));
    assert.ok(!out.includes('custom-long-token-1234'));
  });
});

describe('GitHub device flow', () => {
  const tokenResponse = { access_token: 'ghu_accessTokenAAAAAAAAAAAA', refresh_token: 'ghr_refreshTokenBBBBBBBBBBBB', expires_in: 28800, refresh_token_expires_in: 15897600, token_type: 'bearer' };

  it('honours pending/slow_down, then persists to the Keystore before reporting success', async () => {
    let polls = 0;
    const h = harness((call) => {
      if (call.url.endsWith('/login/device/code')) {
        assert.strictEqual(form(call).get('client_id'), CLIENT_ID);
        return [200, { device_code: 'dev-123', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 }];
      }
      if (call.url.endsWith('/login/oauth/access_token')) {
        assert.strictEqual(form(call).get('grant_type'), 'urn:ietf:params:oauth:grant-type:device_code');
        assert.strictEqual(form(call).get('device_code'), 'dev-123');
        assert.strictEqual(form(call).get('client_secret'), null);
        polls++;
        if (polls === 1) return [200, { error: 'authorization_pending' }];
        if (polls === 2) return [200, { error: 'slow_down', interval: 10 }];
        return [200, tokenResponse];
      }
      if (call.url === 'https://api.github.com/user') {
        assert.strictEqual(call.headers.authorization, 'Bearer ghu_accessTokenAAAAAAAAAAAA');
        return [200, { id: 4242, login: 'octo', name: 'Octo Cat' }];
      }
      return [404, {}];
    });
    await h.service.handleFrame(h.conn, 'git.github.deviceStart', {});
    const device = h.conn.last('git.github.device')!;
    assert.strictEqual(device.userCode, 'ABCD-1234');
    assert.strictEqual(device.verificationUri, 'https://github.com/login/device');
    await waitFor(() => h.conn.frames('git.github.deviceStatus').some((f) => f.status === 'authorized'), 'authorized');

    // interval 5 s, 5 s, then slow_down → max(5+5, 10) = 10 s.
    assert.deepStrictEqual(h.sleeps, [5000, 5000, 10000]);
    const done = h.conn.last('git.github.deviceStatus')!;
    assert.strictEqual(done.login, 'octo');

    // The token travelled only in the sensitive persist frame, never in a normal frame.
    const persist = h.conn.sent.find((f) => f.type === 'git.credentials.persist')!;
    assert.strictEqual(persist.sensitive, true);
    assert.strictEqual(persist.payload.name, 'git:github.com');
    for (const f of h.conn.sent.filter((x) => !x.sensitive)) assert.ok(!JSON.stringify(f.payload).includes('ghu_'), f.type);
    for (const b of h.broadcasts) assert.ok(!JSON.stringify(b.payload).includes('ghu_'));
    const stored = parseGitSecret('github.com', h.conn.keystore.get('git:github.com')!);
    assert.strictEqual(stored.refreshToken, 'ghr_refreshTokenBBBBBBBBBBBB');
    assert.strictEqual(stored.expiresAt, h.clock.now + 28800 * 1000);

    // Metadata in config carries identity only.
    const configJson = h.config.getConfig('git.accounts')!;
    assert.ok(!/ghu_|ghr_/.test(configJson));
    const snap = h.service.snapshot();
    assert.strictEqual(snap.accounts[0].status, 'connected');
    assert.strictEqual(snap.accounts[0].email, '4242+octo@users.noreply.github.com');
    assert.deepStrictEqual(h.service.identityFor(), { name: 'Octo Cat', email: '4242+octo@users.noreply.github.com' });
    assert.deepStrictEqual(await h.service.credentialFor('github.com'), { username: 'x-access-token', password: 'ghu_accessTokenAAAAAAAAAAAA' });
    assert.ok(h.literals.includes('ghu_accessTokenAAAAAAAAAAAA'));
    assert.ok(h.broadcasts.some((b) => b.type === 'git.accounts.updated'));
  });

  it('reports expired_token and access_denied', async () => {
    for (const [error, status] of [['expired_token', 'expired'], ['access_denied', 'denied']] as const) {
      const h = harness((call) => call.url.endsWith('/device/code')
        ? [200, { device_code: 'd', user_code: 'U-1', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 1 }]
        : [200, { error }]);
      await h.service.handleFrame(h.conn, 'git.github.deviceStart', {});
      await waitFor(() => h.conn.frames('git.github.deviceStatus').some((f) => f.status === status), status);
      assert.strictEqual(h.service.snapshot().accounts.length, 0);
      assert.strictEqual(h.conn.keystore.size, 0);
    }
  });

  it('stops when the code expires locally and when cancelled', async () => {
    const h = harness((call) => call.url.endsWith('/device/code')
      ? [200, { device_code: 'd', user_code: 'U-1', verification_uri: 'https://evil.example/phish', expires_in: 12, interval: 5 }]
      : [200, { error: 'authorization_pending' }]);
    await h.service.handleFrame(h.conn, 'git.github.deviceStart', {});
    // An unexpected verification URI is replaced by GitHub's own page.
    assert.strictEqual(h.conn.last('git.github.device')!.verificationUri, 'https://github.com/login/device');
    await waitFor(() => h.conn.frames('git.github.deviceStatus').some((f) => f.status === 'expired'), 'expired');

    const h2 = harness((call) => call.url.endsWith('/device/code')
      ? [200, { device_code: 'd', user_code: 'U-1', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 }]
      : [200, { error: 'authorization_pending' }]);
    await h2.service.handleFrame(h2.conn, 'git.github.deviceStart', {});
    const flowId = h2.conn.last('git.github.device')!.flowId;
    await h2.service.handleFrame(h2.conn, 'git.github.deviceCancel', { flowId });
    assert.strictEqual(h2.conn.last('git.github.deviceStatus')!.status, 'cancelled');
    const polls = h2.calls.length;
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(h2.calls.length, polls, 'no polling after cancel');
  });

  it('explains an unknown client id (GitHub answers 404)', async () => {
    const h = harness(() => [404, { error: 'Not Found' }]);
    await h.service.handleFrame(h.conn, 'git.github.deviceStart', {});
    const status = h.conn.last('git.github.deviceStatus')!;
    assert.strictEqual(status.status, 'error');
    assert.strictEqual(status.code, 'GITHUB_CLIENT_ID_INVALID');
    assert.match(String(status.error), /does not recognise this client id/);
  });

  it('without a client id points the owner to a personal access token', async () => {
    const h = harness(() => [500, {}], { clientId: null });
    await h.service.handleFrame(h.conn, 'git.github.deviceStart', {});
    const status = h.conn.last('git.github.deviceStatus')!;
    assert.strictEqual(status.code, 'GITHUB_CLIENT_ID_MISSING');
    assert.match(String(status.error), /personal access token/);
    assert.strictEqual(h.calls.length, 0);
    await h.service.handleFrame(h.conn, 'git.accounts.list', {});
    assert.strictEqual(h.conn.last('git.accounts.updated')!.githubClientIdConfigured, false);
  });

  it('does not report success when secure storage fails or never answers', async () => {
    for (const mode of ['fail', 'ignore'] as const) {
      const h = harness((call) => {
        if (call.url.endsWith('/device/code')) return [200, { device_code: 'd', user_code: 'U-1', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 1 }];
        if (call.url.endsWith('/access_token')) return [200, tokenResponse];
        return [200, { id: 1, login: 'octo' }];
      });
      h.conn.persist = mode;
      await h.service.handleFrame(h.conn, 'git.github.deviceStart', {});
      await waitFor(() => h.conn.frames('git.github.deviceStatus').some((f) => f.status === 'error'), `error ${mode}`);
      assert.strictEqual(h.conn.last('git.github.deviceStatus')!.code, 'GIT_SECURE_STORAGE_FAILED');
      assert.strictEqual(h.service.snapshot().accounts.length, 0);
      assert.strictEqual(await h.service.credentialFor('github.com'), null);
    }
  });
});

describe('token refresh', () => {
  it('refreshes before expiry, rotates both tokens and persists via the attached client', async () => {
    const h = harness((call) => {
      assert.ok(call.url.endsWith('/login/oauth/access_token'));
      const f = form(call);
      assert.strictEqual(f.get('grant_type'), 'refresh_token');
      assert.strictEqual(f.get('refresh_token'), 'ghr_oldRefreshXXXXXXXXXXXXX');
      assert.strictEqual(f.get('client_id'), CLIENT_ID);
      return [200, { access_token: 'ghu_newAccessYYYYYYYYYYYYYY', refresh_token: 'ghr_newRefreshYYYYYYYYYYYYY', expires_in: 28800, refresh_token_expires_in: 15897600 }];
    });
    h.service.setSecret('git:github.com', serializeGitSecret(secret({ token: 'ghu_oldAccessXXXXXXXXXXXXXX', refreshToken: 'ghr_oldRefreshXXXXXXXXXXXXX', expiresAt: T0 + 60_000 })));
    await h.service.handleFrame(h.conn, 'git.credentials.attach', {});
    const [a, b] = await Promise.all([h.service.credentialFor('github.com'), h.service.credentialFor('github.com')]);
    assert.strictEqual(a?.password, 'ghu_newAccessYYYYYYYYYYYYYY');
    assert.strictEqual(b?.password, 'ghu_newAccessYYYYYYYYYYYYYY');
    assert.strictEqual(h.calls.length, 1, 'concurrent refreshes are deduplicated');
    await waitFor(() => h.conn.keystore.has('git:github.com'), 'persisted');
    assert.strictEqual(parseGitSecret('github.com', h.conn.keystore.get('git:github.com')!).refreshToken, 'ghr_newRefreshYYYYYYYYYYYYY');

    // A late restore of the old Keystore value does not undo the refresh.
    assert.deepStrictEqual(h.service.setSecret('git:github.com', serializeGitSecret(secret({ token: 'ghu_oldAccessXXXXXXXXXXXXXX', refreshToken: 'ghr_oldRefreshXXXXXXXXXXXXX', expiresAt: T0 + 60_000 }))), { ok: true });
    assert.strictEqual((await h.service.credentialFor('github.com'))?.password, 'ghu_newAccessYYYYYYYYYYYYYY');
    assert.ok(!h.literals.includes('ghu_oldAccessXXXXXXXXXXXXXX'));
  });

  it('keeps a refreshed pair in memory until a persister attaches', async () => {
    const h = harness(() => [200, { access_token: 'ghu_newAccessYYYYYYYYYYYYYY', refresh_token: 'ghr_newRefreshYYYYYYYYYYYYY', expires_in: 28800 }]);
    h.service.setSecret('git:github.com', serializeGitSecret(secret({ refreshToken: 'ghr_oldRefreshXXXXXXXXXXXXX', expiresAt: T0 })));
    assert.strictEqual((await h.service.credentialFor('github.com'))?.password, 'ghu_newAccessYYYYYYYYYYYYYY');
    assert.strictEqual(h.conn.keystore.size, 0);
    await h.service.handleFrame(h.conn, 'git.credentials.attach', {});
    await waitFor(() => h.conn.keystore.has('git:github.com'), 'flushed');
  });

  it('marks the account for reconnect when GitHub rejects the refresh token', async () => {
    const h = harness(() => [200, { error: 'bad_refresh_token' }]);
    h.config.setConfig('git.accounts', JSON.stringify({ v: 1, accounts: [{ host: 'github.com', provider: 'github', kind: 'github_app', login: 'octo', verified: true, createdAt: 1, updatedAt: 1 }] }));
    h.service.setSecret('git:github.com', serializeGitSecret(secret({ refreshToken: 'ghr_oldRefreshXXXXXXXXXXXXX', expiresAt: T0 - 1 })));
    assert.strictEqual(await h.service.credentialFor('github.com'), null, 'expired token is not served');
    assert.strictEqual(h.service.snapshot().accounts[0].status, 'needs_reconnect');
  });
});

describe('personal access tokens and other hosts', () => {
  it('validates a GitHub PAT with GET /user', async () => {
    const h = harness((call) => {
      assert.strictEqual(call.url, 'https://api.github.com/user');
      return call.headers.authorization === 'Bearer github_pat_GOODxxxxxxxxxxxxxxxxxxxx'
        ? [200, { id: 7, login: 'octo' }]
        : [401, { message: 'Bad credentials' }];
    }, { clientId: null });
    await h.service.handleFrame(h.conn, 'git.accounts.addToken', { host: 'github.com', token: 'github_pat_BADxxxxxxxxxxxxxxxxxxxxx', requestId: 'r1' });
    const bad = h.conn.last('git.accounts.added')!;
    assert.strictEqual(bad.ok, false);
    assert.strictEqual(bad.code, 'GITHUB_TOKEN_REJECTED');
    assert.match(String(bad.error), /rejected this token/);
    assert.ok(!JSON.stringify(bad).includes('github_pat_BAD'));
    assert.strictEqual(h.conn.keystore.size, 0);

    await h.service.handleFrame(h.conn, 'git.accounts.addToken', { token: ' github_pat_GOODxxxxxxxxxxxxxxxxxxxx ', requestId: 'r2' });
    const ok = h.conn.last('git.accounts.added')!;
    assert.deepStrictEqual(ok, { requestId: 'r2', host: 'github.com', ok: true, login: 'octo' });
    const stored = parseGitSecret('github.com', h.conn.keystore.get('git:github.com')!);
    assert.strictEqual(stored.kind, 'pat');
    assert.deepStrictEqual(await h.service.credentialFor('github.com'), { username: 'octo', password: 'github_pat_GOODxxxxxxxxxxxxxxxxxxxx' });
    assert.strictEqual(h.service.identityFor('github.com')?.email, '7+octo@users.noreply.github.com');
  });

  it('generic host: validates with ls-remote against an https test URL on the same host', async () => {
    const seen: Array<{ url: string; username: string; password: string }> = [];
    const h = harness(() => [500, {}], {
      validateRemote: async (url, credential) => {
        seen.push({ url, ...credential });
        return credential.password === 'glpat-goodgoodgoodgood' ? { ok: true } : { ok: false, error: 'Authentication failed' };
      },
    });
    const add = (p: Record<string, unknown>) => h.service.handleFrame(h.conn, 'git.accounts.addToken', p);
    await add({ host: 'gitlab.example.org', token: 'glpat-goodgoodgoodgood' });
    assert.strictEqual(h.conn.last('git.accounts.added')!.code, 'GIT_USERNAME_REQUIRED');
    await add({ host: 'gitlab.example.org', username: 'me', token: 'glpat-goodgoodgoodgood', testUrl: 'http://gitlab.example.org/a/b.git' });
    assert.strictEqual(h.conn.last('git.accounts.added')!.code, 'GIT_URL_NOT_HTTPS');
    await add({ host: 'gitlab.example.org', username: 'me', token: 'glpat-goodgoodgoodgood', testUrl: 'https://me:x@gitlab.example.org/a/b.git' });
    assert.strictEqual(h.conn.last('git.accounts.added')!.code, 'GIT_URL_USERINFO_REJECTED');
    await add({ host: 'gitlab.example.org', username: 'me', token: 'glpat-goodgoodgoodgood', testUrl: 'https://evil.example/a/b.git' });
    assert.strictEqual(h.conn.last('git.accounts.added')!.code, 'GIT_URL_HOST_MISMATCH');
    await add({ host: 'gitlab.example.org', username: 'me', token: 'glpat-badbadbadbadbad', testUrl: 'https://gitlab.example.org/a/b.git' });
    assert.strictEqual(h.conn.last('git.accounts.added')!.code, 'GIT_TOKEN_REJECTED');
    assert.strictEqual(h.conn.keystore.size, 0);
    await add({ host: 'GitLab.Example.org', username: 'me', email: 'me@example.org', token: 'glpat-goodgoodgoodgood', testUrl: 'https://gitlab.example.org/a/b.git' });
    assert.strictEqual(h.conn.last('git.accounts.added')!.ok, true);
    assert.strictEqual(seen.at(-1)?.username, 'me');
    const account = h.service.snapshot().accounts.find((a) => a.host === 'gitlab.example.org')!;
    assert.strictEqual(account.verified, true);
    assert.strictEqual(account.isDefault, false);
    assert.deepStrictEqual(h.service.identityFor('gitlab.example.org'), { name: 'me', email: 'me@example.org' });

    // Without a test URL the account is saved but marked unverified.
    await add({ host: 'git.example.net:8443', username: 'u', token: 'tokentokentoken' });
    assert.strictEqual(h.service.snapshot().accounts.find((a) => a.host === 'git.example.net:8443')!.verified, false);
  });

  it('remove deletes from the Keystore first, then memory and metadata', async () => {
    const h = harness(() => [200, { id: 7, login: 'octo' }]);
    await h.service.handleFrame(h.conn, 'git.accounts.addToken', { token: 'github_pat_GOODxxxxxxxxxxxxxxxxxxxx' });
    h.conn.persist = 'fail';
    await h.service.handleFrame(h.conn, 'git.accounts.remove', { host: 'github.com' });
    assert.strictEqual(h.conn.last('git.accounts.removed')!.ok, false);
    assert.ok(await h.service.credentialFor('github.com'), 'still usable after a failed removal');
    h.conn.persist = 'ok';
    await h.service.handleFrame(h.conn, 'git.accounts.remove', { host: 'github.com' });
    assert.strictEqual(h.conn.last('git.accounts.removed')!.ok, true);
    assert.strictEqual(h.conn.keystore.size, 0);
    assert.strictEqual(await h.service.credentialFor('github.com'), null);
    assert.strictEqual(h.service.snapshot().accounts.length, 0);
    assert.deepStrictEqual(h.literals, []);
  });

  it('restores through secrets.set: locked until then, rejects malformed values', () => {
    const h = harness(() => [500, {}]);
    h.config.setConfig('git.accounts', JSON.stringify({ v: 1, accounts: [{ host: 'github.com', provider: 'github', kind: 'pat', login: 'octo', verified: true, createdAt: 1, updatedAt: 1 }] }));
    assert.strictEqual(h.service.snapshot().accounts[0].status, 'locked');
    assert.strictEqual(h.service.setSecret('gemini_api_key', 'x'), null, 'provider keys are not ours');
    assert.deepStrictEqual(h.service.setSecret('git:github.com', 'not json'), { ok: false, error: 'GIT_SECRET_INVALID' });
    assert.deepStrictEqual(h.service.setSecret('git:github.com', serializeGitSecret(secret({ kind: 'pat', username: 'octo' }))), { ok: true });
    assert.strictEqual(h.service.snapshot().accounts[0].status, 'connected');
    assert.deepStrictEqual(h.service.setSecret('git:github.com', ''), { ok: true });
    assert.strictEqual(h.service.snapshot().accounts[0].status, 'locked');
  });
});
