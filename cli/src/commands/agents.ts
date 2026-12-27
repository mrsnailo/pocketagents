import type { Ctx } from '../context.ts';
import { CliError, EXIT, invalid, usage } from '../errors.ts';
import { BUILTIN_TOOLS, builtinName } from './builtin-tools.ts';
import { exportProject, importProject } from './project-files.ts';
import {
  canonicalGroup, groupLabel, listAgents, listProjects, listServers, parseConfig, pick, requireOk, resolveAgent, type Agent,
} from './resolve.ts';

const ASKING = ['ask_first', 'accept_edits', 'plan_only'];
const ASKING_ALIASES: Record<string, string> = { ask: 'ask_first', 'ask-first': 'ask_first', edits: 'accept_edits', 'accept-edits': 'accept_edits', plan: 'plan_only', 'plan-only': 'plan_only' };

function asking(value: string): string {
  const v = ASKING_ALIASES[value] ?? value;
  if (!ASKING.includes(v)) throw invalid(`unknown asking mode "${value}"`, `Use one of: ${ASKING.join(', ')}.`);
  return v;
}

// ------------------------------------------------------------------ projects

export async function project(ctx: Ctx, verb = 'list'): Promise<void> {
  const a = ctx.args;
  if (verb === 'list') {
    const projects = await listProjects(ctx);
    ctx.out.result({ projects }, () => ctx.out.table(projects as unknown as Array<Record<string, unknown>>, [['id', 'ID'], ['name', 'NAME'], ['type', 'TYPE']]));
  } else if (verb === 'create') {
    const name = a.need(0, 'name');
    const type = a.str('type') ?? 'notes_only';
    if (!['git_repo', 'single_file', 'notes_only'].includes(type)) throw invalid(`unknown project type "${type}"`, 'Use notes_only, git_repo or single_file.');
    const p = (await ctx.request('projects.create', { name, type }, 'projects.created', { timeoutMs: 120_000 })).payload;
    requireOk(p, 'project create');
    const created = p.project as { id: string; name: string; type: string };
    ctx.out.result(p, () => ctx.out.line(`${ctx.out.ok('✓')} Created project ${created.name} (${created.id}, ${created.type})`));
  } else if (verb === 'switch') {
    const target = pick(await listProjects(ctx), a.need(0, 'project'), 'project', 'pa project list');
    const p = await switchTo(ctx, target.id);
    ctx.out.result(p, () => ctx.out.line(`${ctx.out.ok('✓')} Switched to ${target.name}. The app and new chats now use this project.`));
  } else if (verb === 'import') {
    await importProject(ctx);
  } else if (verb === 'export') {
    await exportProject(ctx);
  } else throw usage(`unknown command: pa project ${verb}`, 'pa project list|create <name> [--type notes_only|git_repo|single_file]|switch <project>|import <folder|file>|export <project> [dir]');
}

async function switchTo(ctx: Ctx, projectId: string): Promise<Record<string, unknown>> {
  const p = (await ctx.request('projects.switch', { projectId }, 'projects.switched')).payload;
  requireOk(p, 'project switch');
  return p;
}

// ------------------------------------------------------------------ agents

function agentRow(agent: Agent): Record<string, unknown> {
  const cfg = parseConfig(agent);
  const model = cfg.model as { provider?: string; model?: string } | undefined;
  return { id: agent.id, name: agent.name, group: groupLabel(cfg.modelGroup), model: model?.provider ? `${model.provider}/${model.model}` : 'group default',
    asking: agent.approvalMode, enabled: agent.enabled };
}

export async function agent(ctx: Ctx, verb = 'list'): Promise<void> {
  const a = ctx.args;
  switch (verb) {
    case 'list': {
      const agents = await listAgents(ctx);
      ctx.out.result({ agents: agents.map((x) => ({ ...x, ...agentRow(x) })) }, () =>
        ctx.out.table(agents.map(agentRow), [['id', 'ID'], ['name', 'NAME'], ['group', 'GROUP'], ['model', 'MODEL'], ['asking', 'ASKING'], ['enabled', 'ON']]));
      return;
    }
    case 'show': {
      const target = await resolveAgent(ctx, a.need(0, 'agent'));
      const skills = ((await ctx.request('skills.listForAgent', { agentId: target.id }, 'skills.listForAgent')).payload.skills ?? []) as Array<{ name?: string; id?: string }>;
      const servers = ((await ctx.request('mcp.listForAgent', { agentId: target.id }, 'mcp.listForAgent_result')).payload.servers ?? []) as Array<{ name?: string }>;
      const row = agentRow(target);
      ctx.out.result({ agent: target, ...row, skills, tools: servers }, () => {
        ctx.out.line(ctx.out.bold(target.name) + ctx.out.dim(`  ${target.id}`));
        if (target.description) ctx.out.line(target.description);
        ctx.out.line(`group ${String(row.group)} · model ${String(row.model)} · asking ${String(row.asking)} · ${target.enabled === false ? 'disabled' : 'enabled'}`);
        ctx.out.line(`tools  ${servers.map((s) => s.name).join(', ') || '—'}`);
        ctx.out.line(`skills ${skills.map((s) => s.name ?? s.id).join(', ') || '—'}`);
        if (target.instructions) ctx.out.line(ctx.out.dim(`persona: ${target.instructions.slice(0, 200)}${target.instructions.length > 200 ? '…' : ''}`));
      });
      return;
    }
    case 'create': {
      const name = a.str('name') ?? a.positional[0];
      if (!name) throw usage('missing --name');
      const payload: Record<string, unknown> = { name };
      const description = a.str('description'); if (description !== undefined) payload.description = description;
      const instructions = a.str('instructions') ?? a.str('persona'); if (instructions !== undefined) payload.instructions = instructions;
      const group = a.str('group'); if (group) payload.modelGroup = canonicalGroup(group);
      const mode = a.str('asking'); if (mode) payload.approvalMode = asking(mode);
      const model = a.str('model');
      if (model) payload.configJson = JSON.stringify({ model: await catalogModel(ctx, model) });
      const gw = await ctx.gateway();
      // agents.created is broadcast; ours carries our request id.
      let requestId = '';
      const reply = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => { off(); reject(new CliError(EXIT.RUNTIME, 'no answer to agents.create')); }, 60_000);
        const off = gw.on((f) => {
          if (f.type === 'error' || f.type === 'error.forbidden') { clearTimeout(timer); off(); reject(new CliError(f.type === 'error.forbidden' ? EXIT.AUTH : EXIT.RUNTIME, String(f.payload.message ?? 'agent create failed'))); }
          else if (f.type === 'agents.created' && f.payload.requestId === requestId) { clearTimeout(timer); off(); resolve(f.payload); }
        });
        requestId = gw.send('agents.create', payload);
      });
      requireOk(reply, 'agent create');
      const created = reply.agent as Agent;
      ctx.out.result(reply, () => ctx.out.line(`${ctx.out.ok('✓')} Created agent ${created.name} (${created.id})`));
      return;
    }
    case 'edit': {
      const target = await resolveAgent(ctx, a.need(0, 'agent'));
      const payload: Record<string, unknown> = { agentId: target.id };
      const name = a.str('name'); if (name !== undefined) payload.name = name;
      const description = a.str('description'); if (description !== undefined) payload.description = description;
      const instructions = a.str('instructions') ?? a.str('persona'); if (instructions !== undefined) payload.instructions = instructions;
      const mode = a.str('asking'); if (mode) payload.approvalMode = asking(mode);
      if (a.bool('enable-agent')) payload.enabled = true;
      if (a.bool('disable-agent')) payload.enabled = false;
      const group = a.str('group');
      const model = a.str('model');
      if (group !== undefined || model !== undefined) {
        // Merge into the stored config so unrelated fields (avatar, loop budget…) survive.
        const cfg = parseConfig(target);
        if (group !== undefined) cfg.modelGroup = canonicalGroup(group);
        if (model !== undefined) {
          if (model === 'none' || model === 'default') delete cfg.model;
          else cfg.model = await catalogModel(ctx, model);
        }
        payload.configJson = JSON.stringify(cfg);
      }
      if (Object.keys(payload).length === 1) throw usage('nothing to change', 'pa agent edit <agent> [--name] [--description] [--persona] [--group fast|pro] [--model provider/model|none] [--asking mode] [--enable-agent|--disable-agent]');
      const reply = (await ctx.request('agents.update', payload, 'agents.updated')).payload;
      requireOk(reply, 'agent edit');
      ctx.out.result({ ok: true, agentId: target.id }, () => ctx.out.line(`${ctx.out.ok('✓')} Updated ${target.name}`));
      return;
    }
    case 'model': {
      // `pa agent model <agent> <provider/model|none>`
      const target = a.need(0, 'agent');
      const value = a.need(1, 'provider/model|none');
      return editWith(ctx, target, { model: value });
    }
    case 'group': {
      const target = a.need(0, 'agent');
      const value = a.need(1, 'fast|pro');
      return editWith(ctx, target, { group: value });
    }
    case 'rm':
    case 'delete': {
      const target = await resolveAgent(ctx, a.need(0, 'agent'));
      await ctx.confirm(`Delete agent ${target.name} and its conversations?`);
      const gw = await ctx.gateway();
      let requestId = '';
      const reply = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => { off(); reject(new CliError(EXIT.RUNTIME, 'no answer to agents.delete')); }, 60_000);
        const off = gw.on((f) => {
          if (f.type === 'error.forbidden') { clearTimeout(timer); off(); reject(new CliError(EXIT.AUTH, String(f.payload.message))); }
          else if (f.type === 'agents.deleted' && f.payload.requestId === requestId) { clearTimeout(timer); off(); resolve(f.payload); }
        });
        requestId = gw.send('agents.delete', { agentId: target.id });
      });
      requireOk(reply, 'agent delete');
      ctx.out.result(reply, () => ctx.out.line(`${ctx.out.ok('✓')} Deleted ${target.name}`));
      return;
    }
    case 'tools':
      return agentTools(ctx);
    default:
      throw usage(`unknown command: pa agent ${verb}`, 'pa agent list|show|create|edit|model|group|tools|rm');
  }
}

async function editWith(ctx: Ctx, ref: string, change: { model?: string; group?: string }): Promise<void> {
  const target = await resolveAgent(ctx, ref);
  const cfg = parseConfig(target);
  if (change.group !== undefined) cfg.modelGroup = canonicalGroup(change.group);
  if (change.model !== undefined) {
    if (change.model === 'none' || change.model === 'default') delete cfg.model;
    else cfg.model = await catalogModel(ctx, change.model);
  }
  const reply = (await ctx.request('agents.update', { agentId: target.id, configJson: JSON.stringify(cfg) }, 'agents.updated')).payload;
  requireOk(reply, 'agent edit');
  const label = change.group !== undefined ? `group ${groupLabel(cfg.modelGroup)}` : cfg.model ? `model ${change.model}` : 'model: group default';
  ctx.out.result({ ok: true, agentId: target.id, config: cfg }, () => ctx.out.line(`${ctx.out.ok('✓')} ${target.name}: ${label}`));
}

/**
 * No user-entered model identifiers (AGENTS.md §4): a pinned model must be one the phone's
 * catalog lists for that provider, exactly like the in-app model picker.
 */
async function catalogModel(ctx: Ctx, value: string): Promise<{ provider: string; model: string }> {
  const slash = value.indexOf('/');
  if (slash <= 0) throw invalid(`expected provider/model, got "${value}"`, 'See `pa model list`.');
  const provider = value.slice(0, slash);
  const model = value.slice(slash + 1);
  const providers = ((await ctx.request('models.list', { provider }, 'models.list', { timeoutMs: 90_000 })).payload.providers ?? []) as
    Array<{ id: string; models: Array<{ id: string }>; error?: string }>;
  const entry = providers.find((p) => p.id === provider);
  if (!entry) throw invalid(`provider "${provider}" is not available`, 'Add its key first (`pa provider key set`), or see `pa model list`.');
  if (!entry.models.some((m) => m.id === model)) {
    throw invalid(`"${model}" is not in the ${provider} catalog${entry.error ? ` (${entry.error})` : ''}`, `See \`pa model list --provider ${provider}\`.`);
  }
  return { provider, model };
}

async function agentTools(ctx: Ctx): Promise<void> {
  const a = ctx.args;
  const target = await resolveAgent(ctx, a.need(0, 'agent'));
  const enable = (a.list('enable') ?? []).map(builtinName);
  const disable = (a.list('disable') ?? []).map(builtinName);
  const servers = await listServers(ctx);
  const find = (ref: string) => pick(servers, ref, 'tool', 'pa agent tools <agent>');
  for (const ref of enable) {
    const server = find(ref);
    const tools = [...new Set([...(BUILTIN_TOOLS[server.name]?.tools ?? []), ...(server.allowedTools ?? [])])];
    const reply = (await ctx.request('mcp.attach', { agentId: target.id, serverId: server.id, tools, toolIds: tools }, 'mcp.attached')).payload;
    requireOk(reply, `enable ${server.name}`);
  }
  for (const ref of disable) {
    const server = find(ref);
    const reply = (await ctx.request('mcp.detach', { agentId: target.id, serverId: server.id }, 'mcp.detached')).payload;
    requireOk(reply, `disable ${server.name}`);
  }
  const attached = new Set((((await ctx.request('mcp.listForAgent', { agentId: target.id }, 'mcp.listForAgent_result')).payload.servers ?? []) as Array<{ id: string }>).map((s) => s.id));
  const rows = servers.map((s) => ({ id: s.id, name: s.name, builtin: s.name in BUILTIN_TOOLS, globallyEnabled: s.enabled !== false, attached: attached.has(s.id) }));
  ctx.out.result({ agentId: target.id, tools: rows }, () => {
    ctx.out.line(`Tools for ${ctx.out.bold(target.name)}`);
    ctx.out.table(rows.map((r) => ({ ...r, name: BUILTIN_TOOLS[r.name]?.label ?? r.name })), [['name', 'TOOL'], ['attached', 'ON'], ['globallyEnabled', 'ENABLED IN SETTINGS'], ['builtin', 'BUILT-IN']]);
  });
}

// ------------------------------------------------------------------ models

export async function model(ctx: Ctx, verb = 'list'): Promise<void> {
  if (verb === 'list') {
    const provider = ctx.args.str('provider');
    const providers = ((await ctx.request('models.list', provider ? { provider } : {}, 'models.list', { timeoutMs: 90_000 })).payload.providers ?? []) as
      Array<{ id: string; name: string; models: Array<{ id: string; name: string; free: boolean }>; error?: string }>;
    const rows: Array<Record<string, unknown>> = providers.flatMap((p): Array<Record<string, unknown>> => p.error
      ? [{ provider: p.id, model: `${p.id} (${p.error})`, name: '', free: null }]
      : p.models.map((m) => ({ provider: p.id, model: `${p.id}/${m.id}`, name: m.name, free: m.free })));
    ctx.out.result({ providers }, () => ctx.out.table(rows, [['model', 'MODEL'], ['name', 'NAME'], ['free', 'FREE']]));
  } else if (verb === 'groups' || verb === 'group') {
    const { modelGroups } = await import('./model-groups.ts');
    await modelGroups(ctx, ctx.args.positional.shift() ?? 'show');
  } else throw usage(`unknown command: pa model ${verb}`, 'pa model list [--provider p] | pa model groups show|order|reset');
}

// ------------------------------------------------------------------ providers (write-only keys)

const PROVIDERS = ['opencode', 'kilo', 'gemini', 'nvidia', 'groq', 'openrouter'];

export async function provider(ctx: Ctx, verb = 'list'): Promise<void> {
  const a = ctx.args;
  if (verb === 'list') {
    const providers = ((await ctx.request('keys.status', {}, 'keys.status')).payload.providers ?? []) as Array<{ provider: string; configured: boolean; needsMigration?: boolean }>;
    ctx.out.result({ providers }, () => ctx.out.table(providers.map((p) => ({ ...p, key: p.configured ? 'set' : p.needsMigration ? 're-add needed' : (p.provider === 'kilo' || p.provider === 'opencode') ? 'not needed (free)' : 'not set' })),
      [['provider', 'PROVIDER'], ['key', 'KEY']]));
    return;
  }
  if (verb === 'key') {
    const sub = a.positional.shift();
    if (sub !== 'set') throw usage('pa provider key set <provider> [--from-env VAR | --stdin]', 'Keys are write-only: there is no `key get`.');
    const id = needProvider(a.need(0, 'provider'));
    if (a.positional.length > 1) {
      throw usage('keys are never accepted as command-line arguments (they end up in shell history)', 'Use --from-env VAR, --stdin, or run interactively for a hidden prompt. If you typed a real key, rotate it.');
    }
    const fromEnv = a.str('from-env');
    let value: string;
    if (fromEnv) {
      value = ctx.deps.env[fromEnv] ?? '';
      if (!value) throw invalid(`environment variable ${fromEnv} is empty or not set`);
    } else if (a.bool('stdin')) {
      value = (await ctx.deps.readStdin()).trim();
    } else if (ctx.prompter.interactive) {
      value = await ctx.prompter.secret(`${id} API key (hidden): `);
    } else throw usage('no key given', 'Use --from-env VAR or --stdin (never put keys on the command line).');
    if (!value) throw invalid('empty key');
    ctx.out.info('Confirm on the phone, then the phone validates the key with the provider…');
    const reply = (await ctx.request('secrets.set', { provider: id, value }, 'secrets.set', { timeoutMs: 240_000 })).payload;
    value = '';
    if (reply.ok !== true) {
      const reason = String(reply.reason ?? 'FAILED');
      if (reason === 'DENIED') throw new CliError(EXIT.DENIED, 'declined on the phone (or not answered within 2 minutes)');
      if (reason === 'VALIDATION_FAILED' || reason === 'INVALID_KEY' || reason === 'UNSUPPORTED_PROVIDER') throw new CliError(EXIT.VALIDATION, `key not saved: ${String(reply.message ?? reason)}`);
      throw new CliError(EXIT.RUNTIME, `key not saved: ${String(reply.message ?? reason)}`);
    }
    ctx.out.result({ ok: true, provider: id, saved: true }, () => ctx.out.line(`${ctx.out.ok('✓')} ${id} key validated and stored in Android Keystore (write-only).`));
    return;
  }
  if (verb === 'test') {
    const id = needProvider(a.need(0, 'provider'));
    const reply = (await ctx.request('keys.test', { provider: id }, (f) => f.type === 'keys.tested' && f.payload.provider === id, { timeoutMs: 60_000 })).payload;
    if (reply.ok !== true) throw new CliError(EXIT.VALIDATION, `${id}: ${String(reply.error ?? 'test failed')}`);
    ctx.out.result(reply, () => ctx.out.line(`${ctx.out.ok('✓')} ${id} answered`));
    return;
  }
  if (verb === 'rm' || verb === 'remove') {
    const id = needProvider(a.need(0, 'provider'));
    await ctx.confirm(`Remove the ${id} key from the phone?`);
    ctx.out.info('Confirm on the phone…');
    const reply = (await ctx.request('providers.remove', { provider: id }, 'providers.remove', { timeoutMs: 150_000 })).payload;
    if (reply.ok !== true) throw new CliError(reply.reason === 'DENIED' ? EXIT.DENIED : EXIT.RUNTIME, `not removed: ${String(reply.reason)}`);
    ctx.out.result(reply, () => ctx.out.line(`${ctx.out.ok('✓')} Removed the ${id} key`));
    return;
  }
  throw usage(`unknown command: pa provider ${verb}`, 'pa provider list|key set|test|rm');
}

function needProvider(value: string): string {
  if (!PROVIDERS.includes(value)) throw invalid(`unknown provider "${value}"`, `Providers: ${PROVIDERS.join(', ')}.`);
  return value;
}
