/**
 * R6 self-setup: `mcp_add` (an agent proposes an MCP server for itself) and
 * `agent_request_tools` (an agent asks for built-in tools or connections it lacks).
 * Both only ever widen the asking agent's own grant, and both ask the owner every time.
 */
import type { McpManager } from '../mcp/index.js';
import { McpRemoteError } from '../mcp/remote.js';
import type { SetupChangeStore } from './changes.ts';
import { REQUESTABLE_GROUPS } from './catalog.ts';
import type { SetupTool } from './index.ts';

export const MCP_NAME_MAX = 60;
export const TOOLS_REQUEST_MAX = 10;

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** HTTPS only; plain HTTP to the phone itself only when the debug build allows it. No credentials in the URL. */
export function checkMcpUrl(raw: unknown, allowLoopbackHttp: boolean): { url: string; host: string } | { fault: string } {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return { fault: 'url is required' };
  if (text.length > 500) return { fault: 'url is longer than 500 characters' };
  let parsed: URL;
  try { parsed = new URL(text); } catch { return { fault: 'url is not a valid address' }; }
  if (parsed.username || parsed.password) return { fault: 'url must not contain a user name or password; the owner signs in separately' };
  const loopback = LOOPBACK.has(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback && allowLoopbackHttp)) {
    return { fault: 'only https:// servers can be added' };
  }
  parsed.hash = '';
  return { url: parsed.toString(), host: parsed.host };
}

function hostOf(url: string | null): string {
  if (!url) return '';
  try { return new URL(url).host.toLowerCase(); } catch { return ''; }
}

function cleanName(raw: unknown): string | null {
  const name = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
  // eslint-disable-next-line no-control-regex
  if (!name || name.length > MCP_NAME_MAX || /[\u0000-\u001F\u007F<>]/.test(name)) return null;
  return name;
}

export interface ConnectDeps {
  mcp: McpManager;
  changes: SetupChangeStore;
  allowLoopbackHttp?: () => boolean;
  /** Tests: fetch for the first connection after an add. */
  fetchImpl?: typeof fetch;
  onChange?: (change: import('./changes.ts').SetupChange) => void;
}

const ERROR = (code: string, message: string) => ({ ok: false, error: code, message });

function mcpAdd(deps: ConnectDeps): SetupTool {
  const sameUrl = (url: string) => deps.mcp.listServers().find((s) => s.kind === 'remote' && s.url === url);
  return {
    kind: 'setup_mcp_add',
    definition: {
      name: 'mcp_add',
      description: 'Propose adding a remote MCP server for yourself. The owner sees the address and approves; servers that need sign-in are signed in by the owner.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Short name, e.g. "Crunchbase"' },
          url: { type: 'string', description: 'https:// address of the MCP endpoint' },
          why: { type: 'string', description: 'What you need it for, in one sentence' },
        },
        required: ['name', 'url', 'why'],
      },
    },
    prepare(args, ctx) {
      const name = cleanName(args.name);
      if (!name) return { error: `INVALID_ARGUMENT: name is required, at most ${MCP_NAME_MAX} characters, plain text` };
      const checked = checkMcpUrl(args.url, deps.allowLoopbackHttp?.() === true);
      if ('fault' in checked) return { error: `INVALID_ARGUMENT: ${checked.fault}` };
      const existing = sameUrl(checked.url);
      if (existing) {
        const mine = deps.mcp.listAgentMcp(ctx.agentId).some((s) => s.id === existing.id);
        return mine
          ? { error: `ALREADY_CONNECTED: you already have the server "${existing.name}"; find its tools with tool_search` }
          : { error: `SERVER_EXISTS: the owner already added this server as "${existing.name}"; ask for it with agent_request_tools` };
      }
      return {
        summary: `${ctx.agentName ?? 'Your agent'} wants to add the MCP server ${name}`,
        payload: { name, url: checked.url, host: checked.host },
      };
    },
    async apply(payload, ctx) {
      const url = String(payload.url);
      if (sameUrl(url)) return ERROR('SERVER_EXISTS', 'A server with this address was added meanwhile; nothing was changed.');
      const taken = new Set(deps.mcp.listServers().map((s) => s.name.toLowerCase()));
      const base = String(payload.name);
      let name = base;
      for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base} (${n})`;
      const { serverId } = deps.mcp.upsertServer({ name, kind: 'remote', transport: 'streamable_http', url, enabled: true, auth: 'none' });
      // Default grant: every tool of the server; each call that is not read-only asks.
      deps.mcp.attachServerForAgent(ctx.agentId, serverId);
      let tools: string[] = [];
      let signInNeeded = false;
      let connectError: string | null = null;
      try {
        const client = await deps.mcp.connectServer(serverId, { timeoutMs: 15_000, fetchImpl: deps.fetchImpl });
        tools = (await client.listTools()).map((t) => t.name);
      } catch (e) {
        if (e instanceof McpRemoteError && e.status === 401) {
          // The R3 browser sign-in takes it from here; tokens go to the Keystore store.
          deps.mcp.upsertServer({ id: serverId, name, kind: 'remote', transport: 'streamable_http', url, enabled: true, auth: 'oauth' });
          signInNeeded = true;
        } else {
          connectError = e instanceof McpRemoteError ? e.code : e instanceof Error ? e.message.slice(0, 120) : 'MCP_CONNECT_FAILED';
        }
        deps.mcp.dropRemoteClient(serverId);
      }
      const change = deps.changes.record({
        agentId: ctx.agentId, sessionId: ctx.sessionId, projectId: ctx.projectId, approvalId: ctx.approvalId,
        kind: 'mcp_add', targetId: serverId, title: `Added MCP server ${name} (${String(payload.host)})`,
        detail: { name, host: payload.host, signInNeeded, toolCount: tools.length },
      });
      deps.onChange?.(change);
      const text = signInNeeded
        ? `Added "${name}". It needs the owner to sign in (Settings › Connections & abilities › MCP servers › ${name} › Sign in). Its tools are found with tool_search after that.`
        : connectError
          ? `Added "${name}", but it did not answer yet (${connectError}). Its tools are found with tool_search once it connects.`
          : `Added "${name}" with ${tools.length} tool${tools.length === 1 ? '' : 's'}. Find them with tool_search.`;
      return { ok: true, serverId, name, signInNeeded, tools: tools.slice(0, 50), text };
    },
  };
}

interface Grant { serverId: string; tools: string[] | null }
interface Requested { id: string; label: string; detail: string }

function requestTools(deps: ConnectDeps): SetupTool {
  return {
    kind: 'setup_tools',
    definition: {
      name: 'agent_request_tools',
      description: 'Ask the owner for built-in tools (e.g. "calendar", "mail_send") or connected apps you lack. The owner picks which to grant.',
      inputSchema: {
        type: 'object',
        properties: {
          tools: { type: 'array', items: { type: 'string' }, description: 'Tool, tool group or connected app names' },
          why: { type: 'string', description: 'What you need them for, in one sentence' },
        },
        required: ['tools', 'why'],
      },
    },
    prepare(args, ctx) {
      const names = Array.isArray(args.tools) ? args.tools.filter((t): t is string => typeof t === 'string').map((t) => t.trim()).filter(Boolean) : [];
      if (names.length === 0) return { error: 'INVALID_ARGUMENT: tools must list at least one name' };
      if (names.length > TOOLS_REQUEST_MAX) return { error: `INVALID_ARGUMENT: ask for at most ${TOOLS_REQUEST_MAX} at a time` };
      const servers = deps.mcp.listServers();
      const mine = new Map(deps.mcp.listAgentMcp(ctx.agentId).map((s) => [s.id, s]));
      const held = (serverId: string, tool: string) => {
        const s = mine.get(serverId);
        return !!s && deps.mcp.isToolGrantedForAgent(ctx.agentId, serverId, tool);
      };
      const requested: Requested[] = [];
      const grants: Record<string, Grant> = {};
      const unknown: string[] = [];
      const alreadyHeld: string[] = [];
      for (const raw of names) {
        const key = raw.toLowerCase().replace(/[\s_]+/g, '-');
        const tool = raw.toLowerCase();
        const group = REQUESTABLE_GROUPS.find((g) => g.server === key || g.label.toLowerCase().replace(/\s+/g, '-') === key || (key === 'web-search' && g.server === 'web-search'));
        const byTool = group ? undefined : REQUESTABLE_GROUPS.find((g) => g.tools.includes(tool));
        const g = group ?? byTool;
        if (g) {
          const server = servers.find((s) => s.kind === 'bundled' && s.name === g.server);
          if (!server) { unknown.push(raw); continue; }
          const tools = group ? g.tools : [tool];
          const missing = tools.filter((t) => !held(server.id, t));
          if (missing.length === 0) { alreadyHeld.push(raw); continue; }
          const id = group ? g.server : `${g.server}/${tool}`;
          if (grants[id] || grants[g.server]) continue;
          grants[id] = { serverId: server.id, tools: missing };
          requested.push({ id, label: group ? g.label : `${g.label}: ${tool}`, detail: group ? g.detail : `One ${g.label.toLowerCase()} tool` });
          continue;
        }
        const conn = servers.find((s) => s.kind === 'remote' && (s.name.toLowerCase() === tool || (hostOf(s.url) !== '' && hostOf(s.url) === tool)));
        if (conn) {
          if (mine.has(conn.id)) { alreadyHeld.push(raw); continue; }
          const id = `mcp:${conn.id}`;
          if (grants[id]) continue;
          grants[id] = { serverId: conn.id, tools: null };
          requested.push({ id, label: conn.name, detail: `Connected app${hostOf(conn.url) ? ` · ${hostOf(conn.url)}` : ''}` });
          continue;
        }
        unknown.push(raw);
      }
      if (unknown.length > 0) {
        const available = [...REQUESTABLE_GROUPS.map((g) => g.server), ...servers.filter((s) => s.kind === 'remote').map((s) => s.name)];
        return { error: `UNKNOWN_TOOLS: ${unknown.map((u) => `"${u.slice(0, 60)}"`).join(', ')} not found. You can ask for: ${available.join(', ')}. Apps that are not connected yet must be connected by the owner in Settings › Connections.` };
      }
      if (requested.length === 0) return { error: `ALREADY_GRANTED: you already have ${alreadyHeld.join(', ')}` };
      return {
        summary: `${ctx.agentName ?? 'Your agent'} asks for ${requested.map((r) => r.label).join(', ')}`,
        payload: { requested, grants },
      };
    },
    apply(payload, ctx) {
      const requested = (payload.requested ?? []) as Requested[];
      const grants = (payload.grants ?? {}) as Record<string, Grant>;
      const selected = Array.isArray(payload.selected) ? new Set(payload.selected as string[]) : new Set(requested.map((r) => r.id));
      const chosen = requested.filter((r) => selected.has(r.id) && grants[r.id]);
      if (chosen.length === 0) return ERROR('NOTHING_GRANTED', 'The owner granted none of the requested tools.');
      const previous: Array<{ serverId: string; previous: string[] | null }> = [];
      const seen = new Set<string>();
      for (const r of chosen) {
        const g = grants[r.id];
        const current = deps.mcp.listAgentMcp(ctx.agentId).find((s) => s.id === g.serverId);
        if (!seen.has(g.serverId)) { previous.push({ serverId: g.serverId, previous: current ? current.agentTools : null }); seen.add(g.serverId); }
        if (g.tools === null) {
          if (!current) deps.mcp.attachServerForAgent(ctx.agentId, g.serverId);
        } else {
          const base = current ? current.agentTools : [];
          deps.mcp.attachServerForAgent(ctx.agentId, g.serverId, [...new Set([...base, ...g.tools])]);
        }
      }
      const labels = chosen.map((r) => r.label);
      const change = deps.changes.record({
        agentId: ctx.agentId, sessionId: ctx.sessionId, projectId: ctx.projectId, approvalId: ctx.approvalId,
        kind: 'tools_grant', title: `Got ${labels.join(', ')}`, detail: { granted: chosen.map((r) => r.id), servers: previous },
      });
      deps.onChange?.(change);
      const refused = requested.filter((r) => !selected.has(r.id)).map((r) => r.label);
      return {
        ok: true,
        granted: labels,
        ...(refused.length ? { refused } : {}),
        text: `The owner granted ${labels.join(', ')}${refused.length ? ` but not ${refused.join(', ')}` : ''}. The tools are available from your next step${chosen.some((r) => r.id.startsWith('mcp:')) ? '; find connected-app tools with tool_search' : ''}.`,
      };
    },
  };
}

export function connectTools(deps: ConnectDeps): SetupTool[] {
  deps.changes.registerUndo('mcp_add', (change) => {
    if (!change.targetId) return;
    if (!deps.mcp.listServers().some((s) => s.id === change.targetId)) return; // already deleted
    deps.mcp.deleteServer(change.targetId);
  });
  deps.changes.registerUndo('tools_grant', (change) => {
    const servers = Array.isArray(change.detail.servers) ? change.detail.servers as Array<{ serverId: string; previous: string[] | null }> : [];
    for (const s of servers) {
      if (s.previous === null) deps.mcp.detachServerForAgent(change.agentId, s.serverId);
      else deps.mcp.attachServerForAgent(change.agentId, s.serverId, s.previous);
    }
  });
  return [mcpAdd(deps), requestTools(deps)];
}
