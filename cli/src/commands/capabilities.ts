import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Ctx } from '../context.ts';
import { invalid, usage } from '../errors.ts';
import { csv } from '../output.ts';
import { listAgents, listProjects, listServers, listSkills, pick, requireOk, resolveAgent } from './resolve.ts';

// ------------------------------------------------------------------ skills

export async function skill(ctx: Ctx, verb = 'list'): Promise<void> {
  const a = ctx.args;
  const find = async (ref: string) => pick(await listSkills(ctx), ref, 'skill', 'pa skill list');
  switch (verb) {
    case 'list': {
      const skills = await listSkills(ctx);
      ctx.out.result({ skills }, () => ctx.out.table(skills as unknown as Array<Record<string, unknown>>, [['id', 'ID'], ['name', 'NAME'], ['enabled', 'ON'], ['source', 'SOURCE'], ['version', 'VERSION']]));
      return;
    }
    case 'show': {
      const s = await find(a.need(0, 'skill'));
      const detail = (await ctx.request('skills.get', { skillId: s.id }, 'skills.detail')).payload;
      ctx.out.result(detail, () => ctx.out.line(JSON.stringify(detail, null, 2)));
      return;
    }
    case 'add': {
      // A link (GitHub, skills.sh, ClawHub, raw) or a local SKILL.md, previewed then installed.
      const file = a.str('file');
      const url = file ? undefined : a.need(0, 'url|--file SKILL.md');
      const request = file ? { content: readFileSync(file, 'utf8') } : { url };
      const resolved = (await ctx.request('skills.resolve', request, 'skills.resolved', { timeoutMs: 120_000 })).payload as
        { source?: string; ref?: string; sha?: string; items?: Array<{ name: string }>; error?: string };
      if (resolved.error || !resolved.items?.length) throw invalid(`could not read a skill from ${file ?? url}: ${resolved.error ?? 'no SKILL.md found'}`);
      const wanted = a.list('name');
      const names = wanted ?? resolved.items.map((i) => i.name);
      const agentIds = await Promise.all((a.list('agent') ?? []).map(async (ref) => (await resolveAgent(ctx, ref)).id));
      const reply = (await ctx.request('skills.install', { source: resolved.source, ref: resolved.ref, sha: resolved.sha, names, agentIds }, 'skills.installed', { timeoutMs: 120_000 })).payload;
      requireOk(reply, 'skill install');
      ctx.out.result(reply, () => ctx.out.line(`${ctx.out.ok('✓')} Installed ${names.join(', ')}${agentIds.length ? ` for ${agentIds.length} agent(s)` : ''}`));
      return;
    }
    case 'attach':
    case 'detach': {
      const s = await find(a.need(0, 'skill'));
      const agent = await resolveAgent(ctx, a.need(1, 'agent'));
      const reply = (await ctx.request(`skills.${verb}`, { agentId: agent.id, skillId: s.id }, verb === 'attach' ? 'skills.attached' : 'skills.detached')).payload;
      requireOk(reply, `skill ${verb}`);
      ctx.out.result({ ok: true, skillId: s.id, agentId: agent.id }, () => ctx.out.line(`${ctx.out.ok('✓')} ${verb === 'attach' ? 'Attached' : 'Detached'} ${s.name} ${verb === 'attach' ? 'to' : 'from'} ${agent.name}`));
      return;
    }
    case 'enable':
    case 'disable': {
      const s = await find(a.need(0, 'skill'));
      const reply = (await ctx.request('skills.setEnabled', { skillId: s.id, enabled: verb === 'enable' }, 'skills.enabled_changed')).payload;
      requireOk(reply, `skill ${verb}`);
      ctx.out.result(reply, () => ctx.out.line(`${ctx.out.ok('✓')} ${s.name} ${verb}d`));
      return;
    }
    case 'rm':
    case 'delete': {
      const s = await find(a.need(0, 'skill'));
      await ctx.confirm(`Delete skill ${s.name}?`);
      const reply = (await ctx.request('skills.delete', { skillId: s.id }, 'skills.deleted')).payload;
      requireOk(reply, 'skill delete');
      ctx.out.result(reply, () => ctx.out.line(`${ctx.out.ok('✓')} Deleted ${s.name}`));
      return;
    }
    default:
      throw usage(`unknown command: pa skill ${verb}`, 'pa skill list|show|add <url>|--file SKILL.md [--agent a]|attach <skill> <agent>|detach|enable|disable|rm');
  }
}

// ------------------------------------------------------------------ MCP servers

export async function mcp(ctx: Ctx, verb = 'list'): Promise<void> {
  const a = ctx.args;
  const find = async (ref: string) => pick(await listServers(ctx), ref, 'MCP server', 'pa mcp list');
  switch (verb) {
    case 'list': {
      const servers = await listServers(ctx);
      ctx.out.result({ servers }, () => ctx.out.table(servers as unknown as Array<Record<string, unknown>>, [['id', 'ID'], ['name', 'NAME'], ['url', 'URL'], ['enabled', 'ON']]));
      return;
    }
    case 'add': {
      const url = a.need(0, 'url');
      if (!/^https:\/\//.test(url)) throw invalid('MCP servers must use https://');
      const name = a.str('name') ?? new URL(url).hostname;
      const test = (await ctx.request('mcp.test', { url }, 'mcp.test_result', { timeoutMs: 60_000 })).payload as { ok?: boolean; error?: string; tools?: Array<{ name: string }>; transport?: string };
      if (!test.ok) throw invalid(`the server did not answer as MCP: ${test.error ?? 'unknown error'}`, 'Servers that need a token are added in the app for now (token custody stays on the phone).');
      const reply = (await ctx.request('mcp.upsert', { name, url, kind: 'remote', transport: test.transport, auth: 'none', enabled: true, allowedTools: (test.tools ?? []).map((t) => t.name) }, 'mcp.server_upserted')).payload;
      requireOk(reply, 'mcp add');
      ctx.out.result(reply, () => ctx.out.line(`${ctx.out.ok('✓')} Added ${name} (${String(reply.serverId)}) with ${(test.tools ?? []).length} tools`));
      return;
    }
    case 'attach': {
      const server = await find(a.need(0, 'server'));
      const agent = await resolveAgent(ctx, a.need(1, 'agent'));
      const tools = a.list('tools') ?? server.allowedTools ?? [];
      const reply = (await ctx.request('mcp.attach', { agentId: agent.id, serverId: server.id, tools, toolIds: tools }, 'mcp.attached')).payload;
      requireOk(reply, 'mcp attach');
      ctx.out.result(reply, () => ctx.out.line(`${ctx.out.ok('✓')} ${server.name} → ${agent.name} (${tools.length} tools)`));
      return;
    }
    case 'detach': {
      const server = await find(a.need(0, 'server'));
      const agent = await resolveAgent(ctx, a.need(1, 'agent'));
      const reply = (await ctx.request('mcp.detach', { agentId: agent.id, serverId: server.id }, 'mcp.detached')).payload;
      requireOk(reply, 'mcp detach');
      ctx.out.result(reply, () => ctx.out.line(`${ctx.out.ok('✓')} Detached ${server.name} from ${agent.name}`));
      return;
    }
    case 'test': {
      const server = await find(a.need(0, 'server'));
      const reply = (await ctx.request('mcp.probe', { serverId: server.id }, 'mcp.probe_result', { timeoutMs: 60_000 })).payload;
      if (reply.ok === false) throw invalid(`${server.name}: ${String(reply.error ?? 'probe failed')}`);
      ctx.out.result(reply, () => ctx.out.line(`${ctx.out.ok('✓')} ${server.name} answered`));
      return;
    }
    case 'rm':
    case 'delete': {
      const server = await find(a.need(0, 'server'));
      await ctx.confirm(`Delete MCP server ${server.name}?`);
      const reply = (await ctx.request('mcp.delete', { serverId: server.id }, 'mcp.deleted')).payload;
      requireOk(reply, 'mcp delete');
      ctx.out.result(reply, () => ctx.out.line(`${ctx.out.ok('✓')} Deleted ${server.name}`));
      return;
    }
    default:
      throw usage(`unknown command: pa mcp ${verb}`, 'pa mcp list|add <https-url> [--name]|attach <server> <agent> [--tools a,b]|detach|test|rm');
  }
}

// ------------------------------------------------------------------ budgets

const BUDGET_KINDS = ['tokens_day', 'tokens_job', 'tokens_turn', 'cost_day', 'wall_clock_ms'];
/** cost_day is stored in micro-USD integers, exactly as Settings › Usage writes it. */
const MICRO_USD = 1_000_000;
const showLimit = (kind: unknown, value: unknown) => (kind === 'cost_day' && typeof value === 'number' ? `$${(value / MICRO_USD).toFixed(2)}` : value);

export async function budget(ctx: Ctx, verb = 'list'): Promise<void> {
  const a = ctx.args;
  if (verb === 'list') {
    const rows = ((await ctx.request('budgets.list', {}, 'budgets.list')).payload.rows ?? []) as Array<Record<string, unknown>>;
    const agents = new Map((await listAgents(ctx)).map((x) => [x.id, x.name]));
    ctx.out.result({ budgets: rows }, () => ctx.out.table(rows.map((r) => ({ ...r, target: agents.get(String(r.scopeId)) ?? r.scopeId, limit: showLimit(r.kind, r.limitValue) })),
      [['scope', 'SCOPE'], ['target', 'TARGET'], ['kind', 'KIND'], ['limit', 'LIMIT']]));
    return;
  }
  if (verb !== 'set' && verb !== 'rm') throw usage(`unknown command: pa budget ${verb}`, 'pa budget list|set <agent|project> <name> <kind> <limit>|rm <agent|project> <name> <kind>');
  const scope = a.need(0, 'agent|project');
  if (scope !== 'agent' && scope !== 'project') throw invalid('scope must be agent or project');
  const ref = a.need(1, scope);
  const kind = a.need(2, 'kind');
  if (!BUDGET_KINDS.includes(kind)) throw invalid(`unknown budget kind "${kind}"`, `Kinds: ${BUDGET_KINDS.join(', ')}.`);
  let scopeId: string;
  try {
    scopeId = scope === 'agent' ? (await resolveAgent(ctx, ref)).id : pick(await listProjects(ctx), ref, 'project', 'pa project list').id;
  } catch (error) {
    // A budget can outlive its agent; `rm` still accepts the raw id shown by `pa budget list`.
    const rows = verb === 'rm' ? ((await ctx.request('budgets.list', {}, 'budgets.list')).payload.rows ?? []) as Array<{ scope: string; scopeId: string }> : [];
    if (!rows.some((r) => r.scope === scope && r.scopeId === ref)) throw error;
    scopeId = ref;
  }
  let limit: number | null = null;
  if (verb === 'set') {
    limit = Number(a.need(3, 'limit'));
    if (!Number.isFinite(limit) || limit <= 0) throw invalid('limit must be a positive number', 'Use `pa budget rm` to remove a budget.');
    if (kind !== 'cost_day' && !Number.isInteger(limit)) throw invalid(`${kind} limits are whole numbers`);
  }
  const display = limit;
  if (limit !== null && kind === 'cost_day') limit = Math.round(limit * MICRO_USD);
  const reply = (await ctx.request('budgets.set', { scope, scopeId, kind, limit }, 'budgets.set')).payload;
  requireOk(reply, `budget ${verb}`);
  ctx.out.result(reply, () => ctx.out.line(`${ctx.out.ok('✓')} ${verb === 'set' ? `Budget ${kind} = ${kind === 'cost_day' ? `$${display}/day` : display}` : `Removed ${kind} budget`} for ${scope} ${ref}`));
}

// ------------------------------------------------------------------ schedules

/** NEXT column: a job that is off (stopped, finished or paused) has no next run. */
export function nextRunText(s: Record<string, unknown>): string {
  if (s.enabled === false) return s.endedReason === 'stopped' ? 'stopped' : '—';
  return typeof s.nextRun === 'number' && s.nextRun > 0 ? new Date(s.nextRun).toLocaleString() : '—';
}

export async function schedule(ctx: Ctx, verb = 'list'): Promise<void> {
  const a = ctx.args;
  const list = async () => ((await ctx.request('schedule.sync', {}, 'schedule.sync')).payload.schedules ?? []) as Array<Record<string, unknown> & { id: string }>;
  if (verb === 'list') {
    const schedules = await list();
    const agents = new Map((await listAgents(ctx)).map((x) => [x.id, x.name]));
    ctx.out.result({ schedules }, () => ctx.out.table(schedules.map((s) => ({ ...s, agent: agents.get(String(s.agentId)) ?? s.agentId,
      next: nextRunText(s) })),
    [['id', 'ID'], ['title', 'TITLE'], ['agent', 'AGENT'], ['cronExpr', 'CRON'], ['next', 'NEXT'], ['enabled', 'ON'], ['lastStatus', 'LAST'], ['wakePolicy', 'WAKE']]));
    return;
  }
  if (verb === 'add') {
    const agent = await resolveAgent(ctx, a.need(0, 'agent'));
    const cron = a.str('cron');
    const at = a.str('at');
    if (!cron === !at) throw usage('give exactly one of --cron "m h dom mon dow" or --at <ISO time>');
    const runAt = at ? Date.parse(at) : null;
    if (at && !Number.isFinite(runAt)) throw invalid(`cannot read --at ${at}`);
    const wake = a.str('wake') ?? 'wake_and_ask';
    // Scheduled runs never silently approve: scoped pre-authorization stays an in-app decision.
    if (!['wake_and_ask', 'auto_reject'].includes(wake)) throw invalid(`--wake must be wake_and_ask or auto_reject`, 'Scoped pre-authorization is set in the app.');
    const id = randomUUID();
    const projects = await listProjects(ctx);
    const projectId = a.str('project') ? pick(projects, a.str('project')!, 'project', 'pa project list').id : undefined;
    // R4: what the agent is asked on each run; without --prompt the schedule never runs a model.
    const prompt = a.str('prompt');
    if (!prompt) throw usage('give the task with --prompt "…"', 'pa schedule add <agent> --cron "30 7 * * *" --prompt "Brief me"');
    const title = a.str('title');
    const reply = (await ctx.request('schedule.update', { schedule: {
      id, projectId, agentId: agent.id, cronExpr: cron ?? null, runAt, enabled: true, wakePolicy: wake,
      prompt, ...(title ? { title } : {}), notify: !a.bool('silent'),
    } }, 'schedule.updated')).payload;
    ctx.out.result(reply, () => ctx.out.line(`${ctx.out.ok('✓')} Scheduled ${agent.name} (${id})`));
    return;
  }
  if (verb === 'runs') {
    // R4 run history: one schedule's runs, or the latest of every schedule.
    const ref = a.positional[0];
    const scheduleId = ref ? pick((await list()).map((s) => ({ ...s, name: String(s.title ?? s.id) })), ref, 'schedule', 'pa schedule list').id : undefined;
    const runs = ((await ctx.request('schedule.runs', { ...(scheduleId ? { scheduleId } : {}), limit: 20 }, 'schedule.runs')).payload.runs ?? []) as Array<Record<string, unknown>>;
    ctx.out.result({ runs }, () => ctx.out.table(runs.map((r) => ({ ...r,
      started: typeof r.startedAt === 'number' ? new Date(r.startedAt).toLocaleString() : '—',
      summary: String(r.summary ?? '').slice(0, 60) })),
    [['scheduleId', 'SCHEDULE'], ['started', 'STARTED'], ['trigger', 'BY'], ['status', 'STATUS'], ['summary', 'SUMMARY']]));
    return;
  }
  const actions: Record<string, string> = { pause: 'pause', resume: 'resume', rm: 'delete', delete: 'delete', run: 'run_now' };
  const action = actions[verb];
  if (!action) throw usage(`unknown command: pa schedule ${verb}`, 'pa schedule list|add <agent> --cron "…" --prompt "…"|runs [id]|pause|resume|run|rm <id>');
  const id = pick((await list()).map((s) => ({ ...s, name: s.id })), a.need(0, 'id'), 'schedule', 'pa schedule list').id;
  if (action === 'delete') await ctx.confirm(`Delete schedule ${id}?`);
  const reply = (await ctx.request('schedule.update', { action, id }, 'schedule.updated')).payload;
  ctx.out.result(reply, () => ctx.out.line(`${ctx.out.ok('✓')} ${verb} ${id}`));
}

// ------------------------------------------------------------------ browser

export async function browser(ctx: Ctx, verb = 'hosts'): Promise<void> {
  const a = ctx.args;
  const hosts = async () => ((await ctx.request('browser.settings.httpHosts', {}, 'browser.settings.httpHosts')).payload.hosts ?? []) as string[];
  if (verb === 'hosts') {
    const list = await hosts();
    ctx.out.result({ httpHosts: list }, () => list.length ? list.forEach((h) => ctx.out.line(h)) : ctx.out.line(ctx.out.dim('(no plain-http hosts allowed)')));
  } else if (verb === 'http') {
    const op = a.need(0, 'allow|deny');
    const host = a.need(1, 'host').toLowerCase();
    if (!/^[a-z0-9.-]+(:\d+)?$/.test(host)) throw invalid(`"${host}" is not a host name`);
    const current = await hosts();
    const next = op === 'allow' ? [...new Set([...current, host])] : op === 'deny' ? current.filter((h) => h !== host) : null;
    if (!next) throw usage('pa browser http allow|deny <host>');
    const reply = (await ctx.request('config.set', { key: 'browser.http_hosts', value_json: JSON.stringify(next), changed_by: `device:${ctx.phone().entry?.deviceName ?? 'pa'}` },
      (f) => f.type === 'config.set' && f.payload.key === 'browser.http_hosts')).payload;
    requireOk(reply, 'browser http');
    ctx.out.result({ httpHosts: next }, () => ctx.out.line(`${ctx.out.ok('✓')} Plain-http hosts: ${next.join(', ') || '(none)'}`));
  } else if (verb === 'spaces') {
    const reply = (await ctx.request('browser.settings.spaces', {}, 'browser.settings.spaces')).payload;
    ctx.out.result(reply, () => ctx.out.table((reply.spaces ?? []) as Array<Record<string, unknown>>, [['name', 'SPACE'], ['label', 'LABEL'], ['isActive', 'ACTIVE']]));
  } else if (verb === 'clear-data') {
    await ctx.confirm('Clear all browser data (cookies, sign-ins, storage) on the phone?');
    const reply = (await ctx.request('browser.settings.clearData', {}, 'browser.settings.clearData', { timeoutMs: 60_000 })).payload;
    requireOk(reply, 'browser clear-data');
    ctx.out.result(reply, () => ctx.out.line(`${ctx.out.ok('✓')} Browser data cleared`));
  } else throw usage(`unknown command: pa browser ${verb}`, 'pa browser hosts|http allow|deny <host>|spaces|clear-data');
}

// ------------------------------------------------------------------ memory (notes)

export async function memory(ctx: Ctx, verb = 'list'): Promise<void> {
  const a = ctx.args;
  type Note = { id: string; title: string; body: string; tags?: string[]; updatedAt?: number };
  if (verb === 'search' || verb === 'list') {
    const query = verb === 'search' ? a.need(0, 'query') : '';
    const reply = (await ctx.request('notes.search', { query, mode: a.bool('semantic') ? 'hybrid' : 'fts', limit: a.num('limit') ?? 20 }, 'notes.results')).payload;
    const results = (reply.results ?? []) as Array<Note | { note: Note }>;
    const notes = results.map((r) => ('note' in r ? r.note : r));
    ctx.out.result({ notes }, () => ctx.out.table(notes.map((n) => ({ ...n, body: n.body.slice(0, 60) })), [['id', 'ID'], ['title', 'TITLE'], ['body', 'NOTE'], ['tags', 'TAGS']]));
  } else if (verb === 'add') {
    const title = a.need(0, 'title');
    const bodyFile = a.str('body-file');
    const body = bodyFile ? readFileSync(bodyFile, 'utf8') : (a.str('body') ?? a.positional.slice(1).join(' '));
    if (!body.trim()) throw usage('missing note text', 'pa memory add "<title>" --body "<text>"');
    // Same source as a note the owner writes in the Memory tab.
    const reply = (await ctx.request('notes.upsert', { title, body, tags: a.list('tags') ?? [], source: 'user' }, 'notes.upserted')).payload as Note;
    ctx.out.result(reply, () => ctx.out.line(`${ctx.out.ok('✓')} Remembered "${title}" (${reply.id})`));
  } else if (verb === 'rm' || verb === 'delete') {
    const id = a.need(0, 'note id');
    const reply = (await ctx.request('notes.delete', { id }, 'notes.deleted')).payload;
    if (reply.deleted !== true) throw invalid(`no note ${id}`, 'See `pa memory list`.');
    ctx.out.result(reply, () => ctx.out.line(`${ctx.out.ok('✓')} Forgot ${id}`));
  } else throw usage(`unknown command: pa memory ${verb}`, 'pa memory list|search <q> [--semantic]|add <title> --body <text> [--tags a,b]|rm <id>');
}

// ------------------------------------------------------------------ usage

export async function usageCmd(ctx: Ctx): Promise<void> {
  const a = ctx.args;
  const range = a.str('range') ?? '7d';
  if (!['today', '7d', '30d', '90d'].includes(range)) throw invalid('--range must be today, 7d, 30d or 90d');
  const by = a.str('by') ?? 'agent';
  if (!['agent', 'model', 'provider', 'day', 'hour', 'purpose'].includes(by)) throw invalid('--by must be agent, model, provider, day, hour or purpose');
  const filter: Record<string, string> = {};
  const agentRef = a.str('agent');
  if (agentRef) filter.agentId = (await resolveAgent(ctx, agentRef)).id;
  const summary = (await ctx.request('usage.query', { range, groupBy: by, filter }, 'usage.summary')).payload.summary as
    { totals: Record<string, number>; series: Array<Record<string, unknown>> };
  const rows = summary.series ?? [];
  if (a.bool('csv')) { ctx.out.write(csv(rows, ['bucket', 'turns', 'calls', 'inputTokens', 'outputTokens', 'costUsd'])); return; }
  ctx.out.result(summary, () => {
    const t = summary.totals;
    ctx.out.line(`${range}: ${t.turns} turns · ${t.calls} calls · ${(t.inputTokens + t.outputTokens).toLocaleString()} tokens · $${t.costUsd.toFixed(4)}`);
    ctx.out.table(rows, [['bucket', by.toUpperCase()], ['turns', 'TURNS'], ['calls', 'CALLS'], ['inputTokens', 'IN'], ['outputTokens', 'OUT'], ['costUsd', 'COST $']]);
  });
}

// ------------------------------------------------------------------ sessions

export async function session(ctx: Ctx, verb = 'list'): Promise<void> {
  const a = ctx.args;
  if (verb === 'list') {
    const agentRef = a.str('agent') ?? a.positional[0];
    const agent = agentRef ? await resolveAgent(ctx, agentRef) : undefined;
    const reply = (await ctx.request('sessions.list', agent ? { agentId: agent.id } : {}, 'sessions.listed')).payload;
    requireOk(reply, 'session list');
    const sessions = (reply.sessions ?? []) as Array<Record<string, unknown>>;
    ctx.out.result(reply, () => ctx.out.table(sessions.map((s) => ({ ...s, last: typeof s.lastMessageAt === 'number' && s.lastMessageAt > 0 ? new Date(s.lastMessageAt).toLocaleString() : '—' })),
      [['id', 'ID'], ['agentId', 'AGENT'], ['title', 'TITLE'], ['last', 'LAST MESSAGE']]));
  } else if (verb === 'new') {
    const agent = await resolveAgent(ctx, a.need(0, 'agent'));
    const reply = (await ctx.request('sessions.create', { agentId: agent.id }, 'sessions.created')).payload;
    requireOk(reply, 'session new');
    ctx.out.result(reply, () => ctx.out.line(`${ctx.out.ok('✓')} New conversation with ${agent.name}: ${String(reply.sessionId ?? (reply.session as { id?: string } | undefined)?.id ?? '')}`));
  } else if (verb === 'trace') {
    // R2: what the model received and answered, and each tool call, for one chat.
    const sessionId = a.need(0, 'session');
    const turnId = a.str('turn');
    const limit = a.num('limit');
    const reply = (await ctx.request('trace.query', { sessionId, ...(turnId ? { turnId } : {}), ...(limit !== undefined ? { limit } : {}) }, 'trace.result')).payload;
    requireOk(reply, 'session trace');
    const rows = (reply.rows ?? []) as Array<Record<string, unknown>>;
    ctx.out.result(reply, () => ctx.out.table(rows.map((r) => {
      const out = (r.output ?? {}) as { text?: string; toolCalls?: Array<{ name?: string }>; content?: string; finishReason?: string };
      const summary = r.kind === 'model'
        ? [out.text ? JSON.stringify(out.text.slice(0, 60)) : '', ...(out.toolCalls ?? []).map((c) => `→ ${c.name ?? '?'}`), out.finishReason ? `(${out.finishReason})` : ''].filter(Boolean).join(' ')
        : String(out.content ?? '').replace(/\s+/g, ' ').slice(0, 80);
      return {
        ...r,
        tokens: r.kind === 'model' ? `${r.tokensIn}/${r.tokensOut}${Number(r.tokensCached) > 0 ? ` (${r.tokensCached} cached)` : ''}` : '',
        status: r.ok ? 'ok' : String(r.error ?? 'failed'),
        summary,
      };
    }), [['round', 'ROUND'], ['kind', 'KIND'], ['name', 'NAME'], ['tokens', 'IN/OUT'], ['latencyMs', 'MS'], ['status', 'STATUS'], ['summary', 'DETAIL']]));
  } else throw usage(`unknown command: pa session ${verb}`, 'pa session list [--agent a]|new <agent>|trace <session> [--turn id] [--limit n]');
}
