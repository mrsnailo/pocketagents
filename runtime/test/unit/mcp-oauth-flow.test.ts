import test from 'node:test';
import assert from 'node:assert';
import { McpManager, InMemorySecretStore, oauthSecretName } from '../../src/mcp/index.ts';
import { McpOAuthFlow, MCP_OAUTH_REDIRECT_URI } from '../../src/mcp/oauth-flow.ts';
import { discoverAuthorizationServer, parseWwwAuthenticate } from '../../src/mcp/oauth.ts';
import { createTempDb } from '../helpers/test-utils.ts';
import { startMockOAuthMcp, MOCK_MCP_URL, MOCK_ORIGIN, type MockOAuthOptions, type MockOAuthServer } from '../helpers/mock-oauth-mcp.ts';

interface Rig {
  mock: MockOAuthServer;
  mgr: McpManager;
  flow: McpOAuthFlow;
  serverId: string;
  clock: { now: number };
  logs: Array<Record<string, unknown>>;
  signIn(): Promise<void>;
  stored(): any;
  done(): Promise<void>;
}

async function rig(options: MockOAuthOptions = {}, flowOptions: { clientMetadataUrl?: string; confirmed?: (name: string) => Promise<void> } = {}): Promise<Rig> {
  const mock = await startMockOAuthMcp(options);
  const { db, cleanup } = createTempDb('global');
  const mgr = new McpManager(db, new InMemorySecretStore());
  const clock = { now: 1_800_000_000_000 };
  const logs: Array<Record<string, unknown>> = [];
  const flow = new McpOAuthFlow(mgr, {
    fetchImpl: mock.fetchImpl,
    now: () => clock.now,
    confirmed: flowOptions.confirmed,
    clientMetadataUrl: () => flowOptions.clientMetadataUrl,
    log: (entry) => logs.push(entry),
  });
  mgr.setOAuthTokenProvider(flow.accessToken);
  const { serverId } = mgr.upsertServer({ name: 'Mock', kind: 'remote', transport: 'streamable_http', url: MOCK_MCP_URL, enabled: true, auth: 'oauth' });
  return {
    mock, mgr, flow, serverId, clock, logs,
    async signIn() {
      const { authorizationUrl } = await flow.start(serverId);
      await flow.complete(await mock.authorize(authorizationUrl));
    },
    stored: () => JSON.parse(mgr.getSecret(oauthSecretName(serverId)) ?? 'null'),
    async done() { await mock.close(); cleanup(); },
  };
}

test('oauth: WWW-Authenticate challenge parsing', () => {
  assert.deepEqual(parseWwwAuthenticate('Bearer resource_metadata="https://a.test/.well-known/oauth-protected-resource", scope="read write", error="invalid_token"'), {
    resourceMetadata: 'https://a.test/.well-known/oauth-protected-resource', scope: 'read write', error: 'invalid_token',
  });
  assert.deepEqual(parseWwwAuthenticate('Bearer'), {});
  assert.deepEqual(parseWwwAuthenticate(null), {});
});

test('oauth: 401 -> discovery -> dynamic registration -> PKCE -> tools, end to end', async () => {
  const r = await rig();
  try {
    const before = await r.mgr.probeServer(r.serverId, { fetchImpl: r.mock.fetchImpl });
    assert.deepEqual(before, { ok: false, error: 'MCP_SIGN_IN_REQUIRED' });
    assert.equal(r.mgr.listServers().find((s) => s.id === r.serverId)?.signedIn, false);

    const { authorizationUrl, state } = await r.flow.start(r.serverId);
    const url = new URL(authorizationUrl);
    assert.equal(url.origin + url.pathname, `${MOCK_ORIGIN}/authorize`);
    assert.equal(url.searchParams.get('redirect_uri'), MCP_OAUTH_REDIRECT_URI);
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(url.searchParams.get('resource'), MOCK_MCP_URL);
    assert.equal(url.searchParams.get('scope'), 'read write');
    assert.equal(url.searchParams.get('state'), state);
    assert.equal(url.searchParams.get('client_id'), r.mock.registeredClients[0]);
    assert.equal(r.mgr.getSecret(oauthSecretName(r.serverId)), undefined, 'nothing stored before the redirect');

    const done = await r.flow.complete(await r.mock.authorize(authorizationUrl));
    assert.equal(done.serverId, r.serverId);
    const stored = r.stored();
    assert.equal(stored.accessToken, r.mock.issuedAccessTokens[0]);
    assert.ok(stored.refreshToken);
    assert.equal(stored.expiresAt, r.clock.now + 3600_000);
    assert.equal(stored.registration, 'dcr');
    assert.equal(r.mgr.listServers().find((s) => s.id === r.serverId)?.signedIn, true);

    const probe = await r.mgr.probeServer(r.serverId, { fetchImpl: r.mock.fetchImpl });
    assert.equal(probe.ok, true);
    assert.deepEqual(probe.tools?.map((t) => t.name), ['search_pages']);

    const client = await r.mgr.connectServer(r.serverId, { fetchImpl: r.mock.fetchImpl });
    assert.deepEqual(await client.callTool('search_pages', {}), { content: [{ type: 'text', text: 'called search_pages' }] });

    // No token, code or verifier reaches a log line or the server list.
    const loggedAndListed = JSON.stringify(r.logs) + JSON.stringify(r.mgr.listServers());
    for (const secret of [stored.accessToken, stored.refreshToken]) assert.ok(!loggedAndListed.includes(secret));
  } finally {
    await r.done();
  }
});

test('oauth: metadata found at the well-known path when the challenge names none', async () => {
  const r = await rig({ resourceMetadata: 'well-known' });
  try {
    await r.signIn();
    assert.equal(r.stored().resource, MOCK_MCP_URL);
    assert.equal(r.mock.count('/.well-known/oauth-protected-resource/mcp'), 1);
  } finally {
    await r.done();
  }
});

test('oauth: a server without any metadata falls back to the default endpoints', async () => {
  const r = await rig({ resourceMetadata: 'none', serverMetadata: false });
  try {
    await r.signIn();
    assert.equal(r.stored().tokenEndpoint, `${MOCK_ORIGIN}/token`);
    assert.equal((await r.mgr.probeServer(r.serverId, { fetchImpl: r.mock.fetchImpl })).ok, true);
  } finally {
    await r.done();
  }
});

test('oauth: a client ID metadata document is used when the server accepts one', async () => {
  const cimd = 'https://pocketagents.example/oauth/client.json';
  const r = await rig({ clientIdMetadataDocument: true }, { clientMetadataUrl: cimd });
  try {
    const { authorizationUrl } = await r.flow.start(r.serverId);
    assert.equal(new URL(authorizationUrl).searchParams.get('client_id'), cimd);
    assert.equal(r.mock.count('/register'), 0, 'no dynamic registration');
    await r.flow.complete(await r.mock.authorize(authorizationUrl));
    assert.equal(r.stored().registration, 'cimd');
  } finally {
    await r.done();
  }
});

test('oauth: without a configured document the flow registers dynamically, once per issuer', async () => {
  const r = await rig({ clientIdMetadataDocument: true });
  try {
    await r.flow.start(r.serverId);
    await r.flow.start(r.serverId);
    assert.equal(r.mock.count('/register'), 1, 'a cancelled sign-in reuses its registration');
  } finally {
    await r.done();
  }
});

test('oauth: refused when the server offers neither registration route', async () => {
  const r = await rig({ dynamicRegistration: false });
  try {
    await assert.rejects(r.flow.start(r.serverId), /MCP_OAUTH_REGISTRATION_UNSUPPORTED/);
  } finally {
    await r.done();
  }
});

test('oauth: refused when the server does not support PKCE S256', async () => {
  const r = await rig({ pkceMethods: ['plain'] });
  try {
    await assert.rejects(r.flow.start(r.serverId), /MCP_OAUTH_PKCE_UNSUPPORTED/);
  } finally {
    await r.done();
  }
});

test('oauth: metadata naming another issuer is refused', async () => {
  const r = await rig({ issuer: 'https://evil.mock.test' });
  try {
    // The resource metadata points at an issuer outside the mock: the request is never made there.
    await assert.rejects(r.flow.start(r.serverId), /MCP_OAUTH_NETWORK/);
    await assert.rejects(
      discoverAuthorizationServer(MOCK_ORIGIN, { fetchImpl: r.mock.fetchImpl }),
      /MCP_OAUTH_ISSUER_MISMATCH/,
    );
    await assert.rejects(discoverAuthorizationServer('http://plain.test'), /MCP_OAUTH_HTTPS_ONLY/);
  } finally {
    await r.done();
  }
});

test('oauth: a redirect with an unknown state, a replayed state or a denial stores nothing', async () => {
  const r = await rig();
  try {
    const { authorizationUrl } = await r.flow.start(r.serverId);
    const redirect = await r.mock.authorize(authorizationUrl);
    const forged = new URL(redirect);
    forged.searchParams.set('state', 'forged');
    await assert.rejects(r.flow.complete(forged.toString()), /MCP_OAUTH_STATE_MISMATCH/);
    await assert.rejects(r.flow.complete(`https://elsewhere.test/cb?code=x&state=y`), /MCP_OAUTH_CALLBACK_INVALID/);
    assert.equal(r.mock.count('/token'), 0, 'no code was sent anywhere');

    await r.flow.complete(redirect);
    await assert.rejects(r.flow.complete(redirect), /MCP_OAUTH_STATE_MISMATCH/, 'a state works once');

    r.flow.signOut(r.serverId);
    assert.equal(r.mgr.getSecret(oauthSecretName(r.serverId)), undefined);
    const second = await r.flow.start(r.serverId);
    await assert.rejects(r.flow.complete(await r.mock.authorize(second.authorizationUrl, { deny: true })), /MCP_OAUTH_DENIED/);
    assert.equal(r.mgr.getSecret(oauthSecretName(r.serverId)), undefined);
  } finally {
    await r.done();
  }
});

test('oauth: a sign-in the Keystore store did not confirm is not kept', async () => {
  const r = await rig({}, { confirmed: () => Promise.reject(new Error('Secure storage did not confirm the save')) });
  try {
    await assert.rejects(r.signIn(), /MCP_OAUTH_NOT_SAVED/);
    assert.equal(r.mgr.getSecret(oauthSecretName(r.serverId)), undefined);
  } finally {
    await r.done();
  }
});

test('oauth: the token is refreshed before it expires, with rotation, one request at a time', async () => {
  const r = await rig({ expiresIn: 600 });
  try {
    await r.signIn();
    const first = r.stored();
    const client = await r.mgr.connectServer(r.serverId, { fetchImpl: r.mock.fetchImpl });
    await client.listTools();
    assert.equal(r.mock.count('/token'), 1, 'no refresh while the token is fresh');

    r.clock.now += 545_000; // inside the last minute
    const [a, b] = await Promise.all([r.flow.accessToken(r.serverId), r.flow.accessToken(r.serverId)]);
    assert.equal(a, b);
    assert.equal(r.mock.count('/token'), 2, 'two callers, one refresh');
    const second = r.stored();
    assert.notEqual(second.accessToken, first.accessToken);
    assert.notEqual(second.refreshToken, first.refreshToken, 'rotated refresh token is kept');
    assert.equal(second.expiresAt, r.clock.now + 600_000);

    // The cached client picks the new token up on its next call.
    await client.callTool('search_pages', {});
    const last = r.mock.requests.filter((q) => q.path === '/mcp').at(-1);
    assert.equal(last?.authorization, `Bearer ${second.accessToken}`);
  } finally {
    await r.done();
  }
});

test('oauth: a 401 on a call forces one refresh and the call is retried', async () => {
  const r = await rig();
  try {
    await r.signIn();
    const client = await r.mgr.connectServer(r.serverId, { fetchImpl: r.mock.fetchImpl });
    const old = r.stored().accessToken;
    r.mock.revokeAccessToken(old);
    assert.deepEqual(await client.callTool('search_pages', {}), { content: [{ type: 'text', text: 'called search_pages' }] });
    assert.notEqual(r.stored().accessToken, old);
  } finally {
    await r.done();
  }
});

test('oauth: a server that does not rotate keeps the first refresh token', async () => {
  const r = await rig({ rotateRefreshTokens: false, expiresIn: 600 });
  try {
    await r.signIn();
    const first = r.stored();
    r.clock.now += 600_000;
    assert.ok(await r.flow.accessToken(r.serverId));
    assert.equal(r.stored().refreshToken, first.refreshToken);
    assert.notEqual(r.stored().accessToken, first.accessToken);
  } finally {
    await r.done();
  }
});

test('oauth: a revoked refresh token ends the sign-in; a network failure does not', async () => {
  const r = await rig({ expiresIn: 600 });
  try {
    await r.signIn();
    const token = r.stored().accessToken;

    // Network failure while the token is still valid: keep using it.
    r.clock.now += 560_000;
    const offline = new McpOAuthFlow(r.mgr, { fetchImpl: () => Promise.reject(new Error('offline')), now: () => r.clock.now });
    assert.equal(await offline.accessToken(r.serverId), token);
    assert.ok(r.stored(), 'still signed in');

    r.mock.revokeRefreshTokens();
    assert.equal(await r.flow.accessToken(r.serverId), undefined);
    assert.equal(r.mgr.getSecret(oauthSecretName(r.serverId)), undefined, 'sign-in removed');
    assert.deepEqual(await r.mgr.probeServer(r.serverId, { fetchImpl: r.mock.fetchImpl }), { ok: false, error: 'MCP_SIGN_IN_REQUIRED' });
  } finally {
    await r.done();
  }
});

test('oauth: frames are refused for a paired computer and answered for the app', async () => {
  const r = await rig();
  try {
    const sent: Array<{ type: string; payload: any; sensitive: boolean }> = [];
    const conn = (gateway: boolean) => ({
      send: (type: string, payload: unknown) => { sent.push({ type, payload, sensitive: false }); },
      sendSensitive: (type: string, payload: unknown) => { sent.push({ type, payload, sensitive: true }); },
      onClose: () => undefined,
      isOpen: () => true,
      isGateway: () => gateway,
    });
    assert.equal(await r.flow.extension.handleFrame(conn(false), 'mcp.list', {}), false);
    await r.flow.extension.handleFrame(conn(true), 'mcp.oauth.start', { serverId: r.serverId });
    assert.equal(sent[0].type, 'error');
    assert.equal(sent[0].payload.code, 'FORBIDDEN');
    assert.equal(r.mock.requests.length, 0);

    await r.flow.extension.handleFrame(conn(false), 'mcp.oauth.start', { serverId: r.serverId });
    assert.equal(sent[1].type, 'mcp.oauth.started');
    assert.equal(sent[1].sensitive, true, 'the authorization URL is not kept for replay');
    const redirect = await r.mock.authorize(sent[1].payload.authorizationUrl);
    await r.flow.extension.handleFrame(conn(false), 'mcp.oauth.callback', { url: redirect });
    assert.deepEqual(sent[2], { type: 'mcp.oauth.completed', payload: { ok: true, serverId: r.serverId }, sensitive: true });

    await r.flow.extension.handleFrame(conn(false), 'mcp.oauth.start', { serverId: 'missing' });
    assert.deepEqual(sent[3].payload, { ok: false, serverId: 'missing', error: 'MCP_SERVER_NOT_FOUND' });

    await r.flow.extension.handleFrame(conn(false), 'mcp.oauth.signout', { serverId: r.serverId });
    assert.deepEqual(sent[4].payload, { ok: true, serverId: r.serverId });
    assert.equal(r.mgr.listServers().find((s) => s.id === r.serverId)?.signedIn, false);
  } finally {
    await r.done();
  }
});
