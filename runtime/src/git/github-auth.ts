/**
 * GitHub sign-in for a GitHub App (docs/git-integration-design.md §4.1): OAuth device
 * flow, user-token refresh and the `/user` lookup used for login + commit identity.
 *
 * Device-flow tokens can be refreshed without a client secret, so no secret ships in
 * the app. Errors carry codes only: response bodies (which may contain tokens) are
 * never put in messages or logs.
 */

export const GITHUB_OAUTH_BASE = 'https://github.com';
export const GITHUB_API_BASE = 'https://api.github.com';
export const GITHUB_VERIFICATION_URI = 'https://github.com/login/device';
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const USER_AGENT = 'PocketAgents';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface DeviceCode {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  /** Seconds until the device code expires. */
  expiresIn: number;
  /** Minimum seconds between polls. */
  interval: number;
}

export interface GitHubTokenSet {
  accessToken: string;
  refreshToken?: string;
  /** Epoch ms; absent when the app issues non-expiring user tokens. */
  expiresAt?: number;
  refreshExpiresAt?: number;
}

export type DevicePollResult =
  | { status: 'authorized'; tokens: GitHubTokenSet }
  | { status: 'pending' }
  | { status: 'slow_down'; interval: number }
  | { status: 'expired' }
  | { status: 'denied' }
  | { status: 'error'; code: string };

export interface GitHubUser {
  id: number;
  login: string;
  name?: string;
}

export class GitHubAuthError extends Error {
  constructor(
    readonly code: string,
    message?: string,
    readonly status?: number,
  ) {
    super(message ?? code);
    this.name = 'GitHubAuthError';
  }
}

export interface GitHubAuthClientOptions {
  fetchImpl?: FetchLike;
  oauthBase?: string;
  apiBase?: string;
  timeoutMs?: number;
  now?: () => number;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 && !/[\r\n\0]/.test(v) ? v : undefined;
}

function num(v: unknown): number | undefined {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : undefined;
}

export class GitHubAuthClient {
  private readonly fetchImpl: FetchLike;
  private readonly oauthBase: string;
  private readonly apiBase: string;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(opts: GitHubAuthClientOptions = {}) {
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
    this.oauthBase = opts.oauthBase ?? GITHUB_OAUTH_BASE;
    this.apiBase = opts.apiBase ?? GITHUB_API_BASE;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    this.now = opts.now ?? Date.now;
  }

  /** POST /login/device/code. */
  async requestDeviceCode(clientId: string, signal?: AbortSignal): Promise<DeviceCode> {
    let body: Record<string, unknown>;
    try {
      body = await this.postForm('/login/device/code', { client_id: clientId }, signal);
    } catch (e) {
      // GitHub answers an unknown client id with 404 {"error":"Not Found"}.
      if (e instanceof GitHubAuthError && e.status === 404) throw new GitHubAuthError('GITHUB_CLIENT_ID_INVALID', describeOAuthError('client_id_invalid'), 404);
      throw e;
    }
    const error = str(body.error);
    if (error) throw new GitHubAuthError(oauthErrorCode(error), describeOAuthError(error));
    const deviceCode = str(body.device_code);
    const userCode = str(body.user_code);
    const verificationUri = str(body.verification_uri) ?? GITHUB_VERIFICATION_URI;
    const expiresIn = num(body.expires_in) ?? 900;
    const interval = Math.max(num(body.interval) ?? 5, 1);
    if (!deviceCode || !userCode) throw new GitHubAuthError('GITHUB_BAD_RESPONSE', 'GitHub returned an unexpected response');
    // The verification page is always on github.com; never open an arbitrary URI.
    const safeUri = /^https:\/\/github\.com\//.test(verificationUri) ? verificationUri : GITHUB_VERIFICATION_URI;
    return { deviceCode, userCode, verificationUri: safeUri, expiresIn, interval };
  }

  /** One poll of POST /login/oauth/access_token for a device code. */
  async pollDeviceToken(clientId: string, deviceCode: string, signal?: AbortSignal): Promise<DevicePollResult> {
    let body: Record<string, unknown>;
    try {
      body = await this.postForm('/login/oauth/access_token', {
        client_id: clientId,
        device_code: deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      }, signal);
    } catch (e) {
      if (signal?.aborted) throw e;
      return { status: 'error', code: e instanceof GitHubAuthError ? e.code : 'GITHUB_NETWORK_ERROR' };
    }
    const error = str(body.error);
    switch (error) {
      case undefined:
        break;
      case 'authorization_pending':
        return { status: 'pending' };
      case 'slow_down':
        return { status: 'slow_down', interval: Math.max(num(body.interval) ?? 0, 1) };
      case 'expired_token':
        return { status: 'expired' };
      case 'access_denied':
        return { status: 'denied' };
      default:
        return { status: 'error', code: oauthErrorCode(error) };
    }
    const tokens = this.tokenSet(body);
    return tokens ? { status: 'authorized', tokens } : { status: 'error', code: 'GITHUB_BAD_RESPONSE' };
  }

  /** Exchange a refresh token (rotates both tokens). */
  async refresh(clientId: string, refreshToken: string, signal?: AbortSignal): Promise<GitHubTokenSet> {
    const body = await this.postForm('/login/oauth/access_token', {
      client_id: clientId,
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    }, signal);
    const error = str(body.error);
    if (error) {
      throw new GitHubAuthError(error === 'bad_refresh_token' ? 'GITHUB_REFRESH_REJECTED' : oauthErrorCode(error), describeOAuthError(error));
    }
    const tokens = this.tokenSet(body);
    if (!tokens) throw new GitHubAuthError('GITHUB_BAD_RESPONSE', 'GitHub returned an unexpected response');
    return tokens;
  }

  /** GET /user with a user token or PAT. 401 → GITHUB_TOKEN_REJECTED. */
  async fetchUser(token: string, signal?: AbortSignal): Promise<GitHubUser> {
    const res = await this.request(`${this.apiBase}/user`, {
      method: 'GET',
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28',
        'user-agent': USER_AGENT,
      },
    }, signal);
    if (res.status === 401) throw new GitHubAuthError('GITHUB_TOKEN_REJECTED', 'GitHub rejected this token', 401);
    if (res.status === 403) throw new GitHubAuthError('GITHUB_FORBIDDEN', 'GitHub refused the request (rate limit or missing permission)', 403);
    if (!res.ok) throw new GitHubAuthError('GITHUB_HTTP_ERROR', `GitHub returned HTTP ${res.status}`, res.status);
    let body: Record<string, unknown>;
    try {
      body = (await res.json()) as Record<string, unknown>;
    } catch {
      throw new GitHubAuthError('GITHUB_BAD_RESPONSE', 'GitHub returned an unexpected response');
    }
    const id = num(body.id);
    const login = str(body.login);
    if (id === undefined || !login || !/^[A-Za-z0-9-]{1,39}$/.test(login)) throw new GitHubAuthError('GITHUB_BAD_RESPONSE', 'GitHub returned an unexpected response');
    const name = str(body.name);
    return { id, login, ...(name && name.length <= 200 && !/[<>]/.test(name) ? { name } : {}) };
  }

  private tokenSet(body: Record<string, unknown>): GitHubTokenSet | null {
    const accessToken = str(body.access_token);
    if (!accessToken) return null;
    const now = this.now();
    const expiresIn = num(body.expires_in);
    const refreshExpiresIn = num(body.refresh_token_expires_in);
    const refreshToken = str(body.refresh_token);
    return {
      accessToken,
      ...(refreshToken ? { refreshToken } : {}),
      ...(expiresIn ? { expiresAt: now + expiresIn * 1000 } : {}),
      ...(refreshToken && refreshExpiresIn ? { refreshExpiresAt: now + refreshExpiresIn * 1000 } : {}),
    };
  }

  private async postForm(path: string, form: Record<string, string>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const res = await this.request(`${this.oauthBase}${path}`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': USER_AGENT,
      },
      body: new URLSearchParams(form).toString(),
    }, signal);
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new GitHubAuthError('GITHUB_BAD_RESPONSE', `GitHub returned HTTP ${res.status}`, res.status);
    }
    if (!body || typeof body !== 'object') throw new GitHubAuthError('GITHUB_BAD_RESPONSE', 'GitHub returned an unexpected response');
    // OAuth errors arrive as 200 with an `error` field (4xx bodies may use the same shape);
    // a 404 means the client id is unknown.
    if (res.status === 404 || (!res.ok && !str((body as Record<string, unknown>).error))) {
      throw new GitHubAuthError('GITHUB_HTTP_ERROR', `GitHub returned HTTP ${res.status}`, res.status);
    }
    return body as Record<string, unknown>;
  }

  private async request(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      return await this.fetchImpl(url, { ...init, redirect: 'error', signal: combined });
    } catch (e) {
      if (signal?.aborted) throw new GitHubAuthError('GITHUB_CANCELLED', 'Cancelled');
      if (timeout.aborted) throw new GitHubAuthError('GITHUB_TIMEOUT', 'GitHub did not respond in time');
      throw new GitHubAuthError('GITHUB_NETWORK_ERROR', 'Could not reach GitHub');
    }
  }
}

/** `GITHUB_<ERROR>` with anything but [A-Z0-9_] folded to `_`. */
export function oauthErrorCode(error: string): string {
  return `GITHUB_${error.toUpperCase().replace(/[^A-Z0-9]+/g, '_').slice(0, 60)}`;
}

export function describeOAuthError(error: string): string {
  switch (error) {
    case 'client_id_invalid':
      return 'GitHub does not recognise this client id. Check it in the GitHub App settings.';
    case 'device_flow_disabled':
      return 'Device flow is not enabled for this GitHub App';
    case 'incorrect_client_credentials':
      return 'The GitHub App client id is not valid';
    case 'unauthorized_client':
      return 'This GitHub App cannot use the device flow';
    case 'bad_refresh_token':
      return 'GitHub sign-in expired; connect GitHub again';
    case 'access_denied':
      return 'Access was denied on GitHub';
    case 'expired_token':
      return 'The code expired before it was entered';
    default:
      return `GitHub sign-in failed (${error})`;
  }
}
