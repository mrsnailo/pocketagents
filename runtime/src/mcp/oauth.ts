/**
 * MCP OAuth: authorization code + PKCE (S256). The runtime builds the
 * authorization URL and exchanges the code; the app opens the URL in Custom
 * Tabs and delivers the redirect back (deep link handling is ui:R8b).
 * Tokens are stored as secrets by the caller — never logged or echoed.
 */
import { createHash, randomBytes } from 'crypto';

export interface PkcePair {
  verifier: string;
  /** RFC 7636 S256: BASE64URL(SHA256(verifier)) without padding. */
  challenge: string;
}

export function createPkcePair(): PkcePair {
  const verifier = randomBytes(48).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function randomState(): string {
  return randomBytes(16).toString('base64url');
}

export interface AuthorizationUrlInput {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  scope?: string;
  state: string;
  challenge: string;
  /** RFC 8707: the MCP server the token is for. */
  resource?: string;
}

export function buildAuthorizationUrl(input: AuthorizationUrlInput): string {
  const url = new URL(input.authorizationEndpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('state', input.state);
  url.searchParams.set('code_challenge', input.challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  if (input.scope) url.searchParams.set('scope', input.scope);
  if (input.resource) url.searchParams.set('resource', input.resource);
  return url.toString();
}

/** Parse an OAuth redirect back: returns the code + state, or null when absent. */
export function parseRedirectUri(redirectUri: string): { code?: string; state?: string; error?: string } | null {
  try {
    const url = new URL(redirectUri);
    const code = url.searchParams.get('code') ?? undefined;
    const state = url.searchParams.get('state') ?? undefined;
    const error = url.searchParams.get('error') ?? undefined;
    if (!code && !error) return null;
    return { code, state, error };
  } catch {
    return null;
  }
}

export interface TokenExchangeInput {
  tokenEndpoint: string;
  clientId: string;
  code: string;
  verifier: string;
  redirectUri: string;
  fetchImpl?: typeof fetch;
}

export interface OAuthTokenResult {
  accessToken: string;
  refreshToken?: string;
  expiresInSeconds?: number;
  tokenType?: string;
}

export async function exchangeAuthorizationCode(input: TokenExchangeInput): Promise<OAuthTokenResult> {
  const fetchImpl = input.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await fetchImpl(input.tokenEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: input.code,
        client_id: input.clientId,
        redirect_uri: input.redirectUri,
        code_verifier: input.verifier,
      }).toString(),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e) {
    throw new Error(e instanceof Error ? `MCP_OAUTH_EXCHANGE_FAILED: ${e.message}` : 'MCP_OAUTH_EXCHANGE_FAILED');
  }
  if (!res.ok) throw new Error(`MCP_OAUTH_EXCHANGE_FAILED: HTTP ${res.status}`);
  let body: { access_token?: string; refresh_token?: string; expires_in?: number; token_type?: string };
  try {
    body = (await res.json()) as typeof body;
  } catch {
    throw new Error('MCP_OAUTH_EXCHANGE_FAILED: malformed token response');
  }
  if (!body.access_token) throw new Error('MCP_OAUTH_EXCHANGE_FAILED: no access_token');
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    expiresInSeconds: body.expires_in,
    tokenType: body.token_type,
  };
}

// ---------------------------------------------------------------------------
// Discovery, client registration and refresh (MCP authorization spec:
// RFC 9728 protected resource metadata, RFC 8414 server metadata, RFC 7591
// dynamic registration, client ID metadata documents, RFC 8707 resource).
// Every endpoint must be HTTPS. Nothing here logs a token or a code.
// ---------------------------------------------------------------------------

export class McpOAuthError extends Error {
  readonly code: string;
  constructor(code: string, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
  }
}

const MAX_METADATA_BYTES = 256 * 1024;

function httpsUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** Parse the Bearer challenge of a `WWW-Authenticate` header. */
export function parseWwwAuthenticate(header: string | null | undefined): { resourceMetadata?: string; scope?: string; error?: string } {
  const out: { resourceMetadata?: string; scope?: string; error?: string } = {};
  if (!header) return out;
  const params = /(resource_metadata|scope|error)\s*=\s*(?:"([^"]*)"|([^\s,]+))/gi;
  for (let m = params.exec(header); m; m = params.exec(header)) {
    const value = m[2] ?? m[3] ?? '';
    const key = m[1].toLowerCase();
    if (key === 'resource_metadata') out.resourceMetadata = value;
    else if (key === 'scope') out.scope = value;
    else out.error = value;
  }
  return out;
}

async function fetchJson(url: string, fetchImpl: typeof fetch, init?: RequestInit): Promise<{ status: number; body: Record<string, unknown> | null }> {
  let res: Response;
  try {
    res = await fetchImpl(url, { ...init, headers: { accept: 'application/json', ...(init?.headers as Record<string, string> | undefined) }, signal: AbortSignal.timeout(10_000) });
  } catch (e) {
    throw new McpOAuthError('MCP_OAUTH_NETWORK', e instanceof Error ? e.message : undefined);
  }
  let text = '';
  try {
    text = await res.text();
  } catch {
    return { status: res.status, body: null };
  }
  if (text.length > MAX_METADATA_BYTES) return { status: res.status, body: null };
  try {
    const parsed = JSON.parse(text) as unknown;
    return { status: res.status, body: parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null };
  } catch {
    return { status: res.status, body: null };
  }
}

export interface ProtectedResourceMetadata {
  resource: string;
  authorizationServers: string[];
  scopesSupported?: string[];
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.length > 0) : [];
}

/**
 * Find the protected resource metadata for an MCP server: the URL named in the 401
 * challenge first, then the well-known path for the endpoint, then the origin root.
 * Returns null when the server publishes none (pre-2025-06 servers).
 */
export async function discoverProtectedResource(serverUrl: string, hint: string | undefined, fetchImpl: typeof fetch = fetch): Promise<ProtectedResourceMetadata | null> {
  const server = new URL(serverUrl);
  const candidates: string[] = [];
  const hinted = httpsUrl(hint);
  if (hinted) candidates.push(hinted);
  const path = server.pathname.replace(/\/+$/, '');
  if (path) candidates.push(`${server.origin}/.well-known/oauth-protected-resource${path}`);
  candidates.push(`${server.origin}/.well-known/oauth-protected-resource`);
  for (const url of [...new Set(candidates)]) {
    const { status, body } = await fetchJson(url, fetchImpl);
    if (status !== 200 || !body) continue;
    const authorizationServers = strings(body.authorization_servers).map(httpsUrl).filter((v): v is string => !!v);
    if (authorizationServers.length === 0) continue;
    const resource = httpsUrl(body.resource) ?? serverUrl;
    // The document must describe this server, not another one.
    if (new URL(resource).origin !== server.origin) throw new McpOAuthError('MCP_OAUTH_RESOURCE_MISMATCH');
    const scopes = strings(body.scopes_supported);
    return { resource, authorizationServers, scopesSupported: scopes.length > 0 ? scopes : undefined };
  }
  return null;
}

export interface AuthorizationServerMetadata {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  scopesSupported?: string[];
  /** True when the server accepts an HTTPS URL as client_id (client ID metadata document). */
  clientIdMetadataDocumentSupported: boolean;
}

function sameIssuer(a: string, b: string): boolean {
  return a.replace(/\/+$/, '') === b.replace(/\/+$/, '');
}

/**
 * Read the authorization server's metadata (RFC 8414, then OpenID discovery). When the
 * issuer came from the MCP server itself and publishes nothing, `legacyFallback` gives
 * the 2025-03-26 default endpoints on that origin.
 */
export async function discoverAuthorizationServer(issuer: string, opts: { fetchImpl?: typeof fetch; legacyFallback?: boolean } = {}): Promise<AuthorizationServerMetadata> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const base = new URL(issuer);
  if (base.protocol !== 'https:') throw new McpOAuthError('MCP_OAUTH_HTTPS_ONLY');
  const path = base.pathname.replace(/\/+$/, '');
  const candidates = path
    ? [
        `${base.origin}/.well-known/oauth-authorization-server${path}`,
        `${base.origin}/.well-known/openid-configuration${path}`,
        `${base.origin}${path}/.well-known/openid-configuration`,
      ]
    : [`${base.origin}/.well-known/oauth-authorization-server`, `${base.origin}/.well-known/openid-configuration`];
  for (const url of candidates) {
    const { status, body } = await fetchJson(url, fetchImpl);
    if (status !== 200 || !body) continue;
    if (typeof body.issuer !== 'string' || !sameIssuer(body.issuer, issuer)) throw new McpOAuthError('MCP_OAUTH_ISSUER_MISMATCH');
    const authorizationEndpoint = httpsUrl(body.authorization_endpoint);
    const tokenEndpoint = httpsUrl(body.token_endpoint);
    if (!authorizationEndpoint || !tokenEndpoint) throw new McpOAuthError('MCP_OAUTH_METADATA_INVALID');
    const methods = body.code_challenge_methods_supported;
    // The spec requires PKCE; a server that does not advertise S256 is refused.
    if (!strings(methods).includes('S256')) throw new McpOAuthError('MCP_OAUTH_PKCE_UNSUPPORTED');
    const scopes = strings(body.scopes_supported);
    return {
      issuer: body.issuer,
      authorizationEndpoint,
      tokenEndpoint,
      registrationEndpoint: httpsUrl(body.registration_endpoint),
      scopesSupported: scopes.length > 0 ? scopes : undefined,
      clientIdMetadataDocumentSupported: body.client_id_metadata_document_supported === true,
    };
  }
  if (opts.legacyFallback) {
    return {
      issuer: base.origin,
      authorizationEndpoint: `${base.origin}/authorize`,
      tokenEndpoint: `${base.origin}/token`,
      registrationEndpoint: `${base.origin}/register`,
      clientIdMetadataDocumentSupported: false,
    };
  }
  throw new McpOAuthError('MCP_OAUTH_METADATA_NOT_FOUND');
}

export interface RegisteredClient {
  clientId: string;
  clientSecret?: string;
}

/** RFC 7591 dynamic client registration as a public native client. */
export async function registerOAuthClient(input: { registrationEndpoint: string; redirectUri: string; clientName: string; scope?: string; fetchImpl?: typeof fetch }): Promise<RegisteredClient> {
  const { status, body } = await fetchJson(input.registrationEndpoint, input.fetchImpl ?? fetch, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: input.clientName,
      redirect_uris: [input.redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      application_type: 'native',
      ...(input.scope ? { scope: input.scope } : {}),
    }),
  });
  if (status < 200 || status >= 300 || !body || typeof body.client_id !== 'string' || !body.client_id) {
    throw new McpOAuthError('MCP_OAUTH_REGISTRATION_FAILED', `HTTP ${status}`);
  }
  return { clientId: body.client_id, clientSecret: typeof body.client_secret === 'string' && body.client_secret ? body.client_secret : undefined };
}

export interface TokenRequestInput {
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  /** RFC 8707: the MCP server the token is for. */
  resource?: string;
  fetchImpl?: typeof fetch;
}

export interface OAuthTokenSet extends OAuthTokenResult {
  scope?: string;
}

async function tokenRequest(input: TokenRequestInput, params: Record<string, string>, failure: string): Promise<OAuthTokenSet> {
  const form = new URLSearchParams({ ...params, client_id: input.clientId });
  if (input.clientSecret) form.set('client_secret', input.clientSecret);
  if (input.resource) form.set('resource', input.resource);
  const { status, body } = await fetchJson(input.tokenEndpoint, input.fetchImpl ?? fetch, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });
  if (status < 200 || status >= 300) {
    // invalid_grant means the code or refresh token is spent: the person must sign in again.
    if (body?.error === 'invalid_grant') throw new McpOAuthError('MCP_OAUTH_INVALID_GRANT');
    throw new McpOAuthError(failure, `HTTP ${status}`);
  }
  if (!body || typeof body.access_token !== 'string' || !body.access_token) throw new McpOAuthError(failure, 'no access_token');
  const tokenType = typeof body.token_type === 'string' ? body.token_type : undefined;
  if (tokenType && tokenType.toLowerCase() !== 'bearer') throw new McpOAuthError(failure, 'unsupported token type');
  const expires = typeof body.expires_in === 'number' ? body.expires_in : Number(body.expires_in);
  return {
    accessToken: body.access_token,
    refreshToken: typeof body.refresh_token === 'string' && body.refresh_token ? body.refresh_token : undefined,
    expiresInSeconds: Number.isFinite(expires) && expires > 0 ? expires : undefined,
    tokenType,
    scope: typeof body.scope === 'string' ? body.scope : undefined,
  };
}

export function exchangeCodeForTokens(input: TokenRequestInput & { code: string; verifier: string; redirectUri: string }): Promise<OAuthTokenSet> {
  return tokenRequest(input, { grant_type: 'authorization_code', code: input.code, redirect_uri: input.redirectUri, code_verifier: input.verifier }, 'MCP_OAUTH_EXCHANGE_FAILED');
}

export function refreshTokens(input: TokenRequestInput & { refreshToken: string }): Promise<OAuthTokenSet> {
  return tokenRequest(input, { grant_type: 'refresh_token', refresh_token: input.refreshToken }, 'MCP_OAUTH_REFRESH_FAILED');
}
