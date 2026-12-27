import type { Ctx } from '../context.ts';
import { CliError, EXIT } from '../errors.ts';

export interface Agent { id: string; name: string; description?: string; instructions?: string; configJson?: string; approvalMode?: string; enabled?: boolean }
export interface Project { id: string; name: string; type: string; workspaceDir?: string }
export interface Skill { id: string; name: string; enabled?: boolean; source?: string; version?: number }
export interface McpServer { id: string; name: string; url?: string; enabled?: boolean; kind?: string; allowedTools?: string[] }

/** Finds one item by exact id, then case-insensitive name; ambiguous or missing refs fail with exit 2. */
export function pick<T extends { id: string; name: string }>(items: T[], ref: string, noun: string, listCmd: string): T {
  const byId = items.find((i) => i.id === ref);
  if (byId) return byId;
  const key = ref.normalize('NFC').toLocaleLowerCase();
  const byName = items.filter((i) => i.name.normalize('NFC').toLocaleLowerCase() === key);
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) throw new CliError(EXIT.VALIDATION, `${byName.length} ${noun}s are named "${ref}"`, `Use the id from \`${listCmd}\`.`);
  const near = items.filter((i) => i.name.toLocaleLowerCase().includes(key)).map((i) => i.name).slice(0, 3);
  throw new CliError(EXIT.VALIDATION, `no ${noun} "${ref}"`, near.length ? `Did you mean: ${near.join(', ')}?` : `See \`${listCmd}\`.`);
}

export async function listAgents(ctx: Ctx): Promise<Agent[]> {
  return ((await ctx.request('agents.list', {}, 'agents.list')).payload.agents ?? []) as Agent[];
}
export async function resolveAgent(ctx: Ctx, ref: string): Promise<Agent> {
  return pick(await listAgents(ctx), ref, 'agent', 'pa agent list');
}
export async function listProjects(ctx: Ctx): Promise<Project[]> {
  return ((await ctx.request('projects.list', {}, 'projects.list')).payload.projects ?? []) as Project[];
}
export async function listSkills(ctx: Ctx): Promise<Skill[]> {
  const raw = ((await ctx.request('skills.list', {}, 'skills.list')).payload.skills ?? []) as Array<Skill & { skillId?: string }>;
  return raw.map((s) => ({ ...s, id: s.id ?? s.skillId ?? '' }));
}
export async function listServers(ctx: Ctx): Promise<McpServer[]> {
  return ((await ctx.request('mcp.list', {}, 'mcp.servers')).payload.servers ?? []) as McpServer[];
}

export function parseConfig(agent: Agent): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(agent.configJson || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch { return {}; }
}

export const GROUPS: Record<string, string> = { fast: '@fast', pro: '@reasoning', '@fast': '@fast', '@reasoning': '@reasoning', '@pro': '@reasoning', reasoning: '@reasoning' };
export function groupLabel(group: unknown): string {
  return group === '@reasoning' ? 'pro' : group === '@fast' ? 'fast' : typeof group === 'string' ? group : 'fast';
}
export function canonicalGroup(value: string): string {
  const g = GROUPS[value.toLowerCase()];
  if (!g) throw new CliError(EXIT.VALIDATION, `unknown model group "${value}"`, 'Use fast or pro.');
  return g;
}

/** Fails a `{ok:false, reason|error}` runtime reply with exit 2 (validation) or 7. */
export function requireOk(payload: Record<string, unknown>, what: string): void {
  if (payload.ok === false) {
    const raw = payload.reason ?? payload.error;
    const reason = typeof raw === 'string' ? raw : raw && typeof raw === 'object' && 'code' in raw ? String((raw as { code: unknown }).code) : 'FAILED';
    throw new CliError(/NOT_FOUND|INVALID|REQUIRED|TAKEN|TOO_LONG|LAST_AGENT|UNSUPPORTED/.test(reason) ? EXIT.VALIDATION : EXIT.RUNTIME, `${what} failed: ${reason}`);
  }
}
