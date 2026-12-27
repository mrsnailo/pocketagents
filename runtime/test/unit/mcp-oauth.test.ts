import test from 'node:test';
import assert from 'node:assert';
import { createHash } from 'crypto';
import { createServer, type Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { buildAuthorizationUrl, createPkcePair, exchangeAuthorizationCode, parseRedirectUri, randomState } from '../../src/mcp/oauth.ts';

test('oauth: PKCE pair is RFC 7636 S256', () => {
  const { verifier, challenge } = createPkcePair();
  assert.ok(verifier.length >= 43, 'verifier is high-entropy');
  assert.equal(challenge, createHash('sha256').update(verifier).digest('base64url'));
  // a second pair differs
  const other = createPkcePair();
  assert.notEqual(other.verifier, verifier);
});

test('oauth: authorization URL carries the required query parameters', () => {
  const { challenge } = createPkcePair();
  const url = buildAuthorizationUrl({
    authorizationEndpoint: 'https://auth.example.test/authorize',
    clientId: 'client-1',
    redirectUri: 'pocketagents://mcp/oauth/callback',
    scope: 'mcp:tools',
    state: randomState(),
    challenge,
  });
  const parsed = new URL(url);
  assert.equal(parsed.origin + parsed.pathname, 'https://auth.example.test/authorize');
  assert.equal(parsed.searchParams.get('response_type'), 'code');
  assert.equal(parsed.searchParams.get('client_id'), 'client-1');
  assert.equal(parsed.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(parsed.searchParams.get('code_challenge'), challenge);
  assert.ok(parsed.searchParams.get('state'));
});

test('oauth: redirect parse extracts code/state and rejects garbage', () => {
  const ok = parseRedirectUri('pocketagents://mcp/oauth/callback?code=abc&state=xyz');
  assert.equal(ok?.code, 'abc');
  assert.equal(ok?.state, 'xyz');
  const err = parseRedirectUri('pocketagents://mcp/oauth/callback?error=access_denied');
  assert.equal(err?.error, 'access_denied');
  assert.equal(parseRedirectUri('pocketagents://mcp/oauth/callback'), null, 'no code or error');
  assert.equal(parseRedirectUri('::::'), null);
});

function withServer(server: Server, fn: (port: number) => Promise<void>): Promise<void> {
  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', async () => {
      try {
        await fn((server.address() as AddressInfo).port);
        server.close(() => resolve());
      } catch (e) {
        server.close(() => reject(e as Error));
      }
    });
  });
}

test('oauth: code exchange posts the PKCE verifier and returns the token', async () => {
  let sawBody = '';
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      sawBody = body;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'at-123', refresh_token: 'rt-9', expires_in: 3600, token_type: 'Bearer' }));
    });
  });
  await withServer(server, async (port) => {
    const result = await exchangeAuthorizationCode({
      tokenEndpoint: `http://127.0.0.1:${port}/token`,
      clientId: 'client-1',
      code: 'the-code',
      verifier: 'the-verifier',
      redirectUri: 'pocketagents://mcp/oauth/callback',
    });
    assert.equal(result.accessToken, 'at-123');
    assert.equal(result.refreshToken, 'rt-9');
    assert.equal(result.expiresInSeconds, 3600);
    const params = new URLSearchParams(sawBody);
    assert.equal(params.get('grant_type'), 'authorization_code');
    assert.equal(params.get('code_verifier'), 'the-verifier');
    assert.equal(params.get('client_id'), 'client-1');
  });
});

test('oauth: failed exchange surfaces a structured error', async () => {
  const server = createServer((_req, res) => {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'invalid_grant' }));
  });
  await withServer(server, async (port) => {
    await assert.rejects(
      () =>
        exchangeAuthorizationCode({
          tokenEndpoint: `http://127.0.0.1:${port}/token`,
          clientId: 'client-1',
          code: 'bad',
          verifier: 'v',
          redirectUri: 'pocketagents://mcp/oauth/callback',
        }),
      /MCP_OAUTH_EXCHANGE_FAILED: HTTP 400/,
    );
  });
});
