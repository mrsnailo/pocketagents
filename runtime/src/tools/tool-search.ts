/**
 * R2 tools: connected MCP servers can bring dozens of tools. They are not sent with every
 * request; the model finds them with `tool_search`, and the matches are sent from the next
 * request on and stay loaded for the rest of the session. Built-in tools are always loaded.
 *
 * Caps keep one server from filling the window: a description is cut at
 * `MCP_DESCRIPTION_MAX_CHARS`, and a server's tools beyond `MCP_SERVER_TOKEN_CAP` estimated
 * tokens of definitions are not offered at all (logged by the caller).
 */
import type { AgentToolDescriptor } from '../chat/tool-loop.ts';

export const TOOL_SEARCH_NAME = 'tool_search';
/** Longest MCP tool description sent to the model. */
export const MCP_DESCRIPTION_MAX_CHARS = 600;
/** Estimated definition tokens one connected server may contribute. */
export const MCP_SERVER_TOKEN_CAP = 6_000;
/** Matches one `tool_search` call loads. */
export const TOOL_SEARCH_MAX_RESULTS = 5;
/** Marker in a stored tool result block that lists the tools it loaded. */
export const LOADED_TOOLS_FIELD = 'loadedTools';

export const TOOL_SEARCH_SCHEMA = {
  type: 'object',
  properties: {
    query: { type: 'string', description: 'What you need to do, or a tool or server name, in a few words.' },
  },
  required: ['query'],
  additionalProperties: false,
};

/** Stable key of a tool across sessions and wire-name changes. */
export function toolKey(d: Pick<AgentToolDescriptor, 'serverId' | 'tool'>): string {
  return `${d.serverId}:${d.tool}`;
}

/** Description of `tool_search`, naming the connected servers so "use <server>" maps to it. */
export function toolSearchDescription(servers: ReadonlyArray<{ name: string; tools: number }>): string {
  const list = [...servers]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((s) => `${s.name.replace(/[\r\n,]/g, ' ').trim().slice(0, 60)} (${s.tools})`)
    .join(', ');
  return `Find tools of the servers the owner connected: ${list}. Their tools are not loaded until you search. `
    + `Matching tools become callable from your next reply and stay loaded for this chat. Search by task or by server name.`;
}

function definitionTokens(d: AgentToolDescriptor): number {
  let schema = '';
  try { schema = JSON.stringify(d.inputSchema ?? {}); } catch { /* counted as empty */ }
  return Math.ceil((d.tool.length + (d.description?.length ?? 0) + schema.length) / 4);
}

/**
 * Apply the description and per-server caps to connected-server tools. Tools are taken in
 * name order, so the same server always keeps the same tools.
 */
export function capConnectedTools(descriptors: readonly AgentToolDescriptor[]): {
  kept: AgentToolDescriptor[];
  dropped: Map<string, number>;
} {
  const byServer = new Map<string, AgentToolDescriptor[]>();
  for (const d of descriptors) {
    const list = byServer.get(d.serverId) ?? [];
    list.push(d.description && d.description.length > MCP_DESCRIPTION_MAX_CHARS
      ? { ...d, description: `${d.description.slice(0, MCP_DESCRIPTION_MAX_CHARS - 1)}…` }
      : d);
    byServer.set(d.serverId, list);
  }
  const kept: AgentToolDescriptor[] = [];
  const dropped = new Map<string, number>();
  for (const [serverId, list] of byServer) {
    list.sort((a, b) => (a.tool < b.tool ? -1 : a.tool > b.tool ? 1 : 0));
    let used = 0;
    for (const d of list) {
      const cost = definitionTokens(d);
      if (used + cost > MCP_SERVER_TOKEN_CAP) {
        dropped.set(serverId, (dropped.get(serverId) ?? 0) + 1);
        continue;
      }
      used += cost;
      kept.push(d);
    }
  }
  return { kept, dropped };
}

function terms(text: string): string[] {
  return text
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1);
}

/**
 * BM25 over tool name (weighted twice), server name and description. Ties keep name order,
 * so the same query always loads the same tools.
 */
export function searchTools(
  catalog: readonly AgentToolDescriptor[],
  query: string,
  limit = TOOL_SEARCH_MAX_RESULTS,
): AgentToolDescriptor[] {
  const q = [...new Set(terms(query))];
  if (q.length === 0 || catalog.length === 0) return [];
  const docs = catalog.map((d) => terms(`${d.tool} ${d.tool} ${d.serverName ?? ''} ${d.description ?? ''}`));
  const avg = docs.reduce((n, t) => n + t.length, 0) / docs.length || 1;
  const df = new Map<string, number>();
  for (const t of q) df.set(t, docs.filter((doc) => doc.includes(t)).length);
  const k1 = 1.2;
  const b = 0.75;
  const scored = catalog.map((d, i) => {
    const doc = docs[i];
    let score = 0;
    for (const t of q) {
      const n = df.get(t) ?? 0;
      if (n === 0) continue;
      const tf = doc.filter((x) => x === t).length;
      if (tf === 0) continue;
      const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
      score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * doc.length) / avg)));
    }
    return { d, score };
  });
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b2) => b2.score - a.score || (toolKey(a.d) < toolKey(b2.d) ? -1 : toolKey(a.d) > toolKey(b2.d) ? 1 : 0))
    .slice(0, limit)
    .map((s) => s.d);
}

/** Tool keys loaded by earlier `tool_search` results, read from stored result blocks. */
export function loadedToolKeys(blocksJsonRows: readonly string[]): Set<string> {
  const keys = new Set<string>();
  for (const raw of blocksJsonRows) {
    try {
      const blocks: unknown = JSON.parse(raw || '[]');
      if (!Array.isArray(blocks)) continue;
      for (const block of blocks) {
        const list = block && typeof block === 'object' ? (block as Record<string, unknown>)[LOADED_TOOLS_FIELD] : undefined;
        if (Array.isArray(list)) for (const k of list) if (typeof k === 'string') keys.add(k);
      }
    } catch { /* a malformed row loads nothing */ }
  }
  return keys;
}
