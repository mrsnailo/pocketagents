/**
 * MCP OAuth sign-in, end to end (roadmap R3).
 *
 *   app -> runtime  mcp.oauth.start     { serverId }
 *   runtime -> app  mcp.oauth.started   { ok, serverId, authorizationUrl?, error? }   (this client only)
 *   app -> runtime  mcp.oauth.callback  { url }          the pocketagents://mcp/oauth/callback redirect
 *   runtime -> app  mcp.oauth.completed { ok, serverId?, error? }
 *   app -> runtime  mcp.oauth.signout   { serverId }
 *   runtime -> app  mcp.oauth.signed_out { ok, serverId }
 *
 * Replies go to the asking client only and are never kept for replay: a result replayed to
 * a later connection would look like the answer to a newer sign-in.
 *
 * start: ask the server without credentials, read the 401 challenge, find the protected
 * resource metadata and the authorization server, register a client (a client ID metadata
 * document when the server accepts one and a URL is configured, otherwise dynamic
 * registration), and build a PKCE authorization URL. The app opens it in a Custom Tab.
 * callback: check the state, exchange the code, store the tokens in the one secret store and
 * wait for the Keystore store to confirm before reporting success.
 *
 * Access tokens are refreshed shortly before they expire and once more when the server
 * answers 401. A paired computer can never start, finish or end a sign-in. Tokens, codes and
 * verifiers are never logged.
 */
import type { BridgeFrameExtension } from '../bridge/extensions.js';
import {
  McpOAuthError,
  buildAuthorizationUrl,
  createPkcePair,
  discoverAuthorizationServer,
  discoverProtectedResource,
  exchangeCodeForTokens,
  parseRedirectUri,
  parseWwwAuthenticate,
  randomState,
  refreshTokens,
  registerOAuthClient,
  type OAuthTokenSet,
} from './oauth.js';

export const MCP_OAUTH_REDIRECT_URI = 'pocketagents://mcp/oauth/callback';
const CLIENT_NAME = 'PocketAgents';
const PENDING_TTL_MS = 10 * 60_000;
const MAX_PENDING = 8;
/** Refresh this long before the access token expires. */
const EXPIRY_SKEW_MS = 60_000;

/** The part of McpManager the flow needs. */
export interface OAuthFlowServers {
  listServers(): Array<{ id: string; kind: string; url: string | null; auth: string }>;
  getSecret(name: string): string | undefined;
  setSecret(name: string, value: string): void;
  deleteSecret(name: string): void;
  dropRemoteClient(serverId: string): void;
}

export interface OAuthFlowOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Resolves once the Keystore store holds the current value of a secret. */
  confirmed?: (name: string) => Promise<void>;
  /**
   * HTTPS URL of a hosted client ID metadata document. Used as client_id when the
   * authorization server accepts one; without it the flow registers dynamically.
   */
  clientMetadataUrl?: () => string | null | undefined;
  log?: (entry: { level: 'info' | 'warn'; msg: string; [key: string]: unknown }) => void;
}

/** What is kept in the secret `mcp_<serverId>_oauth` (JSON). */
interface StoredOAuth {
  v: 1;
  accessToken: string;
  refreshToken?: string;
  /** Epoch ms; absent when the server gave no lifetime. */
  expiresAt?: number;
  scope?: string;
  clientId: string;
  clientSecret?: string;
  tokenEndpoint: string;
  issuer: string;
  resource: string;
  registration: 'cimd' | 'dcr';
}

interface PendingSignIn {
  serverId: string;
  verifier: string;
  createdAt: number;
  clientId: string;
  clientSecret?: string;
  tokenEndpoint: string;
  issuer: string;
  resource: string;
  registration: 'cimd' | 'dcr';
  scope?: string;
}

function secretName(serverId: string): string {
  return `mcp_${serverId}_oauth`;
}

function errorCode(e: unknown): string {
  if (e instanceof McpOAuthError) return e.code;
  return 'MCP_OAUTH_FAILED';
}

export class McpOAuthFlow {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly pending = new Map<string, PendingSignIn>();
  /** One refresh at a time per server: refresh tokens rotate, so two would race. */
  private readonly refreshing = new Map<string, Promise<string | undefined>>();
  /** Dynamic registrations made by this process, by issuer (a cancelled sign-in reuses its client). */
  private readonly registrations = new Map<string, { clientId: string; clientSecret?: string }>();

  constructor(private readonly servers: OAuthFlowServers, private readonly options: OAuthFlowOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
  }

  /** Build the authorization URL for a saved server. Nothing is stored yet. */
  async start(serverId: string): Promise<{ authorizationUrl: string; state: string }> {
    const server = this.servers.listServers().find((s) => s.id === serverId);
    if (!server || server.kind !== 'remote' || !server.url) throw new McpOAuthError('MCP_SERVER_NOT_FOUND');
    if (!/^https:\/\//.test(server.url)) throw new McpOAuthError('MCP_HTTPS_ONLY');

    const challenge = await this.challenge(server.url);
    const resourceMeta = await discoverProtectedResource(server.url, challenge.resourceMetadata, this.fetchImpl);
    const issuer = resourceMeta?.authorizationServers[0] ?? new URL(server.url).origin;
    const as = await discoverAuthorizationServer(issuer, { fetchImpl: this.fetchImpl, legacyFallback: !resourceMeta });
    const resource = resourceMeta?.resource ?? server.url;
    const scope = challenge.scope || resourceMeta?.scopesSupported?.join(' ') || undefined;

    const stored = this.read(serverId);
    const metadataUrl = this.options.clientMetadataUrl?.() ?? undefined;
    let client: { clientId: string; clientSecret?: string };
    let registration: 'cimd' | 'dcr';
    if (as.clientIdMetadataDocumentSupported && metadataUrl && /^https:\/\//.test(metadataUrl)) {
      client = { clientId: metadataUrl };
      registration = 'cimd';
    } else if (stored && stored.registration === 'dcr' && stored.issuer === as.issuer) {
      client = { clientId: stored.clientId, clientSecret: stored.clientSecret };
      registration = 'dcr';
    } else if (this.registrations.has(as.issuer)) {
      client = this.registrations.get(as.issuer)!;
      registration = 'dcr';
    } else if (as.registrationEndpoint) {
      client = await registerOAuthClient({ registrationEndpoint: as.registrationEndpoint, redirectUri: MCP_OAUTH_REDIRECT_URI, clientName: CLIENT_NAME, scope, fetchImpl: this.fetchImpl });
      this.registrations.set(as.issuer, client);
      registration = 'dcr';
    } else {
      throw new McpOAuthError('MCP_OAUTH_REGISTRATION_UNSUPPORTED');
    }

    const pkce = createPkcePair();
    const state = randomState();
    this.prunePending();
    this.pending.set(state, {
      serverId,
      verifier: pkce.verifier,
      createdAt: this.now(),
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      tokenEndpoint: as.tokenEndpoint,
      issuer: as.issuer,
      resource,
      registration,
      scope,
    });
    const authorizationUrl = buildAuthorizationUrl({
      authorizationEndpoint: as.authorizationEndpoint,
      clientId: client.clientId,
      redirectUri: MCP_OAUTH_REDIRECT_URI,
      scope,
      state,
      challenge: pkce.challenge,
      resource,
    });
    this.options.log?.({ level: 'info', msg: 'mcp.oauth.started', serverId, registration });
    return { authorizationUrl, state };
  }

  /** Finish a sign-in from the redirect the app received. Returns the server signed in to. */
  async complete(redirect: string): Promise<{ serverId: string }> {
    if (!redirect.startsWith(`${MCP_OAUTH_REDIRECT_URI}?`)) throw new McpOAuthError('MCP_OAUTH_CALLBACK_INVALID');
    const parsed = parseRedirectUri(redirect);
    if (!parsed || !parsed.state) throw new McpOAuthError('MCP_OAUTH_CALLBACK_INVALID');
    this.prunePending();
    const pending = this.pending.get(parsed.state);
    // An unknown state is a forged or stale redirect: nothing is exchanged.
    if (!pending) throw new McpOAuthError('MCP_OAUTH_STATE_MISMATCH');
    this.pending.delete(parsed.state);
    if (parsed.error || !parsed.code) throw new McpOAuthError(parsed.error === 'access_denied' ? 'MCP_OAUTH_DENIED' : 'MCP_OAUTH_AUTHORIZATION_FAILED');
    if (!this.servers.listServers().some((s) => s.id === pending.serverId)) throw new McpOAuthError('MCP_SERVER_NOT_FOUND');

    const tokens = await exchangeCodeForTokens({
      tokenEndpoint: pending.tokenEndpoint,
      clientId: pending.clientId,
      clientSecret: pending.clientSecret,
      resource: pending.resource,
      code: parsed.code,
      verifier: pending.verifier,
      redirectUri: MCP_OAUTH_REDIRECT_URI,
      fetchImpl: this.fetchImpl,
    });
    const name = secretName(pending.serverId);
    this.write(pending.serverId, this.merge(pending, tokens));
    this.servers.dropRemoteClient(pending.serverId);
    try {
      await this.options.confirmed?.(name);
    } catch {
      // Not safely stored: do not leave a sign-in that would vanish on the next restart.
      this.servers.deleteSecret(name);
      this.servers.dropRemoteClient(pending.serverId);
      throw new McpOAuthError('MCP_OAUTH_NOT_SAVED');
    }
    this.options.log?.({ level: 'info', msg: 'mcp.oauth.completed', serverId: pending.serverId, expires: tokens.expiresInSeconds !== undefined, refreshable: !!tokens.refreshToken });
    return { serverId: pending.serverId };
  }

  signOut(serverId: string): void {
    for (const [state, p] of this.pending) if (p.serverId === serverId) this.pending.delete(state);
    this.servers.deleteSecret(secretName(serverId));
    this.servers.dropRemoteClient(serverId);
  }

  /**
   * The access token to send, refreshed when it is about to expire or when `forceRefresh`
   * says the server just refused it. Undefined means the person has to sign in.
   */
  readonly accessToken = async (serverId: string, opts: { forceRefresh?: boolean } = {}): Promise<string | undefined> => {
    const stored = this.read(serverId);
    if (!stored) return undefined;
    const due = stored.expiresAt !== undefined && stored.expiresAt - EXPIRY_SKEW_MS <= this.now();
    if (!due && !opts.forceRefresh) return stored.accessToken;
    const running = this.refreshing.get(serverId);
    if (running) return running;
    const task = this.refresh(serverId, stored, !!opts.forceRefresh).finally(() => this.refreshing.delete(serverId));
    this.refreshing.set(serverId, task);
    return task;
  };

  readonly extension: BridgeFrameExtension = {
    handleFrame: async (conn, type, payload) => {
      if (type !== 'mcp.oauth.start' && type !== 'mcp.oauth.callback' && type !== 'mcp.oauth.signout') return false;
      const p = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      if (conn.isGateway?.()) {
        conn.send('error', { code: 'FORBIDDEN', message: 'Sign-in is only available in the app.', requestType: type });
        return true;
      }
      const serverId = typeof p.serverId === 'string' ? p.serverId : '';
      if (type === 'mcp.oauth.start') {
        try {
          const { authorizationUrl } = await this.start(serverId);
          conn.sendSensitive('mcp.oauth.started', { ok: true, serverId, authorizationUrl });
        } catch (e) {
          this.options.log?.({ level: 'warn', msg: 'mcp.oauth.start_failed', serverId, error: errorCode(e) });
          conn.sendSensitive('mcp.oauth.started', { ok: false, serverId, error: errorCode(e) });
        }
      } else if (type === 'mcp.oauth.callback') {
        try {
          const done = await this.complete(typeof p.url === 'string' ? p.url : '');
          conn.sendSensitive('mcp.oauth.completed', { ok: true, serverId: done.serverId });
        } catch (e) {
          this.options.log?.({ level: 'warn', msg: 'mcp.oauth.complete_failed', error: errorCode(e) });
          conn.sendSensitive('mcp.oauth.completed', { ok: false, error: errorCode(e) });
        }
      } else {
        this.signOut(serverId);
        conn.sendSensitive('mcp.oauth.signed_out', { ok: true, serverId });
      }
      return true;
    },
  };

  /** Ask the server without credentials and read its Bearer challenge, if it sends one. */
  private async challenge(url: string): Promise<{ resourceMetadata?: string; scope?: string }> {
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'pocket-agents', version: '1.0.0' } } }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (e) {
      throw new McpOAuthError('MCP_CONNECT_FAILED', e instanceof Error ? e.message : undefined);
    }
    await res.body?.cancel().catch(() => undefined);
    return res.status === 401 ? parseWwwAuthenticate(res.headers.get('www-authenticate')) : {};
  }

  private async refresh(serverId: string, stored: StoredOAuth, forced: boolean): Promise<string | undefined> {
    const stillValid = stored.expiresAt === undefined || stored.expiresAt > this.now();
    if (!stored.refreshToken) {
      // Nothing to refresh with. A refused or expired token means signing in again.
      if (forced || !stillValid) return undefined;
      return stored.accessToken;
    }
    try {
      const tokens = await refreshTokens({
        tokenEndpoint: stored.tokenEndpoint,
        clientId: stored.clientId,
        clientSecret: stored.clientSecret,
        resource: stored.resource,
        refreshToken: stored.refreshToken,
        fetchImpl: this.fetchImpl,
      });
      // Deleted or replaced while the request was in flight: do not bring it back.
      if (this.read(serverId)?.refreshToken !== stored.refreshToken) return this.read(serverId)?.accessToken;
      this.write(serverId, this.merge(stored, tokens));
      this.options.log?.({ level: 'info', msg: 'mcp.oauth.refreshed', serverId });
      return tokens.accessToken;
    } catch (e) {
      this.options.log?.({ level: 'warn', msg: 'mcp.oauth.refresh_failed', serverId, error: errorCode(e) });
      if (e instanceof McpOAuthError && e.code === 'MCP_OAUTH_INVALID_GRANT') {
        // The refresh token is spent or revoked: the stored sign-in is dead.
        this.servers.deleteSecret(secretName(serverId));
        this.servers.dropRemoteClient(serverId);
        return undefined;
      }
      // A network failure is not a sign-out: keep the sign-in and use the token while it lasts.
      return !forced && stillValid ? stored.accessToken : undefined;
    }
  }

  private merge(base: Pick<StoredOAuth, 'clientId' | 'clientSecret' | 'tokenEndpoint' | 'issuer' | 'resource' | 'registration' | 'scope'> & { refreshToken?: string }, tokens: OAuthTokenSet): StoredOAuth {
    return {
      v: 1,
      accessToken: tokens.accessToken,
      // A server that does not rotate keeps the refresh token it gave before.
      refreshToken: tokens.refreshToken ?? base.refreshToken,
      expiresAt: tokens.expiresInSeconds !== undefined ? this.now() + tokens.expiresInSeconds * 1000 : undefined,
      scope: tokens.scope ?? base.scope,
      clientId: base.clientId,
      clientSecret: base.clientSecret,
      tokenEndpoint: base.tokenEndpoint,
      issuer: base.issuer,
      resource: base.resource,
      registration: base.registration,
    };
  }

  private read(serverId: string): StoredOAuth | null {
    const raw = this.servers.getSecret(secretName(serverId));
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<StoredOAuth>;
      if (parsed.v !== 1 || typeof parsed.accessToken !== 'string' || typeof parsed.clientId !== 'string' || typeof parsed.tokenEndpoint !== 'string') return null;
      if (typeof parsed.issuer !== 'string' || typeof parsed.resource !== 'string') return null;
      return parsed as StoredOAuth;
    } catch {
      return null;
    }
  }

  private write(serverId: string, value: StoredOAuth): void {
    this.servers.setSecret(secretName(serverId), JSON.stringify(value));
  }

  private prunePending(): void {
    const cutoff = this.now() - PENDING_TTL_MS;
    for (const [state, p] of this.pending) if (p.createdAt < cutoff) this.pending.delete(state);
    while (this.pending.size >= MAX_PENDING) this.pending.delete(this.pending.keys().next().value as string);
  }
}
