import { randomUUID, randomBytes, createCipheriv, createDecipheriv, createHash } from 'crypto';
import type { Db } from '../db/index.js';
import { isProviderSecretName, setRuntimeProviderSecret } from '../router/keys.js';
import { connectRemoteMcp, McpRemoteError, type RemoteMcpClient } from './remote.js';
import { withRisk, type RiskTaggedTool } from './risk.js';

/**
 * Secret custody (R3). On the phone every secret lives in the Android Keystore store and
 * reaches this process in memory only (see secrets/custody.ts). Nothing is written to
 * SQLite unless a host=node operator sets RUNTIME_KEY, which keeps the encrypted
 * `secrets` table as that host's store. Rows written by older builds (keyed by the
 * bridge token) are read once so they can move to the Keystore store, then deleted.
 */
function storageKey(seed: string): Buffer {
  return createHash('sha256').update(seed).digest();
}

/** Operator-supplied key for host=node; undefined on the phone. */
function localStorageKey(): Buffer | undefined {
  const seed = process.env.RUNTIME_KEY;
  return typeof seed === 'string' && seed.length > 0 ? storageKey(seed) : undefined;
}

/** Keys older builds may have used, newest first. Only for reading rows on the way out. */
function legacyStorageKeys(): Buffer[] {
  const seeds = [process.env.RUNTIME_KEY, process.env.BRIDGE_TOKEN, 'pocketagents-local-runtime-storage'];
  return seeds.filter((s): s is string => typeof s === 'string' && s.length > 0).map(storageKey);
}

function encryptSecretAtRest(plaintext: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ct: enc.toString('base64'),
  });
}

export function decryptSecretAtRest(blob: string): string | null {
  let parsed: { iv?: string; tag?: string; ct?: string };
  try {
    parsed = JSON.parse(blob);
  } catch {
    return null;
  }
  if (!parsed || !parsed.iv || !parsed.tag || !parsed.ct) return null;
  for (const key of legacyStorageKeys()) {
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(parsed.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(parsed.tag, 'base64'));
      const dec = Buffer.concat([decipher.update(Buffer.from(parsed.ct, 'base64')), decipher.final()]);
      return dec.toString('utf8');
    } catch {
      /* try the next key */
    }
  }
  return null;
}

/** Receives every change to a non-provider secret so it can be written to the Keystore store. */
export interface SecretCustodyHook {
  changed(name: string): void;
}

/** Current OAuth access token for a server, refreshed when due; undefined when signed out. */
export type OAuthTokenProvider = (serverId: string, opts: { forceRefresh?: boolean }) => Promise<string | undefined>;

export type McpKind = 'remote' | 'bundled';
export type McpTransport = 'streamable_http' | 'sse' | 'bundled_js';
export type McpAuth = 'none' | 'token' | 'oauth';

export interface McpServerConfig {
  id?: string;
  name: string;
  kind: McpKind;
  transport?: McpTransport;
  url?: string;
  command?: string;
  args?: string[];
  envJson?: string;
  enabled?: boolean;
  /** Token auth (Bearer), OAuth, or none. */
  auth?: McpAuth;
  /** Tools allowed for everyone on this server. Empty = all discovered tools. */
  allowedTools?: string[];
}

/**
 * Validate a server config arriving over the bridge before it is stored.
 * Remote servers are HTTPS only (settings-skills-mcp-spec §4.2). Returns an
 * error code, or null when the config is acceptable.
 */
export function validateServerConfig(config: { name?: unknown; kind?: unknown; transport?: unknown; url?: unknown; auth?: unknown }): string | null {
  if (typeof config.name !== 'string' || config.name.trim().length === 0 || config.name.length > 80) return 'MCP_NAME_INVALID';
  if (config.transport !== undefined && !['streamable_http', 'sse', 'bundled_js'].includes(config.transport as string)) return 'MCP_TRANSPORT_INVALID';
  if (config.auth !== undefined && !['none', 'token', 'oauth'].includes(config.auth as string)) return 'MCP_AUTH_INVALID';
  const kind = config.kind ?? (config.transport === 'bundled_js' ? 'bundled' : 'remote');
  if (kind === 'remote') {
    if (typeof config.url !== 'string') return 'MCP_HTTPS_ONLY';
    let parsed: URL;
    try {
      parsed = new URL(config.url);
    } catch {
      return 'MCP_URL_INVALID';
    }
    if (parsed.protocol !== 'https:') return 'MCP_HTTPS_ONLY';
  } else if (kind !== 'bundled') {
    return 'MCP_KIND_INVALID';
  }
  return null;
}

export interface McpServerEntry {
  id: string;
  name: string;
  kind: McpKind;
  transport: McpTransport;
  url: string | null;
  enabled: boolean;
  configJson: string; // env placeholders (${SECRET:name}) kept, never plaintext
  auth: McpAuth;
  /** True when a token secret is stored for this server. Never returns token text. */
  hasToken: boolean;
  /** True when an OAuth sign-in is stored for this server. */
  signedIn: boolean;
  /** Tools allowed for everyone. Empty = all discovered tools. */
  allowedTools: string[];
}

export interface McpAgentServerEntry extends McpServerEntry {
  /** Per-agent tool grant. Empty array = default (read tools only). */
  agentTools: string[];
}

export interface McpToolDefinition {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

export interface McpToolResult {
  ok: boolean;
  status: 'ok' | 'error' | 'timeout' | 'unknown';
  result?: unknown;
  error?: string;
}

export interface SecretStore {
  setSecret(name: string, value: string): void;
  getSecret(name: string): string | undefined;
  hasSecret(name: string): boolean;
  deleteSecret(name: string): void;
  /** Names currently held. */
  names(): string[];
}

export class InMemorySecretStore implements SecretStore {
  private secrets = new Map<string, string>();

  setSecret(name: string, value: string): void {
    this.secrets.set(name, value);
  }

  getSecret(name: string): string | undefined {
    return this.secrets.get(name);
  }

  hasSecret(name: string): boolean {
    return this.secrets.has(name);
  }

  deleteSecret(name: string): void {
    this.secrets.delete(name);
  }

  names(): string[] {
    return [...this.secrets.keys()];
  }
}

const SECRET_PLACEHOLDER = /\$\{SECRET:([^}]+)\}/g;

/** Secret name holding the bearer/OAuth token for a server. */
export function tokenSecretName(serverId: string): string {
  return `mcp_${serverId}_token`;
}

/** Secret name holding a server's OAuth state (tokens, expiry, client registration). */
export function oauthSecretName(serverId: string): string {
  return `mcp_${serverId}_oauth`;
}

/**
 * Replaces `${SECRET:name}` placeholders in a JSON environment object with
 * decrypted values from `secretStore`. Throws `SECRET_NOT_FOUND` if a
 * referenced secret is missing. Never returns plaintext outside this call.
 */
export function resolveEnvWithSecrets(
  envJson: string,
  secretStore: SecretStore,
): Record<string, string> {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(envJson || '{}');
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('MCP_ENV_INVALID');
    }
  } catch {
    throw new Error('MCP_ENV_INVALID');
  }

  const resolved: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== 'string') {
      resolved[key] = String(value);
      continue;
    }
    resolved[key] = value.replace(SECRET_PLACEHOLDER, (_match, name) => {
      const secret = secretStore.getSecret(name);
      if (secret === undefined) {
        throw new Error(`SECRET_NOT_FOUND:${name}`);
      }
      return secret;
    });
  }
  return resolved;
}

function kindForTransport(transport: McpTransport | undefined): McpKind {
  return transport === 'bundled_js' ? 'bundled' : 'remote';
}

function transportForKind(kind: McpKind, transport: McpTransport | undefined): McpTransport {
  if (kind === 'bundled') return 'bundled_js';
  return transport ?? 'streamable_http';
}

interface ServerConfigJson {
  auth: McpAuth;
  allowedTools: string[];
}

function parseServerConfigJson(configJson: string): ServerConfigJson {
  try {
    const parsed = JSON.parse(configJson || '{}') as { auth?: unknown; allowedTools?: unknown };
    const auth: McpAuth = parsed.auth === 'token' || parsed.auth === 'oauth' ? parsed.auth : 'none';
    const allowedTools = Array.isArray(parsed.allowedTools) ? parsed.allowedTools.filter((t): t is string => typeof t === 'string') : [];
    return { auth, allowedTools };
  } catch {
    return { auth: 'none', allowedTools: [] };
  }
}

/**
 * Per-call context threaded gateway → manager → bundled handler (B7 §3.1).
 * `notify` lets an in-turn handler report approval waits and browser card
 * state back to the chat loop; non-chat callers simply omit it.
 */
export interface ToolCallContext {
  agentId?: string;
  sessionId?: string;
  signal?: AbortSignal;
  /** Decided approval the gateway validated for this call (side-effecting calls only). */
  approvalId?: string;
  notify?: (event: ToolCallEvent) => void;
}

export type ToolCallEvent =
  | { type: 'approval_wait'; state: 'waiting' | 'resumed'; approvalId: string }
  /** B8: the owner holds the browser; the call is blocked on hand-back (owner time). */
  | { type: 'owner_wait'; state: 'waiting' | 'resumed'; taskId: string }
  | {
      type: 'browser';
      taskId: string;
      domain: string;
      url?: string;
      title?: string;
      status: 'waiting' | 'active' | 'needs_you' | 'owner' | 'closed';
      mode: string;
      /** Distinct pages visited in the task. */
      pages?: number;
      /** needs_you only: takeover reason (login, captcha, …) and agent message. */
      reason?: string;
      message?: string;
    };

export type BundledToolContext = ToolCallContext & { signal: AbortSignal };

export class McpManager {
  private db: Db;
  private secretStore: SecretStore;
  private bundledHandlers = new Map<string, {
    tools: McpToolDefinition[];
    handler: (tool: string, args: Record<string, unknown>, ctx: BundledToolContext) => Promise<unknown>;
  }>();
  private remoteClients = new Map<string, {
    listTools: () => Promise<McpToolDefinition[]>;
    callTool: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  }>();

  private custody?: SecretCustodyHook;
  private oauthTokens?: OAuthTokenProvider;
  /** Secrets read from rows an older build wrote; they still need a Keystore copy. */
  private legacyRows = new Set<string>();
  private readonly localKey = localStorageKey();

  constructor(db: Db, secretStore: SecretStore) {
    this.db = db;
    this.secretStore = secretStore;
    this.loadSecretsIntoStore();
  }

  private loadSecretsIntoStore(): void {
    try {
      const rows = this.db.query<{ name: string; value_blob: string }>(
        'SELECT name, value_blob FROM secrets',
      );
      for (const row of rows) {
        if (isProviderSecretName(row.name)) continue; // Legacy rows are intentionally ignored.
        const decrypted = decryptSecretAtRest(row.value_blob);
        if (decrypted !== null) {
          this.secretStore.setSecret(row.name, decrypted);
          if (!this.localKey) this.legacyRows.add(row.name);
        }
      }
    } catch {
      /* table may not exist yet in older DBs; ignore */
    }
  }

  /** Route secret changes to the Keystore store (secrets/custody.ts). */
  setSecretCustody(custody: SecretCustodyHook): void {
    this.custody = custody;
  }

  /** Names of non-provider secrets held in memory (MCP tokens, OAuth, search and mail keys). */
  secretNames(): string[] {
    return this.secretStore.names().filter((name) => !isProviderSecretName(name));
  }

  /** Secrets still stored by an older build's SQLite rows. */
  legacySecretNames(): string[] {
    return [...this.legacyRows];
  }

  /** The Keystore store holds `name` now: drop the row an older build wrote. */
  dropLegacySecretRow(name: string): void {
    if (this.localKey) return;
    this.legacyRows.delete(name);
    this.db.run('DELETE FROM secrets WHERE name = ?', name);
  }

  /** Install a value restored from the Keystore store: memory only, nothing written back. */
  installRestoredSecret(name: string, value: string): void {
    if (isProviderSecretName(name)) throw new Error('UNSUPPORTED_SECRET_NAME');
    this.secretStore.setSecret(name, value);
    this.dropLegacySecretRow(name);
    if (name.startsWith('mcp_')) this.dropClientsUsingSecret(name);
  }

  private dropClientsUsingSecret(name: string): void {
    for (const [serverId, client] of this.remoteClients) {
      if (name !== tokenSecretName(serverId) && name !== oauthSecretName(serverId)) continue;
      (client as { close?: () => void }).close?.();
      this.remoteClients.delete(serverId);
    }
  }

  /**
   * Provider credentials stay in memory; the native Keystore owns persistence. Every
   * other secret is kept in memory and handed to the custody hook for the Keystore
   * store. Only a host=node runtime with RUNTIME_KEY writes the encrypted table.
   */
  setSecret(name: string, value: string): void {
    if (isProviderSecretName(name) && (typeof value !== 'string' || !value.trim())) throw new Error('INVALID_PROVIDER_KEY');
    if (!isProviderSecretName(name) && (typeof value !== 'string' || value.length === 0)) {
      this.deleteSecret(name);
      return;
    }
    this.secretStore.setSecret(name, value);
    if (isProviderSecretName(name)) {
      setRuntimeProviderSecret(this.db, name, value);
      return;
    }
    if (this.localKey) {
      this.db.run(
        'INSERT INTO secrets (name, value_blob, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET value_blob = excluded.value_blob, updated_at = excluded.updated_at',
        name,
        encryptSecretAtRest(value, this.localKey),
        Date.now(),
      );
      return;
    }
    this.custody?.changed(name);
  }

  getSecret(name: string): string | undefined {
    return this.secretStore.getSecret(name);
  }

  hasSecret(name: string): boolean {
    return this.secretStore.hasSecret(name);
  }

  deleteSecret(name: string): void {
    this.secretStore.deleteSecret(name);
    if (isProviderSecretName(name)) {
      setRuntimeProviderSecret(this.db, name, undefined);
      return;
    }
    this.legacyRows.delete(name);
    this.db.run('DELETE FROM secrets WHERE name = ?', name);
    if (!this.localKey) this.custody?.changed(name);
  }

  upsertServer(config: McpServerConfig): { serverId: string; kind: McpKind; transport: McpTransport } {
    const kind = config.kind ?? kindForTransport(config.transport ?? 'streamable_http');
    const transport = config.transport ?? (kind === 'bundled' ? 'bundled_js' : 'streamable_http');
    const url = kind === 'bundled' ? null : (config.url ?? null);

    // Look up by explicit ID first if provided, else look up by unique name to make upsert idempotent across runtime restarts
    let existingRow: { id: string } | undefined;
    if (config.id) {
      existingRow = this.db.query<{ id: string }>('SELECT id FROM mcp_servers WHERE id = ?', config.id)[0];
    }
    if (!existingRow) {
      existingRow = this.db.query<{ id: string }>('SELECT id FROM mcp_servers WHERE name = ?', config.name)[0];
    }

    const id = existingRow ? existingRow.id : (config.id ?? randomUUID());

    let envParsed: Record<string, unknown> = {};
    if (config.envJson) {
      try {
        const p = JSON.parse(config.envJson);
        if (typeof p === 'object' && p !== null && !Array.isArray(p)) envParsed = p;
      } catch {
        envParsed = {};
      }
    }
    const configJson = JSON.stringify({
      kind,
      command: config.command ?? null,
      args: config.args ?? [],
      env: envParsed,
      auth: config.auth ?? 'none',
      allowedTools: config.allowedTools ?? [],
    });
    if (existingRow) {
      this.db.run(
        `UPDATE mcp_servers SET name = ?, transport = ?, endpoint = ?, enabled = ?, config_json = ? WHERE id = ?`,
        config.name,
        transport,
        url,
        config.enabled ? 1 : 0,
        configJson,
        id,
      );
    } else {
      this.db.run(
        `INSERT INTO mcp_servers (id, name, transport, endpoint, enabled, config_json) VALUES (?, ?, ?, ?, ?, ?)`,
        id,
        config.name,
        transport,
        url,
        config.enabled ? 1 : 0,
        configJson,
      );
    }
    return { serverId: id, kind, transport };
  }

  listServers(opts?: { enabledOnly?: boolean }): McpServerEntry[] {
    let sql = `SELECT id, name, transport, endpoint, enabled, config_json FROM mcp_servers`;
    const params: (string | number)[] = [];
    if (opts?.enabledOnly) {
      sql += ' WHERE enabled = 1';
    }
    const rows = this.db.query<{
      id: string;
      name: string;
      transport: string;
      endpoint: string | null;
      enabled: number;
      config_json: string;
    }>(sql, ...params);
    return rows.map((r) => {
      const cfg = parseServerConfigJson(r.config_json);
      return {
        id: r.id,
        name: r.name,
        kind: kindForTransport(r.transport as McpTransport),
        transport: r.transport as McpTransport,
        url: r.endpoint,
        enabled: r.enabled === 1,
        configJson: r.config_json,
        auth: cfg.auth,
        hasToken: this.secretStore.hasSecret(tokenSecretName(r.id)),
        signedIn: this.secretStore.hasSecret(oauthSecretName(r.id)),
        allowedTools: cfg.allowedTools,
      };
    });
  }

  /**
   * Agents granted a built-in server before a tool was added keep an explicit list without it.
   * Add `added` to every grant on `serverName` that already holds `ifHas` (e.g. a Browser grant
   * with browser_open also gets browser_tab). Returns how many grants changed. Idempotent.
   */
  extendBundledGrants(serverName: string, ifHas: string, added: string[]): number {
    const rows = this.db.query<{ agent_id: string; server_id: string; tools_json: string }>(
      'SELECT a.agent_id, a.server_id, a.tools_json FROM agent_mcp a JOIN mcp_servers s ON s.id = a.server_id WHERE s.name = ?',
      serverName,
    );
    let changed = 0;
    for (const r of rows) {
      let tools: string[] = [];
      try { const p = JSON.parse(r.tools_json || '[]'); if (Array.isArray(p)) tools = p.filter((t): t is string => typeof t === 'string'); } catch { continue; }
      if (!tools.includes(ifHas)) continue;
      const missing = added.filter((t) => !tools.includes(t));
      if (missing.length === 0) continue;
      this.db.run('UPDATE agent_mcp SET tools_json = ? WHERE agent_id = ? AND server_id = ?', JSON.stringify([...tools, ...missing]), r.agent_id, r.server_id);
      changed++;
    }
    return changed;
  }

  /**
   * Attach a server to an agent. `tools` is the explicit per-agent grant;
   * omitted/empty means the default grant: the server's read tools only.
   * Write tools are opt-in per agent (settings-skills-mcp-spec §1).
   */
  attachServerForAgent(agentId: string, serverId: string, tools?: string[]): void {
    const grant = Array.isArray(tools) ? JSON.stringify(tools.filter((t) => typeof t === 'string')) : '[]';
    this.db.run(
      'INSERT INTO agent_mcp (agent_id, server_id, tools_json) VALUES (?, ?, ?) ON CONFLICT(agent_id, server_id) DO UPDATE SET tools_json = excluded.tools_json',
      agentId,
      serverId,
      grant,
    );
  }

  detachServerForAgent(agentId: string, serverId: string): void {
    this.db.run('DELETE FROM agent_mcp WHERE agent_id = ? AND server_id = ?', agentId, serverId);
  }

  /** Legacy alias kept for existing callers/tests (pre-R8a name). */
  enableServerForAgent(agentId: string, serverId: string): void {
    this.attachServerForAgent(agentId, serverId);
  }

  /** Legacy alias kept for existing callers/tests (pre-R8a name). */
  disableServerForAgent(agentId: string, serverId: string): void {
    this.detachServerForAgent(agentId, serverId);
  }

  deleteServer(serverId: string): void {
    // Deleting a server also deletes its stored token secret (G8a.5).
    this.deleteSecret(tokenSecretName(serverId));
    this.deleteSecret(oauthSecretName(serverId));
    this.remoteClients.delete(serverId);
    this.db.run('DELETE FROM agent_mcp WHERE server_id = ?', serverId);
    this.db.run('DELETE FROM mcp_servers WHERE id = ?', serverId);
  }

  /** Store the auth token for a server as an encrypted-at-rest secret. */
  setServerToken(serverId: string, token: string): void {
    this.setSecret(tokenSecretName(serverId), token);
    this.dropRemoteClient(serverId);
  }

  /** Forget a cached remote client: it still carries the old Authorization header. */
  dropRemoteClient(serverId: string): void {
    (this.remoteClients.get(serverId) as { close?: () => void } | undefined)?.close?.();
    this.remoteClients.delete(serverId);
  }

  /** Source of OAuth access tokens for servers with `auth: 'oauth'` (refreshes when due). */
  setOAuthTokenProvider(provider: OAuthTokenProvider): void {
    this.oauthTokens = provider;
  }

  /** The Authorization header for a saved server, in memory only. */
  private async authHeaders(serverId: string, auth: McpAuth, forceRefresh = false): Promise<{ headers: Record<string, string>; token?: string }> {
    const token = auth === 'oauth'
      ? await this.oauthTokens?.(serverId, { forceRefresh })
      : this.secretStore.getSecret(tokenSecretName(serverId));
    return { headers: token ? { authorization: `Bearer ${token}` } : {}, token };
  }

  hasServerToken(serverId: string): boolean {
    return this.secretStore.hasSecret(tokenSecretName(serverId));
  }

  listAgentMcp(agentId: string): McpAgentServerEntry[] {
    const rows = this.db.query<{
      id: string;
      name: string;
      transport: string;
      endpoint: string | null;
      enabled: number;
      config_json: string;
      tools_json: string;
    }>(
      `SELECT s.id, s.name, s.transport, s.endpoint, s.enabled, s.config_json, a.tools_json
       FROM mcp_servers s
       JOIN agent_mcp a ON a.server_id = s.id
       WHERE a.agent_id = ?`,
      agentId,
    );
    return rows.map((r) => {
      const cfg = parseServerConfigJson(r.config_json);
      let agentTools: string[] = [];
      try {
        const parsed = JSON.parse(r.tools_json || '[]');
        if (Array.isArray(parsed)) agentTools = parsed.filter((t): t is string => typeof t === 'string');
      } catch {
        agentTools = [];
      }
      return {
        id: r.id,
        name: r.name,
        kind: kindForTransport(r.transport as McpTransport),
        transport: r.transport as McpTransport,
        url: r.endpoint,
        enabled: r.enabled === 1,
        configJson: r.config_json,
        auth: cfg.auth,
        hasToken: this.secretStore.hasSecret(tokenSecretName(r.id)),
        signedIn: this.secretStore.hasSecret(oauthSecretName(r.id)),
        allowedTools: cfg.allowedTools,
        agentTools,
      };
    });
  }

  registerBundledServer(
    name: string,
    tools: McpToolDefinition[],
    handler: (tool: string, args: Record<string, unknown>, ctx: BundledToolContext) => Promise<unknown>,
  ): void {
    this.bundledHandlers.set(name, { tools, handler });
  }

  registerClient(
    serverId: string,
    client: {
      listTools: () => Promise<McpToolDefinition[]>;
      callTool: (name: string, args: Record<string, unknown>) => Promise<unknown>;
    },
  ): void {
    this.remoteClients.set(serverId, client);
  }

  /**
   * Connect a remote server with the real client (Streamable HTTP, SSE
   * fallback). The bearer token, when stored, goes into the Authorization
   * header in memory only.
   */
  async connectServer(serverId: string, opts: { timeoutMs?: number; fetchImpl?: typeof fetch } = {}): Promise<RemoteMcpClient> {
    const rows = this.db.query<{ id: string; transport: string; endpoint: string | null; enabled: number; config_json: string }>(
      'SELECT id, transport, endpoint, enabled, config_json FROM mcp_servers WHERE id = ?',
      serverId,
    );
    if (rows.length === 0) throw new Error('MCP_SERVER_NOT_FOUND');
    const s = rows[0];
    if (kindForTransport(s.transport as McpTransport) !== 'remote') throw new Error('MCP_NOT_REMOTE');
    if (!s.endpoint) throw new Error('MCP_ENDPOINT_MISSING');
    const endpoint = s.endpoint;
    const auth = parseServerConfigJson(s.config_json).auth;
    const transport = s.transport === 'sse' ? 'sse' : 'auto';
    const open = async (forceRefresh: boolean): Promise<{ client: RemoteMcpClient; token?: string }> => {
      const { headers, token } = await this.authHeaders(serverId, auth, forceRefresh);
      const client = await connectRemoteMcp({ url: endpoint, transport, headers, timeoutMs: opts.timeoutMs, fetchImpl: opts.fetchImpl });
      return { client, token };
    };
    if (auth !== 'oauth') {
      const { client } = await open(false);
      this.remoteClients.set(serverId, client);
      return client;
    }
    // OAuth access tokens expire. Before each call the client is rebuilt when the token
    // changed (a refresh happened), and a 401 forces one refresh and one retry.
    const unauthorized = (e: unknown): boolean => e instanceof McpRemoteError && e.status === 401;
    let current: { client: RemoteMcpClient; token?: string };
    try {
      current = await open(false);
    } catch (e) {
      if (!unauthorized(e)) throw e;
      current = await open(true);
    }
    const run = async <T>(call: (client: RemoteMcpClient) => Promise<T>): Promise<T> => {
      const token = await this.oauthTokens?.(serverId, {});
      if (token !== current.token) {
        current.client.close();
        current = await open(false);
      }
      try {
        return await call(current.client);
      } catch (e) {
        if (!unauthorized(e)) throw e;
        current.client.close();
        current = await open(true);
        return call(current.client);
      }
    };
    const client: RemoteMcpClient = {
      get transport() { return current.client.transport; },
      listTools: () => run((c) => c.listTools()),
      callTool: (name, args) => run((c) => c.callTool(name, args)),
      close: () => current.client.close(),
    };
    this.remoteClients.set(serverId, client);
    return client;
  }

  /** Ensure a remote client exists for serverId; connect lazily when needed. */
  private async ensureRemoteClient(serverId: string): Promise<{ listTools: () => Promise<McpToolDefinition[]>; callTool: (name: string, args: Record<string, unknown>) => Promise<unknown> } | null> {
    const existing = this.remoteClients.get(serverId);
    if (existing) return existing;
    try {
      return await this.connectServer(serverId);
    } catch {
      return null;
    }
  }

  /**
   * Test a draft server config without persisting anything: runs initialize
   * + tools/list and returns tools with fail-closed risk tags. A draft token
   * is used for the test only — never stored, logged, or echoed back.
   */
  async testServer(
    draft: { url?: string; transport?: 'auto' | 'streamable_http' | 'sse'; token?: string; timeoutMs?: number },
    opts: { fetchImpl?: typeof fetch } = {},
  ): Promise<{ ok: boolean; transport?: 'streamable_http' | 'sse'; tools?: RiskTaggedTool[]; error?: string }> {
    if (!draft.url || !/^https:\/\//.test(draft.url)) {
      return { ok: false, error: 'MCP_HTTPS_ONLY' };
    }
    const headers: Record<string, string> = {};
    if (draft.token) headers.authorization = `Bearer ${draft.token}`;
    try {
      const client = await connectRemoteMcp({
        url: draft.url,
        transport: draft.transport ?? 'auto',
        headers,
        timeoutMs: draft.timeoutMs,
        fetchImpl: opts.fetchImpl,
      });
      try {
        const tools = await client.listTools();
        return { ok: true, transport: client.transport, tools: withRisk(tools) };
      } finally {
        client.close();
      }
    } catch (e) {
      if (e instanceof McpRemoteError) {
        if (e.status === 401) return { ok: false, error: draft.token ? 'MCP_TOKEN_REJECTED' : 'MCP_TOKEN_REQUIRED' };
        return { ok: false, error: e.code };
      }
      return { ok: false, error: e instanceof Error ? e.message : 'MCP_CONNECT_FAILED' };
    }
  }

  /**
   * Check a saved server: connect with its stored token (in memory only) and
   * list its tools with fail-closed risk tags. Nothing is persisted or cached,
   * and token text is never returned.
   */
  async probeServer(
    serverId: string,
    opts: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
  ): Promise<{ ok: boolean; transport?: McpTransport; tools?: RiskTaggedTool[]; error?: string }> {
    const s = this.listServers().find((r) => r.id === serverId);
    if (!s) return { ok: false, error: 'MCP_SERVER_NOT_FOUND' };
    if (s.kind === 'bundled') {
      const reg = this.bundledHandlers.get(s.name);
      return reg ? { ok: true, transport: 'bundled_js', tools: withRisk(reg.tools) } : { ok: false, error: 'MCP_BUNDLED_NOT_REGISTERED' };
    }
    if (!s.url || !/^https:\/\//.test(s.url)) return { ok: false, error: 'MCP_HTTPS_ONLY' };
    let token: string | undefined;
    try {
      const resolved = await this.authHeaders(serverId, s.auth);
      const headers = resolved.headers;
      token = resolved.token;
      const client = await connectRemoteMcp({
        url: s.url,
        transport: s.transport === 'sse' ? 'sse' : 'auto',
        headers,
        timeoutMs: opts.timeoutMs,
        fetchImpl: opts.fetchImpl,
      });
      try {
        const tools = await client.listTools();
        return { ok: true, transport: client.transport, tools: withRisk(tools) };
      } finally {
        client.close();
      }
    } catch (e) {
      if (e instanceof McpRemoteError) {
        if (e.status === 401 && s.auth === 'oauth') return { ok: false, error: 'MCP_SIGN_IN_REQUIRED' };
        if (e.status === 401) return { ok: false, error: token ? 'MCP_TOKEN_REJECTED' : 'MCP_TOKEN_REQUIRED' };
        return { ok: false, error: e.code };
      }
      return { ok: false, error: e instanceof Error ? e.message : 'MCP_CONNECT_FAILED' };
    }
  }

  /** True when the agent's grant allows calling `tool` on `serverId`. */
  isToolGrantedForAgent(agentId: string, serverId: string, tool: string): boolean {
    const attached = this.listAgentMcp(agentId).find((s) => s.id === serverId);
    if (!attached) return false;
    // Server-wide allowlist gates first: empty = all discovered tools.
    if (attached.allowedTools.length > 0 && !attached.allowedTools.includes(tool)) return false;
    // Default grant (empty agentTools): read tools only. When the gateway has
    // shared its registration map, an unclassified or side-effecting tool is
    // excluded until the agent opts in explicitly. Without a lookup (unit
    // tests / bundled servers before gateway wiring) the default grant is
    // unchanged from the pre-R8a behaviour.
    if (attached.agentTools.length === 0) {
      const registration = this.registrationLookup?.(serverId, tool);
      if (!registration) return true;
      return !registration.sideEffecting;
    }
    return attached.agentTools.includes(tool);
  }

  /** Optional hook so the gateway can share its registration map for default grants. */
  setRegistrationLookup(lookup: (serverId: string, tool: string) => { sideEffecting: boolean; mutatesProject: boolean } | undefined): void {
    this.registrationLookup = lookup;
  }

  private registrationLookup?: (serverId: string, tool: string) => { sideEffecting: boolean; mutatesProject: boolean } | undefined;

  /**
   * Same grant-aware list as [listToolsForAgent], but each tool keeps the
   * server it came from so the tool loop can route execution back to the
   * gateway with the correct serverId (tool-access-improvement-spec §4.2).
   */
  async listToolsForAgentWithServer(agentId: string): Promise<Array<McpToolDefinition & { serverId: string }>> {
    const servers = this.listAgentMcp(agentId).filter((s) => s.enabled);
    const tools: Array<McpToolDefinition & { serverId: string }> = [];
    const remotePromises: Array<Promise<Array<McpToolDefinition & { serverId: string }>>> = [];
    for (const s of servers) {
      if (s.kind === 'bundled') {
        const reg = this.bundledHandlers.get(s.name);
        if (reg) {
          for (const t of reg.tools) {
            if (this.isToolGrantedForAgent(agentId, s.id, t.name)) tools.push({ ...t, serverId: s.id });
          }
        }
      } else {
        const client = await this.ensureRemoteClient(s.id);
        if (client) {
          remotePromises.push(
            (async () => {
              try {
                const discovered = await client.listTools();
                // apply server allowlist + per-agent grant
                return discovered
                  .filter((t) => this.isToolGrantedForAgent(agentId, s.id, t.name))
                  .map((t) => ({ ...t, serverId: s.id }));
              } catch {
                /* remote discovery failed; skip rather than fail the whole list */
                return [];
              }
            })(),
          );
        }
      }
    }
    const remoteResults = await Promise.all(remotePromises);
    for (const result of remoteResults) {
      tools.push(...result);
    }
    return tools;
  }

  async listToolsForAgent(agentId: string): Promise<McpToolDefinition[]> {
    return (await this.listToolsForAgentWithServer(agentId)).map(({ serverId: _serverId, ...t }) => t);
  }

  async callTool(
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
    opts: { signal?: AbortSignal; timeoutMs?: number } & Omit<ToolCallContext, 'signal'> = {},
  ): Promise<McpToolResult> {
    const { signal: callerSignal, timeoutMs = 30_000, ...callCtx } = opts;
    const deadline = AbortSignal.timeout(timeoutMs);
    const abortSignal = callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline;

    const rows = this.db.query<{
      id: string;
      name: string;
      transport: string;
      config_json: string;
      enabled: number;
    }>('SELECT id, name, transport, config_json, enabled FROM mcp_servers WHERE id = ?', serverId);
    if (rows.length === 0) {
      return { ok: false, status: 'error', error: 'MCP_SERVER_NOT_FOUND' };
    }
    const s = rows[0];
    if (!s.enabled) {
      return { ok: false, status: 'error', error: 'MCP_SERVER_DISABLED' };
    }
    const kind = kindForTransport(s.transport as McpTransport);

    const invoke = async (): Promise<unknown> => {
      abortSignal.throwIfAborted();
      if (kind === 'bundled') {
        const reg = this.bundledHandlers.get(s.name);
        if (!reg) throw new Error('MCP_BUNDLED_NOT_REGISTERED');
        // Remote MCP clients never see the call context; bundled handlers do (B7 §3.1).
        return reg.handler(toolName, args, { ...callCtx, signal: abortSignal });
      }
      const client = await this.ensureRemoteClient(s.id);
      if (!client) throw new Error('MCP_REMOTE_NOT_CONNECTED');
      return client.callTool(toolName, args);
    };

    let handlerSettled = false;
    let handlerOutcome: { status: 'ok' | 'error'; result?: unknown; error?: string } | null = null;
    const invokePromise = invoke().then(
      (result) => { handlerSettled = true; handlerOutcome = { status: 'ok', result }; },
      (e) => { handlerSettled = true; handlerOutcome = { status: 'error', error: e instanceof Error ? e.message : String(e) }; },
    );

    const abortPromise = new Promise<{ status: 'unknown'; error: string }>((resolve) => {
      abortSignal.addEventListener('abort', () => resolve({ status: 'unknown', error: 'OUTCOME_UNKNOWN' }), { once: true });
    });

    const settled = await Promise.race([invokePromise.then(() => handlerOutcome!), abortPromise]);

    if (settled.status === 'unknown') {
      // Timed out or cancelled while work may still be in flight: we cannot
      // know whether the handler committed observable change, so report
      // OUTCOME_UNKNOWN rather than substituting "failed."
      return { ok: false, status: 'unknown', error: settled.error };
    }
    if (settled.status === 'ok') {
      return { ok: true, status: 'ok', result: settled.result };
    }
    return { ok: false, status: 'error', error: settled.error };
  }
}
