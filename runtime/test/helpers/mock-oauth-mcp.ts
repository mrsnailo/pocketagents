/**
 * Loopback mock of an OAuth-protected MCP server and its authorization server, for tests.
 * Speaks plain HTTP on 127.0.0.1; `fetchImpl` maps `https://mcp.mock.test` onto it so the
 * code under test keeps its HTTPS-only rules. All credentials are generated per run.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';

export const MOCK_ORIGIN = 'https://mcp.mock.test';
export const MOCK_MCP_URL = `${MOCK_ORIGIN}/mcp`;

export interface MockOAuthOptions {
  /** Where protected resource metadata is published. */
  resourceMetadata?: 'header' | 'well-known' | 'none';
  /** Authorization server metadata published at all (false = 2025-03-26 default endpoints). */
  serverMetadata?: boolean;
  dynamicRegistration?: boolean;
  clientIdMetadataDocument?: boolean;
  pkceMethods?: string[];
  expiresIn?: number;
  rotateRefreshTokens?: boolean;
  issueRefreshToken?: boolean;
  issuer?: string;
}

export interface MockOAuthServer {
  fetchImpl: typeof fetch;
  /** Act as the browser: approve (or deny) at the authorize URL and return the redirect. */
  authorize(authorizationUrl: string, opts?: { deny?: boolean }): Promise<string>;
  /** Make the server refuse this access token from now on. */
  revokeAccessToken(token: string): void;
  revokeRefreshTokens(): void;
  readonly requests: Array<{ method: string; path: string; body: string; authorization?: string }>;
  readonly issuedAccessTokens: string[];
  readonly registeredClients: string[];
  count(path: string): number;
  close(): Promise<void>;
}

function read(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => resolve(data));
  });
}

function json(res: ServerResponse, body: unknown, status = 200, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

export async function startMockOAuthMcp(options: MockOAuthOptions = {}): Promise<MockOAuthServer> {
  const o = {
    resourceMetadata: 'header' as const,
    serverMetadata: true,
    dynamicRegistration: true,
    clientIdMetadataDocument: false,
    pkceMethods: ['S256'],
    expiresIn: 3600,
    rotateRefreshTokens: true,
    issueRefreshToken: true,
    issuer: MOCK_ORIGIN,
    ...options,
  };
  const requests: MockOAuthServer['requests'] = [];
  const clients = new Set<string>();
  const codes = new Map<string, { clientId: string; challenge: string; redirectUri: string; resource: string | null }>();
  const accessTokens = new Set<string>();
  const refreshTokens = new Map<string, string>();
  const issuedAccessTokens: string[] = [];
  const registeredClients: string[] = [];

  const issue = (clientId: string): Record<string, unknown> => {
    const access = `at-${randomBytes(12).toString('hex')}`;
    accessTokens.add(access);
    issuedAccessTokens.push(access);
    const out: Record<string, unknown> = { access_token: access, token_type: 'Bearer', expires_in: o.expiresIn, scope: 'read write' };
    if (o.issueRefreshToken) {
      const refresh = `rt-${randomBytes(12).toString('hex')}`;
      refreshTokens.set(refresh, clientId);
      out.refresh_token = refresh;
    }
    return out;
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', MOCK_ORIGIN);
    const body = await read(req);
    requests.push({ method: req.method ?? 'GET', path: url.pathname, body, authorization: req.headers.authorization });

    if (url.pathname === '/.well-known/oauth-protected-resource/mcp') {
      if (o.resourceMetadata === 'none') return json(res, { error: 'not_found' }, 404);
      return json(res, { resource: MOCK_MCP_URL, authorization_servers: [o.issuer], scopes_supported: ['read', 'write'] });
    }
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      if (!o.serverMetadata) return json(res, { error: 'not_found' }, 404);
      return json(res, {
        issuer: o.issuer,
        authorization_endpoint: `${MOCK_ORIGIN}/authorize`,
        token_endpoint: `${MOCK_ORIGIN}/token`,
        ...(o.dynamicRegistration ? { registration_endpoint: `${MOCK_ORIGIN}/register` } : {}),
        code_challenge_methods_supported: o.pkceMethods,
        client_id_metadata_document_supported: o.clientIdMetadataDocument,
      });
    }
    if (url.pathname === '/register' && req.method === 'POST') {
      if (!o.dynamicRegistration) return json(res, { error: 'not_found' }, 404);
      const meta = JSON.parse(body) as { redirect_uris?: string[]; token_endpoint_auth_method?: string };
      if (!meta.redirect_uris?.includes('pocketagents://mcp/oauth/callback') || meta.token_endpoint_auth_method !== 'none') {
        return json(res, { error: 'invalid_client_metadata' }, 400);
      }
      const clientId = `client-${randomBytes(6).toString('hex')}`;
      clients.add(clientId);
      registeredClients.push(clientId);
      return json(res, { client_id: clientId, redirect_uris: meta.redirect_uris }, 201);
    }
    if (url.pathname === '/authorize') {
      const q = url.searchParams;
      const clientId = q.get('client_id') ?? '';
      const known = clients.has(clientId) || (o.clientIdMetadataDocument && clientId.startsWith('https://'));
      const redirectUri = q.get('redirect_uri') ?? '';
      if (!known || q.get('response_type') !== 'code' || q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge') || redirectUri !== 'pocketagents://mcp/oauth/callback') {
        return json(res, { error: 'invalid_request' }, 400);
      }
      const back = new URL(redirectUri);
      back.searchParams.set('state', q.get('state') ?? '');
      if (q.get('deny') === '1') {
        back.searchParams.set('error', 'access_denied');
      } else {
        const code = `code-${randomBytes(8).toString('hex')}`;
        codes.set(code, { clientId, challenge: q.get('code_challenge')!, redirectUri, resource: q.get('resource') });
        back.searchParams.set('code', code);
      }
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      const form = new URLSearchParams(body);
      const clientId = form.get('client_id') ?? '';
      if (form.get('grant_type') === 'authorization_code') {
        const grant = codes.get(form.get('code') ?? '');
        codes.delete(form.get('code') ?? '');
        const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
        if (!grant || grant.clientId !== clientId || grant.challenge !== challenge || grant.redirectUri !== form.get('redirect_uri') || grant.resource !== form.get('resource')) {
          return json(res, { error: 'invalid_grant' }, 400);
        }
        return json(res, issue(clientId));
      }
      if (form.get('grant_type') === 'refresh_token') {
        const token = form.get('refresh_token') ?? '';
        if (refreshTokens.get(token) !== clientId) return json(res, { error: 'invalid_grant' }, 400);
        if (o.rotateRefreshTokens) refreshTokens.delete(token);
        const out = issue(clientId);
        if (!o.rotateRefreshTokens) {
          refreshTokens.delete(out.refresh_token as string);
          delete out.refresh_token;
        }
        return json(res, out);
      }
      return json(res, { error: 'unsupported_grant_type' }, 400);
    }
    if (url.pathname === '/mcp' && req.method === 'POST') {
      const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
      if (!bearer || !accessTokens.has(bearer)) {
        const challenge = o.resourceMetadata === 'header'
          ? `Bearer resource_metadata="${MOCK_ORIGIN}/.well-known/oauth-protected-resource/mcp", scope="read write"`
          : 'Bearer';
        res.writeHead(401, { 'www-authenticate': challenge, 'content-type': 'text/plain' });
        return res.end('unauthorized');
      }
      const msg = JSON.parse(body || '{}') as { id?: number; method?: string; params?: { name?: string } };
      if (msg.method === 'initialize') return json(res, { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'mock', version: '1' } } });
      if (msg.method === 'notifications/initialized') { res.writeHead(202); return res.end(); }
      if (msg.method === 'tools/list') return json(res, { jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'search_pages', description: 'Search pages', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] } });
      if (msg.method === 'tools/call') return json(res, { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `called ${msg.params?.name}` }] } });
      return json(res, { jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32601, message: 'method not found' } });
    }
    json(res, { error: 'not_found' }, 404);
  });
  const port = await new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));

  const fetchImpl: typeof fetch = (input, init) => {
    const target = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (!target.startsWith(`${MOCK_ORIGIN}/`)) return Promise.reject(new Error(`unexpected request outside the mock: ${new URL(target).origin}`));
    return fetch(`http://127.0.0.1:${port}${target.slice(MOCK_ORIGIN.length)}`, init);
  };

  return {
    fetchImpl,
    requests,
    issuedAccessTokens,
    registeredClients,
    count: (path) => requests.filter((r) => r.path === path).length,
    revokeAccessToken: (token) => { accessTokens.delete(token); },
    revokeRefreshTokens: () => refreshTokens.clear(),
    async authorize(authorizationUrl, opts = {}) {
      const url = new URL(authorizationUrl);
      if (opts.deny) url.searchParams.set('deny', '1');
      const res = await fetchImpl(url.toString(), { redirect: 'manual' });
      const location = res.headers.get('location');
      if (res.status !== 302 || !location) throw new Error(`authorize refused: HTTP ${res.status}`);
      return location;
    },
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}
