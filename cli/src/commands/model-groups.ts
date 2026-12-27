import {
  MODEL_GROUPS_CONFIG_KEY, MODEL_PROVIDER_IDS, defaultModelGroupsConfig, validateModelGroupsConfig, type ModelGroupId, type ModelGroupsConfig,
} from '../../../shared/validation/model-groups.ts';
import type { Ctx } from '../context.ts';
import { CliError, EXIT, invalid, usage } from '../errors.ts';

const IDS: Record<string, ModelGroupId> = { fast: '@fast', pro: '@reasoning', '@fast': '@fast', '@reasoning': '@reasoning' };

async function load(ctx: Ctx): Promise<{ config: ModelGroupsConfig; revision: number }> {
  const p = (await ctx.request('config.get', { key: MODEL_GROUPS_CONFIG_KEY }, (f) => f.type === 'config.value' && f.payload.key === MODEL_GROUPS_CONFIG_KEY)).payload;
  return { config: validateModelGroupsConfig(JSON.parse(String(p.value))), revision: Number(p.revision ?? 0) };
}

/** Revisioned save through the same shared validator Settings and the runtime use. */
async function save(ctx: Ctx, config: ModelGroupsConfig, revision: number): Promise<number> {
  let canonical: ModelGroupsConfig;
  try { canonical = validateModelGroupsConfig(config); } catch (e) { throw invalid((e as Error).message); }
  const deviceName = ctx.phone().entry?.deviceName ?? 'pa';
  const p = (await ctx.request('config.set', { key: MODEL_GROUPS_CONFIG_KEY, value_json: JSON.stringify(canonical), changed_by: `device:${deviceName}`, expectedRevision: revision },
    (f) => f.type === 'config.set' && f.payload.key === MODEL_GROUPS_CONFIG_KEY)).payload;
  if (p.ok !== true) {
    const code = String((p.error as { code?: string } | undefined)?.code ?? 'FAILED');
    if (code === 'CONFIG_REVISION_CONFLICT') throw new CliError(EXIT.CONFLICT, `model groups changed on the phone (now revision ${String(p.currentRevision)})`, 'Re-run the command to apply it on top of the newer order.');
    throw invalid(`model groups not saved: ${String((p.error as { message?: string } | undefined)?.message ?? code)}`);
  }
  return Number(p.revision);
}

function render(ctx: Ctx, config: ModelGroupsConfig, revision: number): void {
  ctx.out.result({ ...config, revision }, () => {
    ctx.out.line(`Fast ${ctx.out.dim('(@fast)')}      ${config.groups['@fast'].order.join(' → ')}`);
    ctx.out.line(`Pro  ${ctx.out.dim('(@reasoning)')} ${config.groups['@reasoning'].order.join(' → ')}`);
    ctx.out.line(ctx.out.dim(`revision ${revision}`));
  });
}

/** `pa model groups show | order fast|pro p1,p2,… | reset [fast|pro]`. */
export async function modelGroups(ctx: Ctx, verb: string): Promise<void> {
  const a = ctx.args;
  if (verb === 'show') {
    const { config, revision } = await load(ctx);
    render(ctx, config, revision);
  } else if (verb === 'order') {
    const id = IDS[a.need(0, 'fast|pro')];
    if (!id) throw usage('group must be fast or pro');
    const order = (a.positional[1] ?? a.str('providers') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (order.length === 0) throw usage('missing provider order', `Give all of: ${MODEL_PROVIDER_IDS.join(',')}`);
    const { config, revision } = await load(ctx);
    config.groups[id].order = order as ModelGroupsConfig['groups']['@fast']['order'];
    render(ctx, config, await save(ctx, config, revision));
  } else if (verb === 'reset') {
    const which = a.positional[0];
    const ids: ModelGroupId[] = which ? [IDS[which] ?? (() => { throw usage('group must be fast or pro'); })()] : ['@fast', '@reasoning'];
    const { config, revision } = await load(ctx);
    for (const id of ids) config.groups[id] = defaultModelGroupsConfig().groups[id];
    render(ctx, config, await save(ctx, config, revision));
  } else throw usage(`unknown command: pa model groups ${verb}`, 'pa model groups show|order <fast|pro> <p1,p2,…>|reset [fast|pro]');
}
