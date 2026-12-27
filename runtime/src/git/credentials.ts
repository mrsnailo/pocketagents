/**
 * Git credential custody in the runtime (docs/git-integration-design.md §3.3).
 *
 * Tokens live only in the Android Keystore. Each session Android hands them to runtime
 * memory with `secrets.set` under `git:<host>`; this module keeps them in a Map and
 * nowhere else (never SQLite, config, logs, `.git/config` or a process environment).
 *
 * Non-secret account metadata (host, login, display name, noreply email, kind) is kept
 * in runtime config under `git.accounts` so the account list and commit identity work
 * even before (or without) the token being restored.
 */

export type GitAccountKind = 'github_app' | 'pat';
export type GitAccountProvider = 'github' | 'generic';

export const GITHUB_HOST = 'github.com';
export const GIT_SECRET_PREFIX = 'git:';
export const GIT_ACCOUNTS_CONFIG_KEY = 'git.accounts';
export const GITHUB_CLIENT_ID_CONFIG_KEY = 'git.github.client_id';
/** Keystore envelope limit on Android (ProviderCredentialEnvelope uses 4 KiB per key). */
export const MAX_GIT_SECRET_BYTES = 8192;

/** The secret blob stored in the Keystore and handed back via `secrets.set`. */
export interface GitCredentialSecret {
  v: 1;
  host: string;
  kind: GitAccountKind;
  /** HTTP basic username sent to git (GitHub tokens: `x-access-token`). */
  username: string;
  token: string;
  refreshToken?: string;
  /** Access token expiry (epoch ms). Absent for non-expiring tokens. */
  expiresAt?: number;
  refreshExpiresAt?: number;
  /** Issue time (epoch ms). A restore never replaces a newer in-memory credential. */
  updatedAt: number;
}

/** Non-secret account record (runtime config `git.accounts`). */
export interface GitAccountRecord {
  host: string;
  provider: GitAccountProvider;
  kind: GitAccountKind;
  /** GitHub login, or the HTTP username for generic hosts. */
  login: string;
  displayName?: string;
  /** Numeric GitHub user id (noreply email). */
  userId?: number;
  /** Commit email: GitHub noreply address, or what the owner entered for a generic host. */
  email?: string;
  /** False when a generic host was saved without a test URL. */
  verified: boolean;
  /** GitHub App client id the tokens were issued to (needed to refresh them). */
  clientId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface GitCredential {
  username: string;
  password: string;
}

const HOST_PATTERN = /^(?=.{1,253}(:\d{1,5})?$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::(\d{1,5}))?$/;
const SAFE_VALUE = /^[^\r\n\0]+$/;

/**
 * Canonical credential host: lower case, `host[:port]` with the default 443 removed.
 * Matches the `host=` field git sends a credential helper. Throws GIT_HOST_INVALID.
 */
export function normalizeGitHost(input: string): string {
  if (typeof input !== 'string') throw new Error('GIT_HOST_INVALID');
  let host = input.trim().toLowerCase();
  if (host.startsWith('https://')) host = host.slice('https://'.length);
  host = host.replace(/\/+$/, '');
  if (host.endsWith(':443')) host = host.slice(0, -4);
  const match = HOST_PATTERN.exec(host);
  if (!match) throw new Error('GIT_HOST_INVALID');
  const port = match[2];
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) throw new Error('GIT_HOST_INVALID');
  return host;
}

export function gitSecretName(host: string): string {
  return `${GIT_SECRET_PREFIX}${normalizeGitHost(host)}`;
}

/** Host for a `git:<host>` secret name, or null when the name is not a git secret. */
export function hostFromSecretName(name: unknown): string | null {
  if (typeof name !== 'string' || !name.startsWith(GIT_SECRET_PREFIX)) return null;
  try {
    return normalizeGitHost(name.slice(GIT_SECRET_PREFIX.length));
  } catch {
    return null;
  }
}

export class GitUrlError extends Error {
  constructor(readonly code: 'GIT_URL_INVALID' | 'GIT_URL_NOT_HTTPS' | 'GIT_URL_USERINFO_REJECTED') {
    super(code);
    this.name = 'GitUrlError';
  }
}

/** True when `value` looks like a URL with a scheme (as opposed to a remote name). */
export function looksLikeUrl(value: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(value) || /^[^/\s]+@[^/\s]+:/.test(value);
}

/**
 * Parse a remote URL that may carry credentials from the runtime. Only HTTPS remotes
 * without userinfo are accepted (§3.3: remote URLs are stored without credentials).
 */
export function parseHttpsRemote(url: string): { url: string; host: string } {
  if (typeof url !== 'string' || !url || /[\s\0]/.test(url)) throw new GitUrlError('GIT_URL_INVALID');
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new GitUrlError(/^[^/\s]+@[^/\s]+:/.test(url) ? 'GIT_URL_NOT_HTTPS' : 'GIT_URL_INVALID');
  }
  if (parsed.username || parsed.password) throw new GitUrlError('GIT_URL_USERINFO_REJECTED');
  if (parsed.protocol !== 'https:') throw new GitUrlError('GIT_URL_NOT_HTTPS');
  let host: string;
  try {
    host = normalizeGitHost(parsed.host);
  } catch {
    throw new GitUrlError('GIT_URL_INVALID');
  }
  return { url: parsed.toString(), host };
}

/** Reject URL-shaped strings carrying userinfo (`scheme://user[:pass]@host`). */
export function hasUrlUserinfo(value: string): boolean {
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(value);
  return Boolean(m && m[1].includes('@'));
}

/** Validate and parse a `git:<host>` secret value. Throws GIT_SECRET_INVALID. */
export function parseGitSecret(host: string, value: string): GitCredentialSecret {
  if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > MAX_GIT_SECRET_BYTES) throw new Error('GIT_SECRET_INVALID');
  let raw: unknown;
  try {
    raw = JSON.parse(value);
  } catch {
    throw new Error('GIT_SECRET_INVALID');
  }
  const s = raw as Partial<GitCredentialSecret> | null;
  if (!s || typeof s !== 'object' || s.v !== 1) throw new Error('GIT_SECRET_INVALID');
  if (s.kind !== 'github_app' && s.kind !== 'pat') throw new Error('GIT_SECRET_INVALID');
  if (typeof s.username !== 'string' || !SAFE_VALUE.test(s.username) || s.username.length > 256) throw new Error('GIT_SECRET_INVALID');
  if (typeof s.token !== 'string' || !SAFE_VALUE.test(s.token) || s.token.length > 4096) throw new Error('GIT_SECRET_INVALID');
  if (s.refreshToken !== undefined && (typeof s.refreshToken !== 'string' || !SAFE_VALUE.test(s.refreshToken))) throw new Error('GIT_SECRET_INVALID');
  for (const n of [s.expiresAt, s.refreshExpiresAt]) {
    if (n !== undefined && !Number.isFinite(n)) throw new Error('GIT_SECRET_INVALID');
  }
  if (!Number.isFinite(s.updatedAt)) throw new Error('GIT_SECRET_INVALID');
  let secretHost: string;
  try {
    secretHost = normalizeGitHost(String(s.host));
  } catch {
    throw new Error('GIT_SECRET_INVALID');
  }
  if (secretHost !== host) throw new Error('GIT_SECRET_HOST_MISMATCH');
  return {
    v: 1,
    host,
    kind: s.kind,
    username: s.username,
    token: s.token,
    ...(s.refreshToken ? { refreshToken: s.refreshToken } : {}),
    ...(s.expiresAt !== undefined ? { expiresAt: s.expiresAt } : {}),
    ...(s.refreshExpiresAt !== undefined ? { refreshExpiresAt: s.refreshExpiresAt } : {}),
    updatedAt: s.updatedAt as number,
  };
}

export function serializeGitSecret(secret: GitCredentialSecret): string {
  const value = JSON.stringify(secret);
  if (Buffer.byteLength(value, 'utf8') > MAX_GIT_SECRET_BYTES) throw new Error('GIT_SECRET_TOO_LARGE');
  return value;
}

/**
 * Runtime-memory credential vault keyed by host. The only place git tokens exist in the
 * runtime process.
 */
export class GitCredentialVault {
  private readonly secrets = new Map<string, GitCredentialSecret>();

  /**
   * Install a secret. An older credential never replaces a newer one: a client restoring
   * Keystore contents must not undo a refresh whose persistence is still pending.
   * Returns false when the value was ignored as stale.
   */
  set(secret: GitCredentialSecret): boolean {
    const current = this.secrets.get(secret.host);
    if (current && current.updatedAt > secret.updatedAt) return false;
    this.secrets.set(secret.host, secret);
    return true;
  }

  get(host: string): GitCredentialSecret | undefined {
    return this.secrets.get(host);
  }

  has(host: string): boolean {
    return this.secrets.has(host);
  }

  delete(host: string): void {
    this.secrets.delete(host);
  }

  hosts(): string[] {
    return [...this.secrets.keys()];
  }

  /** Every token literal currently held (for output scrubbing). */
  literals(): string[] {
    const out: string[] = [];
    for (const s of this.secrets.values()) {
      out.push(s.token);
      if (s.refreshToken) out.push(s.refreshToken);
    }
    return out;
  }
}

/** Minimal config surface (DbConfigManager satisfies it). */
export interface GitConfigStore {
  getConfig(key: string): string | null;
  setConfig(key: string, valueJson: string, changedBy: string, expectedRevision?: number): number;
}

interface AccountsDocument {
  v: 1;
  accounts: GitAccountRecord[];
}

function validRecord(r: unknown): r is GitAccountRecord {
  const a = r as Partial<GitAccountRecord> | null;
  if (!a || typeof a !== 'object') return false;
  try {
    if (normalizeGitHost(String(a.host)) !== a.host) return false;
  } catch {
    return false;
  }
  return (a.provider === 'github' || a.provider === 'generic')
    && (a.kind === 'github_app' || a.kind === 'pat')
    && typeof a.login === 'string' && SAFE_VALUE.test(a.login);
}

/**
 * Account metadata in runtime config. Holds no secrets: the setter refuses any record
 * carrying token-like fields, so a coding mistake cannot persist a token here.
 */
export class GitAccountMetadataStore {
  constructor(private readonly config: GitConfigStore) {}

  list(): GitAccountRecord[] {
    const raw = this.config.getConfig(GIT_ACCOUNTS_CONFIG_KEY);
    if (!raw) return [];
    try {
      const doc = JSON.parse(raw) as Partial<AccountsDocument>;
      return Array.isArray(doc.accounts) ? doc.accounts.filter(validRecord) : [];
    } catch {
      return [];
    }
  }

  get(host: string): GitAccountRecord | undefined {
    return this.list().find((a) => a.host === host);
  }

  upsert(record: GitAccountRecord): void {
    assertNoSecretFields(record);
    const accounts = this.list().filter((a) => a.host !== record.host);
    accounts.push(record);
    accounts.sort((a, b) => a.host.localeCompare(b.host));
    this.write(accounts);
  }

  remove(host: string): boolean {
    const accounts = this.list();
    const next = accounts.filter((a) => a.host !== host);
    if (next.length === accounts.length) return false;
    this.write(next);
    return true;
  }

  private write(accounts: GitAccountRecord[]): void {
    const doc: AccountsDocument = { v: 1, accounts };
    this.config.setConfig(GIT_ACCOUNTS_CONFIG_KEY, JSON.stringify(doc), 'git:accounts');
  }
}

const SECRET_FIELD = /token|secret|password/i;

function assertNoSecretFields(record: object): void {
  for (const key of Object.keys(record)) {
    if (SECRET_FIELD.test(key)) throw new Error('GIT_METADATA_SECRET_FIELD');
  }
}

/** GitHub's noreply commit address for a user. */
export function githubNoreplyEmail(userId: number, login: string): string {
  return `${userId}+${login}@users.noreply.github.com`;
}

/** Client id from config `git.github.client_id` (JSON string or `{client_id}`/`{clientId}`). */
export function readGithubClientId(config: GitConfigStore): string | null {
  const raw = config.getConfig(GITHUB_CLIENT_ID_CONFIG_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    const value = typeof parsed === 'string'
      ? parsed
      : (parsed as { client_id?: unknown; clientId?: unknown } | null)?.client_id ?? (parsed as { clientId?: unknown } | null)?.clientId;
    return typeof value === 'string' && isValidGithubClientId(value) ? value : null;
  } catch {
    return null;
  }
}

export function isValidGithubClientId(value: string): boolean {
  return /^[A-Za-z0-9._-]{4,80}$/.test(value);
}
