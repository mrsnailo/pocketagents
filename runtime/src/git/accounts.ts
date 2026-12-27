/**
 * Git accounts (docs/git-integration-design.md §3.3, §4, §8): GitHub device flow, PAT
 * and generic-host tokens, token refresh, commit identity and the `git.*` bridge frames.
 *
 * Custody: Android owns persistence (Keystore). A new or refreshed credential is sent to
 * an Android client as `git.credentials.persist` (a frame never kept in the replay
 * buffer) and only counts as saved once that client answers `git.credentials.persisted`
 * ok. Restores arrive through the existing `secrets.set` mechanism as `git:<host>`.
 */
import { randomUUID } from 'node:crypto';
import {
  GITHUB_HOST,
  GitAccountMetadataStore,
  GitCredentialVault,
  GitUrlError,
  githubNoreplyEmail,
  gitSecretName,
  hostFromSecretName,
  normalizeGitHost,
  parseGitSecret,
  parseHttpsRemote,
  readGithubClientId,
  serializeGitSecret,
  type GitAccountKind,
  type GitAccountProvider,
  type GitAccountRecord,
  type GitConfigStore,
  type GitCredential,
  type GitCredentialSecret,
} from './credentials.js';
import { GitHubAuthClient, GitHubAuthError, describeOAuthError, type GitHubTokenSet, type GitHubUser } from './github-auth.js';
import type { GitIdentity } from './runner.js';

/** One open bridge client, as seen by the accounts service. */
export interface GitBridgeConnection {
  /** Normal frame (recorded for replay like any other). */
  send(type: string, payload: unknown): void;
  /** Frame carrying a secret: never recorded, replayed, spilled or broadcast. */
  sendSensitive(type: string, payload: unknown): void;
  onClose(listener: () => void): void;
  isOpen(): boolean;
}

export type GitAccountStatus = 'connected' | 'locked' | 'needs_reconnect';

/** What clients see. Never contains a token. */
export interface GitAccountSummary {
  host: string;
  provider: GitAccountProvider;
  kind: GitAccountKind;
  login: string;
  displayName?: string;
  email?: string;
  verified: boolean;
  /** connected: token in memory; locked: not restored yet; needs_reconnect: expired/rejected. */
  status: GitAccountStatus;
  /** Access-token expiry (epoch ms) when the token expires. */
  expiresAt?: number;
  /** The GitHub account used for commit identity when a project names no account. */
  isDefault: boolean;
}

export interface GitAccountsSnapshot {
  accounts: GitAccountSummary[];
  githubClientIdConfigured: boolean;
}

export type RemoteValidator = (url: string, credential: GitCredential, signal?: AbortSignal) => Promise<{ ok: true } | { ok: false; error: string }>;

export interface GitAccountsServiceOptions {
  config: GitConfigStore;
  github?: GitHubAuthClient;
  /** Broadcast a normal frame to every client. */
  broadcast: (type: string, payload: unknown) => void;
  /** `git ls-remote` against a test URL with a not-yet-saved credential. */
  validateRemote?: RemoteValidator;
  /** Called whenever the set of in-memory token literals changes (output scrubbing). */
  onSecretsChanged?: (literals: string[]) => void;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  persistTimeoutMs?: number;
  /** Refresh this long before the access token expires. */
  refreshSkewMs?: number;
  log?: (event: { level: 'info' | 'warn' | 'error'; msg: string; [key: string]: unknown }) => void;
}

interface DeviceFlow {
  flowId: string;
  conn: GitBridgeConnection;
  clientId: string;
  deviceCode: string;
  interval: number;
  expiresAt: number;
  controller: AbortController;
  status: string;
}

interface PendingPersist {
  resolve: () => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

const GITHUB_TOKEN_USERNAME = 'x-access-token';
const DEFAULT_PERSIST_TIMEOUT_MS = 15_000;
const DEFAULT_REFRESH_SKEW_MS = 5 * 60 * 1000;
const MAX_TOKEN_LENGTH = 4096;

export class GitAccountError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'GitAccountError';
  }
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('aborted'));
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function cleanText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const v = value.trim();
  return v && v.length <= max && !/[\r\n\0<>]/.test(v) ? v : undefined;
}

export class GitAccountsService {
  private readonly vault = new GitCredentialVault();
  private readonly metadata: GitAccountMetadataStore;
  private readonly github: GitHubAuthClient;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly persistTimeoutMs: number;
  private readonly refreshSkewMs: number;
  private readonly pendingPersists = new Map<string, PendingPersist>();
  private readonly persisters: GitBridgeConnection[] = [];
  /** Hosts whose refreshed credential still has to reach the Keystore. */
  private readonly unpersisted = new Set<string>();
  private readonly refreshing = new Map<string, Promise<GitCredentialSecret | null>>();
  private readonly needsReconnect = new Set<string>();
  private deviceFlow: DeviceFlow | null = null;

  constructor(private readonly options: GitAccountsServiceOptions) {
    this.metadata = new GitAccountMetadataStore(options.config);
    this.github = options.github ?? new GitHubAuthClient();
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? defaultSleep;
    this.persistTimeoutMs = options.persistTimeoutMs ?? DEFAULT_PERSIST_TIMEOUT_MS;
    this.refreshSkewMs = options.refreshSkewMs ?? DEFAULT_REFRESH_SKEW_MS;
  }

  // ---------------------------------------------------------------------------------
  // Custody
  // ---------------------------------------------------------------------------------

  /**
   * `secrets.set` hook. Returns null for names this service does not own, otherwise
   * whether the value was accepted. An empty value clears the in-memory credential.
   */
  setSecret(name: unknown, value: unknown): { ok: boolean; error?: string } | null {
    const host = hostFromSecretName(name);
    if (host === null) return typeof name === 'string' && name.startsWith('git:') ? { ok: false, error: 'GIT_HOST_INVALID' } : null;
    if (value === '' || value === null || value === undefined) {
      this.vault.delete(host);
      this.secretsChanged();
      return { ok: true };
    }
    try {
      const secret = parseGitSecret(host, String(value));
      if (this.vault.set(secret)) {
        this.needsReconnect.delete(host);
        this.secretsChanged();
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'GIT_SECRET_INVALID' };
    }
  }

  /**
   * Credential for the helper. Refreshes an expiring GitHub App token first. Only HTTPS
   * is ever served (the broker enforces protocol and host too).
   */
  async credentialFor(host: string): Promise<GitCredential | null> {
    let normalized: string;
    try {
      normalized = normalizeGitHost(host);
    } catch {
      return null;
    }
    let secret = this.vault.get(normalized);
    if (!secret) return null;
    if (this.needsRefresh(secret)) {
      const refreshed = await this.refresh(normalized);
      if (refreshed) secret = refreshed;
      else if (secret.expiresAt !== undefined && secret.expiresAt <= this.now()) return null;
    }
    return { username: secret.username, password: secret.token };
  }

  /** Commit identity for a project's host, else the default GitHub account; null when none. */
  identityFor(host?: string): GitIdentity | null {
    const accounts = this.metadata.list();
    const pick = (h: string | undefined) => (h ? accounts.find((a) => a.host === h && a.email) : undefined);
    let normalized: string | undefined;
    try {
      normalized = host ? normalizeGitHost(host) : undefined;
    } catch {
      normalized = undefined;
    }
    const account = pick(normalized) ?? pick(GITHUB_HOST);
    if (!account?.email) return null;
    return { name: account.displayName ?? account.login, email: account.email };
  }

  /** Token literals currently in memory (for scrubbing tool output). */
  secretLiterals(): string[] {
    return this.vault.literals();
  }

  snapshot(): GitAccountsSnapshot {
    const accounts = this.metadata.list().map((a): GitAccountSummary => {
      const secret = this.vault.get(a.host);
      let status: GitAccountStatus = secret ? 'connected' : 'locked';
      if (secret && (this.needsReconnect.has(a.host) || this.isDead(secret))) status = 'needs_reconnect';
      return {
        host: a.host,
        provider: a.provider,
        kind: a.kind,
        login: a.login,
        ...(a.displayName ? { displayName: a.displayName } : {}),
        ...(a.email ? { email: a.email } : {}),
        verified: a.verified,
        status,
        ...(secret?.expiresAt !== undefined ? { expiresAt: secret.expiresAt } : {}),
        isDefault: a.host === GITHUB_HOST,
      };
    });
    return { accounts, githubClientIdConfigured: readGithubClientId(this.options.config) !== null };
  }

  // ---------------------------------------------------------------------------------
  // Frames
  // ---------------------------------------------------------------------------------

  /** Handle a `git.*` frame from a client. Returns false for frames it does not own. */
  async handleFrame(conn: GitBridgeConnection, type: string, payload: unknown): Promise<boolean> {
    const p = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    switch (type) {
      case 'git.accounts.list':
        conn.send('git.accounts.updated', this.snapshot());
        return true;
      case 'git.accounts.addToken':
        await this.addToken(conn, p);
        return true;
      case 'git.accounts.remove':
        await this.remove(conn, p);
        return true;
      case 'git.github.deviceStart':
        await this.deviceStart(conn);
        return true;
      case 'git.github.deviceCancel':
        if (this.deviceFlow && (p.flowId === undefined || p.flowId === this.deviceFlow.flowId)) this.finishFlow(this.deviceFlow, 'cancelled');
        return true;
      case 'git.github.devicePoll': {
        const flow = this.deviceFlow;
        conn.send('git.github.deviceStatus', flow && flow.flowId === p.flowId
          ? { flowId: flow.flowId, status: flow.status }
          : { flowId: typeof p.flowId === 'string' ? p.flowId : '', status: 'cancelled' });
        return true;
      }
      case 'git.credentials.attach':
        this.attachPersister(conn);
        return true;
      case 'git.credentials.persisted':
        this.onPersisted(p);
        return true;
      default:
        return false;
    }
  }

  /** A client that can write the Keystore; used for refreshed tokens. */
  attachPersister(conn: GitBridgeConnection): void {
    if (!this.persisters.includes(conn)) {
      this.persisters.push(conn);
      conn.onClose(() => {
        const i = this.persisters.indexOf(conn);
        if (i >= 0) this.persisters.splice(i, 1);
      });
    }
    conn.send('git.credentials.attached', { ok: true });
    void this.flushUnpersisted();
  }

  // ---------------------------------------------------------------------------------
  // Device flow
  // ---------------------------------------------------------------------------------

  private async deviceStart(conn: GitBridgeConnection): Promise<void> {
    const clientId = readGithubClientId(this.options.config);
    if (!clientId) {
      conn.send('git.github.deviceStatus', {
        flowId: '',
        status: 'error',
        code: 'GITHUB_CLIENT_ID_MISSING',
        error: 'No GitHub App client id is configured. Use a personal access token instead.',
      });
      return;
    }
    if (this.deviceFlow) this.finishFlow(this.deviceFlow, 'cancelled');
    const controller = new AbortController();
    let code;
    try {
      code = await this.github.requestDeviceCode(clientId, controller.signal);
    } catch (e) {
      const err = e instanceof GitHubAuthError ? e : new GitHubAuthError('GITHUB_NETWORK_ERROR', 'Could not reach GitHub');
      conn.send('git.github.deviceStatus', { flowId: '', status: 'error', code: err.code, error: err.message });
      return;
    }
    const flow: DeviceFlow = {
      flowId: randomUUID(),
      conn,
      clientId,
      deviceCode: code.deviceCode,
      interval: code.interval,
      expiresAt: this.now() + code.expiresIn * 1000,
      controller,
      status: 'pending',
    };
    this.deviceFlow = flow;
    conn.onClose(() => {
      if (this.deviceFlow === flow) this.finishFlow(flow, 'cancelled', undefined, false);
    });
    conn.send('git.github.device', {
      flowId: flow.flowId,
      userCode: code.userCode,
      verificationUri: code.verificationUri,
      expiresIn: code.expiresIn,
      interval: code.interval,
    });
    void this.runDeviceFlow(flow);
  }

  /** Poll until authorized, denied, expired or cancelled (honours interval/slow_down). */
  private async runDeviceFlow(flow: DeviceFlow): Promise<void> {
    const signal = flow.controller.signal;
    try {
      for (;;) {
        await this.sleep(flow.interval * 1000, signal);
        if (this.now() >= flow.expiresAt) return this.finishFlow(flow, 'expired', { error: describeOAuthError('expired_token') });
        const result = await this.github.pollDeviceToken(flow.clientId, flow.deviceCode, signal);
        if (signal.aborted) return;
        switch (result.status) {
          case 'pending':
            this.emitFlow(flow, 'pending');
            continue;
          case 'slow_down':
            flow.interval = Math.max(flow.interval + 5, result.interval);
            this.emitFlow(flow, 'pending', { interval: flow.interval });
            continue;
          case 'expired':
            return this.finishFlow(flow, 'expired', { error: describeOAuthError('expired_token') });
          case 'denied':
            return this.finishFlow(flow, 'denied', { error: describeOAuthError('access_denied') });
          case 'error':
            // Transient network trouble keeps polling until the code expires.
            if (result.code === 'GITHUB_NETWORK_ERROR' || result.code === 'GITHUB_TIMEOUT') continue;
            return this.finishFlow(flow, 'error', { code: result.code, error: describeOAuthError(result.code.replace(/^GITHUB_/, '').toLowerCase()) });
          case 'authorized':
            await this.completeGithubSignIn(flow, result.tokens);
            return;
        }
      }
    } catch (e) {
      if (signal.aborted) return;
      this.finishFlow(flow, 'error', { code: 'GITHUB_DEVICE_FLOW_FAILED', error: e instanceof Error ? e.message : 'GitHub sign-in failed' });
    }
  }

  private async completeGithubSignIn(flow: DeviceFlow, tokens: GitHubTokenSet): Promise<void> {
    this.emitFlow(flow, 'saving');
    let user: GitHubUser;
    try {
      user = await this.github.fetchUser(tokens.accessToken, flow.controller.signal);
    } catch (e) {
      const err = e instanceof GitHubAuthError ? e : new GitHubAuthError('GITHUB_NETWORK_ERROR', 'Could not reach GitHub');
      return this.finishFlow(flow, 'error', { code: err.code, error: err.message });
    }
    const now = this.now();
    const secret: GitCredentialSecret = {
      v: 1,
      host: GITHUB_HOST,
      kind: 'github_app',
      username: GITHUB_TOKEN_USERNAME,
      token: tokens.accessToken,
      ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
      ...(tokens.expiresAt !== undefined ? { expiresAt: tokens.expiresAt } : {}),
      ...(tokens.refreshExpiresAt !== undefined ? { refreshExpiresAt: tokens.refreshExpiresAt } : {}),
      updatedAt: now,
    };
    const record = this.githubRecord(user, 'github_app', flow.clientId, now);
    try {
      await this.persistAndInstall(flow.conn, secret, record);
    } catch (e) {
      return this.finishFlow(flow, 'error', { code: 'GIT_SECURE_STORAGE_FAILED', error: e instanceof Error ? e.message : 'Secure storage failed' });
    }
    this.finishFlow(flow, 'authorized', { login: user.login, ...(user.name ? { displayName: user.name } : {}) });
  }

  private emitFlow(flow: DeviceFlow, status: string, extra: Record<string, unknown> = {}): void {
    if (flow.status === status && Object.keys(extra).length === 0) return;
    flow.status = status;
    if (flow.conn.isOpen()) flow.conn.send('git.github.deviceStatus', { flowId: flow.flowId, status, ...extra });
  }

  private finishFlow(flow: DeviceFlow, status: string, extra: Record<string, unknown> = {}, notify = true): void {
    if (this.deviceFlow === flow) this.deviceFlow = null;
    flow.controller.abort();
    flow.status = status;
    if (notify && flow.conn.isOpen()) flow.conn.send('git.github.deviceStatus', { flowId: flow.flowId, status, ...extra });
  }

  // ---------------------------------------------------------------------------------
  // Tokens (PAT / generic host)
  // ---------------------------------------------------------------------------------

  private async addToken(conn: GitBridgeConnection, p: Record<string, unknown>): Promise<void> {
    const requestId = typeof p.requestId === 'string' ? p.requestId.slice(0, 100) : undefined;
    let host = '';
    const reply = (body: Record<string, unknown>) => conn.send('git.accounts.added', { ...(requestId ? { requestId } : {}), host, ...body });
    try {
      host = normalizeGitHost(typeof p.host === 'string' && p.host.trim() ? p.host : GITHUB_HOST);
      const token = typeof p.token === 'string' ? p.token.trim() : '';
      if (!token || token.length > MAX_TOKEN_LENGTH || /[\s\0]/.test(token)) throw new GitAccountError('GIT_TOKEN_INVALID', 'Enter a valid token');
      const now = this.now();
      let secret: GitCredentialSecret;
      let record: GitAccountRecord;
      if (host === GITHUB_HOST) {
        let user: GitHubUser;
        try {
          user = await this.github.fetchUser(token);
        } catch (e) {
          if (e instanceof GitHubAuthError) {
            throw new GitAccountError(e.code, e.code === 'GITHUB_TOKEN_REJECTED' ? 'GitHub rejected this token. Check it was copied completely and has not expired.' : e.message);
          }
          throw e;
        }
        secret = { v: 1, host, kind: 'pat', username: user.login, token, updatedAt: now };
        record = this.githubRecord(user, 'pat', undefined, now);
      } else {
        const username = cleanText(p.username, 256);
        if (!username || /\s/.test(username)) throw new GitAccountError('GIT_USERNAME_REQUIRED', 'Enter the username for this host');
        const email = cleanText(p.email, 254);
        if (email !== undefined && !/^[^@\s]+@[^@\s]+$/.test(email)) throw new GitAccountError('GIT_EMAIL_INVALID', 'Enter a valid commit email or leave it empty');
        let verified = false;
        const testUrl = typeof p.testUrl === 'string' ? p.testUrl.trim() : '';
        if (testUrl) {
          let parsed;
          try {
            parsed = parseHttpsRemote(testUrl);
          } catch (e) {
            const code = e instanceof GitUrlError ? e.code : 'GIT_URL_INVALID';
            throw new GitAccountError(code, code === 'GIT_URL_USERINFO_REJECTED' ? 'Remove the username/token from the test URL' : 'The test URL must be an https:// repository URL');
          }
          if (parsed.host !== host) throw new GitAccountError('GIT_URL_HOST_MISMATCH', `The test URL must be on ${host}`);
          if (!this.options.validateRemote) throw new GitAccountError('GIT_VALIDATION_UNAVAILABLE', 'git is not available to check the token');
          const result = await this.options.validateRemote(parsed.url, { username, password: token });
          if (!result.ok) throw new GitAccountError('GIT_TOKEN_REJECTED', `${host} rejected these credentials: ${result.error}`);
          verified = true;
        }
        secret = { v: 1, host, kind: 'pat', username, token, updatedAt: now };
        record = {
          host,
          provider: 'generic',
          kind: 'pat',
          login: username,
          ...(cleanText(p.displayName, 200) ? { displayName: cleanText(p.displayName, 200) } : {}),
          ...(email ? { email } : {}),
          verified,
          createdAt: this.metadata.get(host)?.createdAt ?? now,
          updatedAt: now,
        };
      }
      try {
        await this.persistAndInstall(conn, secret, record);
      } catch (e) {
        throw new GitAccountError('GIT_SECURE_STORAGE_FAILED', e instanceof Error ? e.message : 'Secure storage failed');
      }
      reply({ ok: true, login: record.login });
    } catch (e) {
      const err = e instanceof GitAccountError ? e : new GitAccountError(e instanceof Error && e.message === 'GIT_HOST_INVALID' ? 'GIT_HOST_INVALID' : 'GIT_ACCOUNT_FAILED', e instanceof Error && e.message === 'GIT_HOST_INVALID' ? 'Enter a host name such as gitlab.com' : 'Could not add the account');
      reply({ ok: false, code: err.code, error: err.message });
    }
  }

  private async remove(conn: GitBridgeConnection, p: Record<string, unknown>): Promise<void> {
    let host: string;
    try {
      host = normalizeGitHost(String(p.host ?? ''));
    } catch {
      conn.send('git.accounts.removed', { host: String(p.host ?? ''), ok: false, code: 'GIT_HOST_INVALID', error: 'Unknown account' });
      return;
    }
    try {
      await this.persist(conn, 'remove', host);
    } catch (e) {
      conn.send('git.accounts.removed', { host, ok: false, code: 'GIT_SECURE_STORAGE_FAILED', error: e instanceof Error ? e.message : 'Secure storage failed' });
      return;
    }
    this.vault.delete(host);
    this.unpersisted.delete(host);
    this.needsReconnect.delete(host);
    this.metadata.remove(host);
    this.secretsChanged();
    conn.send('git.accounts.removed', { host, ok: true });
    this.options.broadcast('git.accounts.updated', this.snapshot());
    this.options.log?.({ level: 'info', msg: 'git.account.removed', host });
  }

  // ---------------------------------------------------------------------------------
  // Refresh
  // ---------------------------------------------------------------------------------

  private needsRefresh(secret: GitCredentialSecret): boolean {
    return secret.kind === 'github_app'
      && secret.expiresAt !== undefined
      && Boolean(secret.refreshToken)
      && secret.expiresAt - this.refreshSkewMs <= this.now();
  }

  private isDead(secret: GitCredentialSecret): boolean {
    const now = this.now();
    if (secret.expiresAt === undefined || secret.expiresAt > now) return false;
    return !secret.refreshToken || (secret.refreshExpiresAt !== undefined && secret.refreshExpiresAt <= now);
  }

  /** Refresh a GitHub App user token (deduplicated per host). Null when it cannot. */
  refresh(host: string): Promise<GitCredentialSecret | null> {
    const inflight = this.refreshing.get(host);
    if (inflight) return inflight;
    const run = this.doRefresh(host).finally(() => this.refreshing.delete(host));
    this.refreshing.set(host, run);
    return run;
  }

  private async doRefresh(host: string): Promise<GitCredentialSecret | null> {
    const secret = this.vault.get(host);
    if (!secret?.refreshToken) return null;
    if (secret.refreshExpiresAt !== undefined && secret.refreshExpiresAt <= this.now()) {
      this.markNeedsReconnect(host, 'refresh_expired');
      return null;
    }
    const clientId = this.metadata.get(host)?.clientId ?? readGithubClientId(this.options.config);
    if (!clientId) {
      this.markNeedsReconnect(host, 'client_id_missing');
      return null;
    }
    let tokens: GitHubTokenSet;
    try {
      tokens = await this.github.refresh(clientId, secret.refreshToken);
    } catch (e) {
      const code = e instanceof GitHubAuthError ? e.code : 'GITHUB_REFRESH_FAILED';
      if (code === 'GITHUB_REFRESH_REJECTED') this.markNeedsReconnect(host, code);
      else this.options.log?.({ level: 'warn', msg: 'git.token.refresh_failed', host, code });
      return null;
    }
    const next: GitCredentialSecret = {
      ...secret,
      token: tokens.accessToken,
      refreshToken: tokens.refreshToken ?? secret.refreshToken,
      ...(tokens.expiresAt !== undefined ? { expiresAt: tokens.expiresAt } : {}),
      ...(tokens.refreshExpiresAt !== undefined ? { refreshExpiresAt: tokens.refreshExpiresAt } : {}),
      updatedAt: Math.max(this.now(), secret.updatedAt + 1),
    };
    if (tokens.expiresAt === undefined) delete next.expiresAt;
    // The old refresh token is dead now: keep the new pair in memory even if the
    // Keystore write has to wait for a persister.
    this.vault.set(next);
    this.needsReconnect.delete(host);
    this.secretsChanged();
    this.unpersisted.add(host);
    this.options.log?.({ level: 'info', msg: 'git.token.refreshed', host });
    void this.flushUnpersisted();
    return next;
  }

  private markNeedsReconnect(host: string, reason: string): void {
    this.needsReconnect.add(host);
    this.options.log?.({ level: 'warn', msg: 'git.account.needs_reconnect', host, reason });
    this.options.broadcast('git.accounts.updated', this.snapshot());
  }

  private async flushUnpersisted(): Promise<void> {
    for (const host of [...this.unpersisted]) {
      const conn = [...this.persisters].reverse().find((c) => c.isOpen());
      if (!conn) return;
      const secret = this.vault.get(host);
      if (!secret) {
        this.unpersisted.delete(host);
        continue;
      }
      try {
        await this.persist(conn, 'save', host, secret);
        if (this.vault.get(host)?.updatedAt === secret.updatedAt) this.unpersisted.delete(host);
      } catch (e) {
        this.options.log?.({ level: 'warn', msg: 'git.token.persist_pending', host, error: e instanceof Error ? e.message : 'failed' });
        return;
      }
    }
  }

  // ---------------------------------------------------------------------------------
  // Persistence handshake
  // ---------------------------------------------------------------------------------

  private async persistAndInstall(conn: GitBridgeConnection, secret: GitCredentialSecret, record: GitAccountRecord): Promise<void> {
    await this.persist(conn, 'save', secret.host, secret);
    this.vault.set(secret);
    this.unpersisted.delete(secret.host);
    this.needsReconnect.delete(secret.host);
    this.metadata.upsert(record);
    this.secretsChanged();
    this.options.broadcast('git.accounts.updated', this.snapshot());
    this.options.log?.({ level: 'info', msg: 'git.account.saved', host: secret.host, kind: secret.kind });
  }

  private persist(conn: GitBridgeConnection, op: 'save' | 'remove', host: string, secret?: GitCredentialSecret): Promise<void> {
    if (!conn.isOpen()) return Promise.reject(new Error('The app disconnected before the credential was saved'));
    const requestId = randomUUID();
    const name = gitSecretName(host);
    const value = op === 'save' && secret ? serializeGitSecret(secret) : undefined;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingPersists.delete(requestId);
        reject(new Error('Secure storage did not confirm the save'));
      }, this.persistTimeoutMs);
      timer.unref?.();
      this.pendingPersists.set(requestId, { resolve, reject, timer });
      conn.onClose(() => {
        const pending = this.pendingPersists.get(requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pendingPersists.delete(requestId);
        pending.reject(new Error('The app disconnected before the credential was saved'));
      });
      conn.sendSensitive('git.credentials.persist', { requestId, op, name, ...(value !== undefined ? { value } : {}) });
    });
  }

  private onPersisted(p: Record<string, unknown>): void {
    const requestId = typeof p.requestId === 'string' ? p.requestId : '';
    const pending = this.pendingPersists.get(requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingPersists.delete(requestId);
    if (p.ok === true) pending.resolve();
    else pending.reject(new Error(cleanText(p.error, 200) ?? 'Secure storage failed'));
  }

  private githubRecord(user: GitHubUser, kind: GitAccountKind, clientId: string | undefined, now: number): GitAccountRecord {
    return {
      host: GITHUB_HOST,
      provider: 'github',
      kind,
      login: user.login,
      ...(user.name ? { displayName: user.name } : {}),
      userId: user.id,
      email: githubNoreplyEmail(user.id, user.login),
      verified: true,
      ...(clientId ? { clientId } : {}),
      createdAt: this.metadata.get(GITHUB_HOST)?.createdAt ?? now,
      updatedAt: now,
    };
  }

  private secretsChanged(): void {
    this.options.onSecretsChanged?.(this.vault.literals());
  }

  /** Stop polling and fail pending persists (runtime shutdown). */
  dispose(): void {
    if (this.deviceFlow) this.finishFlow(this.deviceFlow, 'cancelled', undefined, false);
    for (const [id, pending] of this.pendingPersists) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Runtime stopping'));
      this.pendingPersists.delete(id);
    }
  }
}
