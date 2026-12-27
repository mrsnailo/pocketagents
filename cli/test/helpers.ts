import { X509Certificate, createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import type { AddressInfo } from 'node:net';
import { run } from '../src/main.ts';
import { ConfigStore } from '../src/config.ts';
import type { AdbRunner } from '../src/adb.ts';
import type { Discover } from '../src/discovery.ts';
import { Spake2, confirmationMatches, pairingAad, pairingScalar } from '../src/pake.ts';
import type { Prompter } from '../src/prompt.ts';

const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8');

/** SHA-256 hex of a test certificate, as the CLI pins it. */
export function certFingerprint(which: 'gateway' | 'other' = 'gateway'): string {
  return createHash('sha256').update(new X509Certificate(fixture(`${which}-cert.pem`)).raw).digest('hex');
}

export interface Frame { v: 1; id: string; type: string; ts: number; payload: Record<string, any> }
type Reply = Array<{ type: string; payload: Record<string, any> }> | { type: string; payload: Record<string, any> } | null | void;
export type Handler = (payload: Record<string, any>, frame: Frame, socket: WebSocket) => Reply | Promise<Reply>;

export const TOKEN = 'device-token-fixture';

/** Default phone state the mock answers from; tests mutate it or override handlers. */
export function defaultState() {
  return {
    agents: [
      { id: 'ag-1', name: 'Research Scout', description: '', instructions: 'Be careful.', configJson: JSON.stringify({ modelGroup: '@fast', avatarSeed: 'x' }), approvalMode: 'ask_first', enabled: true },
      { id: 'ag-2', name: 'Writer', description: '', instructions: '', configJson: '{}', approvalMode: 'plan_only', enabled: true },
    ],
    projects: [{ id: 'default', name: 'Default', type: 'notes_only' }],
    skills: [{ id: 'sk-1', name: 'summarize', enabled: true, source: 'builtin', version: 1 }],
    servers: [
      { id: 'srv-web', name: 'web-search', enabled: true, allowedTools: ['web_search'] },
      { id: 'srv-browser', name: 'browser', enabled: true, allowedTools: [] },
      { id: 'srv-git', name: 'git', enabled: true, allowedTools: [] },
    ],
    attached: new Map<string, Set<string>>(),
    modelGroups: { version: 1, groups: { '@fast': { order: ['opencode', 'kilo', 'gemini', 'nvidia', 'groq', 'openrouter'] }, '@reasoning': { order: ['opencode', 'kilo', 'gemini', 'nvidia', 'groq', 'openrouter'] } } },
    revision: 3,
    budgets: [] as Array<Record<string, unknown>>,
    schedules: [] as Array<Record<string, unknown>>,
    notes: [] as Array<{ id: string; title: string; body: string; tags: string[] }>,
    httpHosts: [] as string[],
    approvals: [] as Array<Record<string, unknown>>,
    secrets: new Map<string, string>(),
  };
}

/**
 * A phone's Admin Gateway: TLS 1.3 with a test certificate, the bearer-token check, the
 * phone's half of SPAKE2 pairing (code [pairingCode], AAD = its own certificate) and canned
 * runtime answers.
 */
export class MockGateway {
  readonly received: Frame[] = [];
  readonly handlers = new Map<string, Handler>();
  state = defaultState();
  validTokens = new Set([TOKEN]);
  appVersion = '0.11.0';
  pairingCode = '482913';
  /** Bearer tokens seen in handshakes (to prove none went to the wrong certificate). */
  readonly tokensSeen: string[] = [];
  readonly fingerprint: string;
  private wss!: WebSocketServer;
  private https!: Server;
  url = '';

  constructor(private readonly cert: 'gateway' | 'other' = 'gateway') {
    this.fingerprint = certFingerprint(cert);
  }

  get port(): number { return Number(new URL(this.url).port); }

  async start(): Promise<this> {
    this.https = createServer({ key: fixture(`${this.cert}-key.pem`), cert: fixture(`${this.cert}-cert.pem`), minVersion: 'TLSv1.3' });
    this.wss = new WebSocketServer({ server: this.https, path: '/api/v1' });
    await new Promise<void>((r) => this.https.listen(0, '127.0.0.1', () => r()));
    this.url = `wss://127.0.0.1:${(this.https.address() as AddressInfo).port}/api/v1`;
    this.installDefaults();
    this.wss.on('connection', (ws, req) => {
      const session: { pake?: ReturnType<Spake2['finish']>; proven?: boolean } = {};
      const auth = req.headers.authorization;
      const token = auth?.startsWith('Bearer ') ? auth.slice(7) : undefined;
      if (token !== undefined) this.tokensSeen.push(token);
      if (token !== undefined && !this.validTokens.has(token)) {
        send(ws, 'error', { code: 4010, reason: 'UNAUTHORIZED', message: 'Not paired, revoked or expired.' });
        ws.close(4001, 'unauthorized');
        return;
      }
      send(ws, 'gateway.ready', token ? { paired: true, appVersion: this.appVersion, device: { id: 'dev-1', name: 'test-mac', scopes: ['read'] } } : { paired: false, appVersion: this.appVersion, pairingOpen: true });
      ws.on('message', async (data) => {
        const frame = JSON.parse(data.toString()) as Frame;
        this.received.push(frame);
        if (!token && !['gateway.pair', 'gateway.pake.start', 'gateway.pake.confirm'].includes(frame.type)) { send(ws, 'error.forbidden', { replyTo: frame.id, reason: 'NOT_PAIRED', message: 'pair first' }); return; }
        if (!token && frame.type === 'gateway.pake.start' && !this.handlers.has(frame.type)) {
          const party = Spake2.b(pairingScalar(this.pairingCode), { aad: pairingAad(this.fingerprint) });
          session.pake = party.finish(Buffer.from(String(frame.payload.pA), 'base64'));
          send(ws, 'gateway.pake.start', { replyTo: frame.id, ok: true, pB: party.message.toString('base64') });
          return;
        }
        if (!token && frame.type === 'gateway.pake.confirm' && !this.handlers.has(frame.type)) {
          const ok = session.pake !== undefined && confirmationMatches(session.pake.confirmA, Buffer.from(String(frame.payload.cA), 'base64'));
          session.proven = ok;
          send(ws, 'gateway.pake.confirm', ok ? { replyTo: frame.id, ok: true, cB: session.pake!.confirmB.toString('base64') } : { replyTo: frame.id, ok: false, reason: 'INVALID_CODE', attemptsLeft: 4 });
          return;
        }
        if (!token && frame.type === 'gateway.pair' && !session.proven) { send(ws, 'gateway.pair', { replyTo: frame.id, ok: false, reason: 'PAKE_REQUIRED' }); return; }
        const handler = this.handlers.get(frame.type);
        if (!handler) { send(ws, 'error', { code: 4004, message: `Unknown type: ${frame.type}`, retryable: false }); return; }
        const reply = await handler(frame.payload, frame, ws);
        for (const r of reply ? (Array.isArray(reply) ? reply : [reply]) : []) send(ws, r.type, r.payload);
      });
    });
    return this;
  }

  on(type: string, handler: Handler): this { this.handlers.set(type, handler); return this; }
  sent(type: string): Frame[] { return this.received.filter((f) => f.type === type); }
  stop(): void { for (const c of this.wss.clients) c.terminate(); this.wss.close(); this.https.close(); this.https.closeAllConnections(); }

  private installDefaults(): void {
    const s = () => this.state;
    const r = (type: string, payload: Record<string, any>) => ({ type, payload });
    this.on('gateway.pair', (p, f, ws) => {
      send(ws, 'gateway.pair.pending', { replyTo: f.id });
      return r('gateway.pair', { replyTo: f.id, ok: true, token: 'new-token', device: { id: 'dev-9', name: p.name, scopes: p.scopes } });
    });
    this.on('gateway.status', (_p, f) => r('gateway.status', { replyTo: f.id, appVersion: this.appVersion, runtime: 'ACTIVE', remote: { enabled: true, mode: 'usb', expiresAt: Date.now() + 3600_000 }, device: { id: 'dev-1', name: 'test-mac' }, sessions: 1 }));
    this.on('gateway.devices', (_p, f) => r('gateway.devices', { replyTo: f.id, devices: [{ id: 'dev-1', name: 'test-mac', scopes: ['read'], lastSeenAt: null, expiresAt: Date.now() + 1e9, current: true }, { id: 'dev-2', name: 'old-laptop', scopes: ['read'], lastSeenAt: null, expiresAt: Date.now() + 1e9, current: false }] }));
    this.on('gateway.unpair', (p, f) => r('gateway.unpair', { replyTo: f.id, ok: true, deviceId: p.deviceId ?? 'dev-1' }));
    this.on('health.query', () => r('health.status', { rssBytes: 80 * 1048576, uptimeSec: 12, isPaused: false }));
    this.on('agents.list', () => r('agents.list', { agents: s().agents }));
    this.on('agents.get', (p) => r('agents.detail', { agent: s().agents.find((a) => a.id === p.agentId) ?? null }));
    this.on('agents.create', (p, f) => {
      const agent = { id: `ag-${s().agents.length + 1}`, name: p.name, description: p.description ?? '', instructions: p.instructions ?? '', configJson: JSON.stringify({ ...(p.configJson ? JSON.parse(p.configJson) : {}), modelGroup: p.modelGroup ?? '@fast' }), approvalMode: p.approvalMode ?? 'ask_first', enabled: true };
      s().agents.push(agent);
      return [r('agents.created', { ok: true, requestId: 'someone-else', agent: { ...agent, name: 'decoy' } }), r('agents.created', { ok: true, requestId: f.id, agent })];
    });
    this.on('agents.update', (p) => {
      const a = s().agents.find((x) => x.id === p.agentId);
      if (!a) return r('agents.updated', { ok: false, reason: 'AGENT_NOT_FOUND' });
      if (p.name !== undefined) a.name = p.name;
      if (p.instructions !== undefined) a.instructions = p.instructions;
      if (p.configJson !== undefined) a.configJson = p.configJson;
      if (p.approvalMode !== undefined) a.approvalMode = p.approvalMode;
      if (p.enabled !== undefined) a.enabled = p.enabled;
      return r('agents.updated', { ok: true });
    });
    this.on('agents.delete', (p, f) => { s().agents = s().agents.filter((a) => a.id !== p.agentId); return r('agents.deleted', { ok: true, requestId: f.id, agentId: p.agentId }); });
    this.on('projects.list', () => r('projects.list', { projects: s().projects }));
    this.on('projects.create', (p) => { const project = { id: `pr-${s().projects.length}`, name: p.name, type: p.type }; s().projects.push(project); return r('projects.created', { ok: true, project }); });
    this.on('projects.switch', (p) => r('projects.switched', { ok: true, project: s().projects.find((x) => x.id === p.projectId) }));
    this.on('models.list', (p) => r('models.list', { providers: [{ id: 'kilo', name: 'Kilo', keyless: true, hasKey: false, models: [{ id: 'nvidia/nemotron-nano:free', name: 'Nemotron Nano', free: true }] }, { id: 'opencode', name: 'OpenCode', keyless: true, hasKey: false, models: [] }].filter((x) => !p.provider || x.id === p.provider) }));
    this.on('keys.status', () => r('keys.status', { providers: ['opencode', 'kilo', 'gemini', 'nvidia', 'groq', 'openrouter'].map((provider) => ({ provider, configured: s().secrets.has(provider) })) }));
    this.on('keys.test', (p) => r('keys.tested', { provider: p.provider, ok: s().secrets.has(p.provider), ...(s().secrets.has(p.provider) ? {} : { error: 'No API key configured' }) }));
    this.on('secrets.set', (p, f, ws) => {
      send(ws, 'secrets.set.pending', { replyTo: f.id, provider: p.provider });
      if (String(p.value).startsWith('bad')) return r('secrets.set', { replyTo: f.id, ok: false, provider: p.provider, reason: 'VALIDATION_FAILED', message: '401 from provider' });
      if (String(p.value).startsWith('deny')) return r('secrets.set', { replyTo: f.id, ok: false, provider: p.provider, reason: 'DENIED', message: 'Declined on the phone.' });
      s().secrets.set(p.provider, p.value);
      return r('secrets.set', { replyTo: f.id, ok: true, provider: p.provider, saved: true });
    });
    this.on('providers.remove', (p, f) => { s().secrets.delete(p.provider); return r('providers.remove', { replyTo: f.id, ok: true, provider: p.provider }); });
    this.on('config.get', (p) => r('config.value', { key: p.key, value: JSON.stringify(s().modelGroups), revision: s().revision }));
    this.on('config.set', (p) => {
      if (p.key === 'browser.http_hosts') { s().httpHosts = JSON.parse(p.value_json); return r('config.set', { key: p.key, ok: true, revision: 1 }); }
      if (p.expectedRevision !== s().revision) return r('config.set', { key: p.key, ok: false, error: { code: 'CONFIG_REVISION_CONFLICT', message: 'CONFIG_REVISION_CONFLICT' }, currentRevision: s().revision });
      s().modelGroups = JSON.parse(p.value_json); s().revision++;
      return r('config.set', { key: p.key, ok: true, revision: s().revision });
    });
    this.on('skills.list', () => r('skills.list', { skills: s().skills }));
    this.on('skills.get', (p) => r('skills.detail', { id: p.skillId, name: 'summarize', versions: [1] }));
    this.on('skills.listForAgent', (p) => r('skills.listForAgent', { agentId: p.agentId, skills: [] }));
    this.on('skills.attach', () => r('skills.attached', { ok: true }));
    this.on('skills.detach', () => r('skills.detached', { ok: true }));
    this.on('skills.resolve', (p) => r('skills.resolved', { source: 'github', ref: p.url, sha: 'abc', items: [{ name: 'triage' }] }));
    this.on('skills.install', (p) => r('skills.installed', { ok: true, installed: p.names.map((n: string) => ({ skillId: `sk-${n}`, name: n, version: 1 })) }));
    this.on('skills.setEnabled', (p) => r('skills.enabled_changed', { skillId: p.skillId, enabled: p.enabled }));
    this.on('skills.delete', () => r('skills.deleted', { ok: true }));
    this.on('mcp.list', () => r('mcp.servers', { servers: s().servers }));
    this.on('mcp.listForAgent', (p) => r('mcp.listForAgent_result', { agentId: p.agentId, servers: s().servers.filter((x) => s().attached.get(p.agentId)?.has(x.id)) }));
    this.on('mcp.attach', (p) => { const set = s().attached.get(p.agentId) ?? new Set<string>(); set.add(p.serverId); s().attached.set(p.agentId, set); return r('mcp.attached', { ok: true, agentId: p.agentId, serverId: p.serverId }); });
    this.on('mcp.detach', (p) => { s().attached.get(p.agentId)?.delete(p.serverId); return r('mcp.detached', { ok: true }); });
    this.on('mcp.test', () => r('mcp.test_result', { ok: true, transport: 'streamable_http', tools: [{ name: 'lookup' }] }));
    this.on('mcp.upsert', (p) => r('mcp.server_upserted', { ok: true, serverId: 'srv-new', kind: p.kind }));
    this.on('mcp.probe', () => r('mcp.probe_result', { ok: true }));
    this.on('mcp.delete', () => r('mcp.deleted', { ok: true }));
    this.on('budgets.list', () => r('budgets.list', { rows: s().budgets }));
    this.on('budgets.set', (p) => {
      s().budgets = s().budgets.filter((b) => !(b.scope === p.scope && b.scopeId === p.scopeId && b.kind === p.kind));
      if (p.limit !== null) s().budgets.push({ scope: p.scope, scopeId: p.scopeId, kind: p.kind, limitValue: p.limit, updatedAt: 1 });
      return r('budgets.set', { ok: true, removed: p.limit === null });
    });
    this.on('schedule.sync', () => r('schedule.sync', { schedules: s().schedules }));
    this.on('schedule.runs', (p) => r('schedule.runs', { runs: [{ id: 'run-1', scheduleId: p.scheduleId ?? 'any', status: 'completed', trigger: 'alarm', startedAt: 1_700_000_000_000, summary: 'Kotlin 2.1 is out.' }] }));
    this.on('schedule.update', (p) => {
      if (p.action === 'delete') { s().schedules = s().schedules.filter((x) => x.id !== p.id); return r('schedule.updated', { id: p.id, deleted: true }); }
      if (p.action) { const x = s().schedules.find((y) => y.id === p.id); if (x) x.enabled = p.action === 'resume'; return r('schedule.updated', x ?? {}); }
      s().schedules.push({ ...p.schedule, nextRun: Date.now() + 1000 });
      return r('schedule.updated', p.schedule);
    });
    this.on('browser.settings.httpHosts', () => r('browser.settings.httpHosts', { hosts: s().httpHosts }));
    this.on('browser.settings.spaces', () => r('browser.settings.spaces', { spaces: [{ name: 'owner', label: 'Your sign-ins', isActive: true }] }));
    this.on('browser.settings.clearData', () => r('browser.settings.clearData', { ok: true }));
    this.on('notes.search', (p) => r('notes.results', { results: s().notes.filter((n) => !p.query || `${n.title} ${n.body}`.includes(p.query)) }));
    this.on('notes.upsert', (p) => { const note = { id: `n-${s().notes.length + 1}`, title: p.title, body: p.body, tags: p.tags }; s().notes.push(note); return r('notes.upserted', note); });
    this.on('notes.delete', (p) => { const before = s().notes.length; s().notes = s().notes.filter((n) => n.id !== p.id); return r('notes.deleted', { id: p.id, deleted: s().notes.length < before }); });
    this.on('usage.query', (p) => r('usage.summary', { summary: { groupBy: p.groupBy, totals: { turns: 3, calls: 4, inputTokens: 100, outputTokens: 50, costUsd: 0.0123, latencyMs: 9, freeShare: 1, estimatedShare: 0 }, series: [{ bucket: 'ag-1', turns: 3, calls: 4, inputTokens: 100, outputTokens: 50, costUsd: 0.0123 }] } }));
    this.on('sessions.list', (p) => r('sessions.listed', { ok: true, projectId: 'default', sessions: p.agentId === 'ag-1' ? [{ id: 'sess-old', agentId: 'ag-1', title: 'Earlier', lastMessageAt: 1 }] : [] }));
    this.on('sessions.create', (p) => r('sessions.created', { ok: true, sessionId: 'sess-new', agentId: p.agentId }));
    this.on('trace.query', (p) => r('trace.result', { ok: true, sessionId: p.sessionId, rows: [
      { id: 1, round: 1, kind: 'model', name: 'openrouter/x', callId: null, input: {}, output: { text: '', toolCalls: [{ name: 'web_search' }], finishReason: 'tool_calls' }, tokensIn: 900, tokensOut: 20, tokensCached: 800, latencyMs: 300, ok: true, error: null },
      { id: 2, round: 1, kind: 'tool', name: 'web_search', callId: 'c1', input: {}, output: { content: '{"results":[]}' }, tokensIn: 0, tokensOut: 0, tokensCached: 0, latencyMs: 40, ok: false, error: 'TIMEOUT' },
    ] }));
    this.on('approvals.list', () => r('approvals.list', { approvals: s().approvals }));
    this.on('approval.decide', (p) => r('approval.decided', { approvalId: p.approvalId, status: p.decision === 'approve' ? 'approved' : 'rejected' }));
    this.on('chat.send', (p) => {
      const sessionId = p.sessionId ?? 'sess-chat';
      return [
        ...(p.sessionId ? [] : [r('chat.created', { sessionId })]),
        r('chat.delta', { sessionId: 'other-session', blockType: 'markdown', delta: 'LEAK' }),
        r('chat.delta', { sessionId, blockType: 'markdown', delta: 'Hello ' }),
        r('chat.delta', { sessionId, blockType: 'markdown', delta: 'there.' }),
        r('chat.done', { sessionId, status: 'completed', stopReason: 'completed', usage: { promptTokens: 5, completionTokens: 2, costUsd: 0 } }),
      ];
    });
    this.on('chat.cancel', (p) => r('chat.cancelled', { sessionId: p.sessionId, ok: true }));
  }
}

function send(ws: WebSocket, type: string, payload: Record<string, any>): void {
  ws.send(JSON.stringify({ v: 1, id: `srv-${Math.random()}`, type, ts: Date.now(), payload }));
}

export interface RunResult { code: number; stdout: string; stderr: string; json: any }

export interface Harness {
  dir: string;
  config: ConfigStore;
  pa: (argv: string[], opts?: { prompter?: Partial<Prompter>; adb?: AdbRunner; env?: Record<string, string>; stdin?: string; discover?: Discover }) => Promise<RunResult>;
  cleanup: () => void;
}

export const noAdb: AdbRunner = async () => ({ code: 127, stdout: '', stderr: 'adb not found' });
export const noDiscovery: Discover = async () => [];

/** Temp config dir, optionally pre-paired with `gateway`. */
export function harness(gateway?: MockGateway, paired = true): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'pa-cli-'));
  const config = new ConfigStore(dir);
  if (gateway) config.save({ version: 1, default: 'usb', phones: { usb: { url: gateway.url, mode: 'usb', ...(paired ? { fingerprint: gateway.fingerprint, token: TOKEN, deviceId: 'dev-1', deviceName: 'test-mac', scopes: ['read', 'chat', 'admin:config', 'admin:secrets'] } : {}) } } });
  return {
    dir,
    config,
    async pa(argv, opts = {}) {
      let stdout = '';
      let stderr = '';
      const prompter: Prompter = { interactive: false, ask: async () => '', secret: async () => '', confirm: async () => false, ...opts.prompter };
      const code = await run({
        argv, env: { POCKETAGENTS_CONFIG_DIR: dir, ...(opts.env ?? {}) },
        stdout: (t) => { stdout += t; }, stderr: (t) => { stderr += t; }, isTTY: false,
        prompter, adb: opts.adb ?? noAdb, readStdin: async () => opts.stdin ?? '', hostname: () => 'test-mac', discover: opts.discover ?? noDiscovery,
      });
      let json: any;
      try { json = JSON.parse(stdout); } catch { json = undefined; }
      return { code, stdout, stderr, json };
    },
    cleanup() { rmSync(dir, { recursive: true, force: true }); },
  };
}
