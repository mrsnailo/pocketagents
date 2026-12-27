import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, openSync, readSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import type { Ctx } from '../context.ts';
import { CliError, EXIT, invalid, usage } from '../errors.ts';
import { listProjects, pick } from './resolve.ts';

/**
 * `pa workspace export|import|undo|status` (docs/workspace-backup-spec.md "`pa` commands").
 * The phone builds and checks the backup; this computer only moves the file through the
 * phone's staging folder in chunks. A passphrase goes to the phone over the pinned TLS
 * session and is never written to disk; key plaintext never comes back.
 */

/** Raw bytes per frame; matches the phone (runtime/src/bridge/workspace-backup.ts). */
const CHUNK_BYTES = 512 * 1024;
const MAX_BACKUP_BYTES = 4 * 1024 * 1024 * 1024;
const LONG_MS = 30 * 60_000;

export const SECTIONS = ['agents', 'settings', 'providers', 'skills', 'mcp', 'budgets', 'projects', 'schedules', 'chats', 'memory', 'appPrefs', 'keys'] as const;
const DEFAULT_ON = new Set(['agents', 'settings', 'providers', 'skills', 'mcp', 'budgets', 'projects', 'schedules', 'appPrefs']);
const ALIASES: Record<string, string> = { 'model-groups': 'settings', models: 'settings', prefs: 'appPrefs', 'app-prefs': 'appPrefs', secrets: 'keys', notes: 'memory', chat: 'chats' };

function sectionList(values: string[] | undefined, flag: string): string[] {
  return (values ?? []).map((v) => {
    const s = ALIASES[v] ?? v;
    if (!(SECTIONS as readonly string[]).includes(s)) throw usage(`--${flag}: unknown section "${v}"`, `Sections: ${SECTIONS.join(', ')}.`);
    return s;
  });
}

function mb(bytes: number): string { return `${(bytes / 1048576).toFixed(bytes < 1048576 ? 2 : 1)} MB`; }

const REASONS: Record<string, number> = {
  PASSPHRASE_MISMATCH: EXIT.VALIDATION, PASSPHRASE_REQUIRED: EXIT.VALIDATION, WEAK_PASSPHRASE: EXIT.VALIDATION,
  RUN_ACTIVE: EXIT.CONFLICT, BUSY: EXIT.CONFLICT, NO_UNDO: EXIT.CONFLICT, DISK_FULL: EXIT.RUNTIME, INTERNAL: EXIT.RUNTIME,
  ROLLBACK_INCOMPLETE: EXIT.PARTIAL, FORBIDDEN: EXIT.DENIED,
};

function failure(what: string, p: Record<string, unknown>, hint?: string): CliError {
  const reason = String(p.reason ?? 'UNKNOWN');
  const code = (REASONS[reason] ?? EXIT.VALIDATION) as CliError['exitCode'];
  return new CliError(code, `${what}: ${String(p.message ?? reason)}`, hint);
}

/** Passphrase from PA_BACKUP_PASSPHRASE, else the terminal (twice when creating one). Never echoed or saved. */
async function passphrase(ctx: Ctx, confirmTwice: boolean): Promise<string> {
  const fromEnv = ctx.deps.env.PA_BACKUP_PASSPHRASE;
  if (fromEnv) return fromEnv;
  if (!ctx.prompter.interactive) throw usage('a passphrase is needed', 'Run in a terminal, or set PA_BACKUP_PASSPHRASE for scripts.');
  const first = await ctx.prompter.secret('Backup passphrase: ');
  if (confirmTwice) {
    if ([...first].length < 10) throw invalid('the passphrase needs at least 10 characters');
    const again = await ctx.prompter.secret('Type it again: ');
    if (again !== first) throw invalid('the two passphrases differ');
  }
  return first;
}

function progressPrinter(ctx: Ctx, type: string): () => void {
  if (ctx.out.json) return () => {};
  let last = 0;
  let off: (() => void) | undefined;
  void ctx.gateway().then((client) => {
    off = client.on((frame) => {
      if (frame.type !== type || Date.now() - last < 2_000) return;
      last = Date.now();
      const p = frame.payload as { phase?: string; done?: number; total?: number };
      ctx.out.info(`  ${p.phase ?? 'working'}${p.total ? ` ${p.done ?? 0}/${p.total} files` : '…'}`);
    });
  });
  return () => off?.();
}

/** `pa workspace export [file] [--include a,b] [--exclude c] [--project p,q] [--agent a,b] [--with-keys] [--force]` */
export async function exportWorkspace(ctx: Ctx): Promise<void> {
  const sections = new Set(DEFAULT_ON);
  for (const s of sectionList(ctx.args.list('include'), 'include')) sections.add(s);
  for (const s of sectionList(ctx.args.list('exclude'), 'exclude')) sections.delete(s);
  const withKeys = ctx.args.bool('with-keys') || sections.has('keys');
  sections.delete('keys');
  // Android preferences live in the app; a computer cannot read them.
  sections.delete('appPrefs');

  let projectIds: string[] | undefined;
  const projectNames = ctx.args.list('project');
  if (projectNames) {
    const projects = await listProjects(ctx);
    projectIds = projectNames.map((n) => pick(projects, n, 'project', 'pa project list').id);
  }
  let agentIds: string[] | undefined;
  const agentNames = ctx.args.list('agent');
  if (agentNames) {
    const listed = (await ctx.request('agents.list', {}, 'agents.list')).payload;
    const agents = ((listed.agents ?? []) as Array<{ id: string; name: string }>);
    agentIds = agentNames.map((n) => pick(agents, n, 'agent', 'pa agent list').id);
  }

  const out = resolve(ctx.args.positional[0] ?? `pocketagents-backup-${new Date().toISOString().slice(0, 10)}.zip`);
  if (existsSync(out) && !ctx.args.bool('force')) throw new CliError(EXIT.CONFLICT, `${out} already exists`, 'Pick another file name, or add --force to replace it.');
  const secret = withKeys ? await passphrase(ctx, true) : undefined;
  if (withKeys && !ctx.out.json) ctx.out.warn('Anyone with this file and passphrase can use your keys.');

  ctx.out.info(`Building the backup on the phone (${[...sections].join(', ')}${withKeys ? ', keys' : ''})…`);
  const stop = progressPrinter(ctx, 'workspace.export.progress');
  let exported: Record<string, unknown>;
  try {
    exported = (await ctx.request(withKeys ? 'workspace.export.keys' : 'workspace.export',
      { sections: [...sections], ...(projectIds ? { projectIds } : {}), ...(agentIds ? { agentIds } : {}), ...(withKeys ? { withKeys: true, passphrase: secret } : {}) },
      'workspace.exported', { timeoutMs: LONG_MS })).payload;
  } finally {
    stop();
  }
  if (exported.ok !== true) throw failure('export failed', exported);
  const stagingId = String(exported.stagingId);
  const total = Number(exported.bytes);
  if (!Number.isSafeInteger(total) || total <= 0 || total > MAX_BACKUP_BYTES) throw new CliError(EXIT.RUNTIME, 'the phone reported an impossible backup size');

  // Download to a temporary name, check the phone's SHA-256, then move into place.
  const partial = `${out}.partial`;
  rmSync(partial, { force: true });
  const fd = openSync(partial, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  const hash = createHash('sha256');
  let offset = 0;
  let lastReport = Date.now();
  try {
    while (offset < total) {
      const p = (await ctx.request('workspace.staging.get', { stagingId, offset, length: CHUNK_BYTES }, 'workspace.staging.get', { timeoutMs: 120_000 })).payload;
      if (p.ok !== true) throw failure('download failed', p);
      const data = Buffer.from(String(p.data ?? ''), 'base64').subarray(0, total - offset);
      if (data.length === 0) break;
      writeSync(fd, data, 0, data.length, offset);
      hash.update(data);
      offset += data.length;
      if (!ctx.out.json && Date.now() - lastReport > 2_000) { ctx.out.info(`  ${mb(offset)} of ${mb(total)}`); lastReport = Date.now(); }
      if (p.eof === true) break;
    }
  } catch (error) {
    closeSync(fd);
    rmSync(partial, { force: true });
    throw error;
  }
  closeSync(fd);
  if (offset !== total || hash.digest('hex') !== exported.sha256) {
    rmSync(partial, { force: true });
    throw new CliError(EXIT.RUNTIME, 'the downloaded backup does not match the phone\'s checksum', 'Nothing was saved. Try again.');
  }
  renameSync(partial, out);
  await ctx.request('workspace.backup.cancel', { stagingId }, 'workspace.backup.cancelled').catch(() => undefined);

  ctx.out.result({ ok: true, file: out, bytes: total, sha256: exported.sha256, sections: exported.sections, keys: withKeys, warnings: exported.warnings ?? [] }, () => {
    ctx.out.line(`${ctx.out.ok('✓')} Saved ${mb(total)} to ${out}`);
    const counts = Object.entries((exported.sections ?? {}) as Record<string, { count: number }>).map(([k, v]) => `${k} ${v.count}`).join(' · ');
    if (counts) ctx.out.line(`  ${counts}`);
    if (withKeys) ctx.out.line('  Keys are encrypted with your passphrase. Keep the passphrase somewhere safe; it cannot be recovered.');
    else ctx.out.line('  No keys are in the file; it is safe to share.');
    for (const w of (exported.warnings ?? []) as string[]) ctx.out.warn(w);
  });
}

async function upload(ctx: Ctx, file: string): Promise<string> {
  const size = statSync(file).size;
  if (size === 0 || size > MAX_BACKUP_BYTES) throw invalid(`${basename(file)} is ${mb(size)}; a backup is 1 byte to 4 GB`);
  const fd = openSync(file, constants.O_RDONLY);
  let stagingId: string | undefined;
  let lastReport = Date.now();
  try {
    if (!fstatSync(fd).isFile()) throw invalid(`${file} is not a file`);
    const buf = Buffer.alloc(CHUNK_BYTES);
    for (let offset = 0; offset < size;) {
      const n = readSync(fd, buf, 0, CHUNK_BYTES, offset);
      if (n === 0) break;
      const p = (await ctx.request('workspace.staging.put', { ...(stagingId ? { stagingId } : {}), offset, data: buf.subarray(0, n).toString('base64') }, 'workspace.staging.put', { timeoutMs: 120_000 })).payload;
      if (p.ok !== true) throw failure('upload failed', p, 'Nothing was imported.');
      stagingId = String(p.stagingId);
      offset += n;
      if (!ctx.out.json && Date.now() - lastReport > 2_000) { ctx.out.info(`  sent ${mb(offset)} of ${mb(size)}`); lastReport = Date.now(); }
    }
  } catch (error) {
    if (stagingId) await ctx.request('workspace.backup.cancel', { stagingId }, 'workspace.backup.cancelled').catch(() => undefined);
    throw error;
  } finally {
    closeSync(fd);
  }
  return stagingId!;
}

interface Preview {
  format: { appVersion: string; createdAt: string };
  sections: Record<string, { count: number; bytes?: number }>;
  agents: Array<{ name: string; clash: boolean }>;
  projects: Array<{ name: string; clash: boolean; files: number; bytes: number }>;
  keys: { present: boolean; count: number };
  totalBytes: number;
  warnings: Array<{ code: string; message: string }>;
}

function printPreview(ctx: Ctx, file: string, preview: Preview): void {
  ctx.out.line(`${ctx.out.bold(basename(file))} — made by PocketAgents ${preview.format.appVersion} on ${preview.format.createdAt.slice(0, 16).replace('T', ' ')} · ${mb(preview.totalBytes)} unpacked`);
  for (const [name, info] of Object.entries(preview.sections)) {
    ctx.out.line(`  ${name.padEnd(10)} ${String(info.count).padStart(5)}${info.bytes ? `  (${mb(info.bytes)})` : ''}`);
  }
  for (const w of preview.warnings) ctx.out.line(`  ! ${w.message}`);
}

/** `pa workspace import <file> [--merge|--replace] [--only a,b] [--into project] [--use-settings] [--skip-keys] [--dry-run] [--yes]` */
export async function importWorkspace(ctx: Ctx): Promise<void> {
  const file = resolve(ctx.args.need(0, 'file'));
  if (!existsSync(file)) throw usage(`${file} does not exist`);
  if (ctx.args.bool('merge') && ctx.args.bool('replace')) throw usage('pick one of --merge and --replace');
  const mode = ctx.args.bool('replace') ? 'replace' : 'merge';
  const only = ctx.args.list('only') ? sectionList(ctx.args.list('only'), 'only') : undefined;
  let targetProjectId: string | undefined;
  const into = ctx.args.str('into');
  if (into) targetProjectId = pick(await listProjects(ctx), into, 'project', 'pa project list').id;

  ctx.out.info(`Sending ${basename(file)} to the phone…`);
  const stagingId = await upload(ctx, file);
  const discard = () => ctx.request('workspace.backup.cancel', { stagingId }, 'workspace.backup.cancelled').catch(() => undefined);
  const inspected = (await ctx.request('workspace.import.inspect', { stagingId }, 'workspace.import.inspected', { timeoutMs: LONG_MS })).payload;
  if (inspected.ok !== true) { await discard(); throw failure('the phone rejected this backup', inspected, 'Nothing was imported.'); }
  const preview = inspected.preview as Preview;

  if (ctx.args.bool('dry-run')) {
    await discard();
    ctx.out.result({ ok: true, dryRun: true, mode, preview }, () => printPreview(ctx, file, preview));
    return;
  }
  if (!ctx.out.json) printPreview(ctx, file, preview);
  if (mode === 'replace') {
    try {
      await ctx.confirm('Replace all agents, projects and settings on the phone? A backup of the current workspace is kept for 7 days.');
    } catch (error) {
      await discard();
      throw error;
    }
  }
  const wantKeys = preview.keys.present && !ctx.args.bool('skip-keys') && (!only || only.includes('keys'));
  let secret: string | undefined;
  if (wantKeys) {
    try { secret = await passphrase(ctx, false); } catch (error) { await discard(); throw new CliError(EXIT.USAGE, (error as Error).message, 'Or add --skip-keys to import everything except the keys.'); }
  }
  ctx.out.info(mode === 'replace' ? 'Replacing the workspace on the phone…' : 'Merging into the workspace on the phone…');
  const stop = progressPrinter(ctx, 'workspace.import.progress');
  let applied: Record<string, unknown>;
  try {
    applied = (await ctx.request(wantKeys ? 'workspace.import.apply.keys' : 'workspace.import.apply', {
      stagingId, mode, ...(only ? { sections: only } : {}), ...(targetProjectId ? { targetProjectId } : {}),
      useBackupSettings: ctx.args.bool('use-settings'), ...(wantKeys ? { passphrase: secret } : { skipKeys: true }),
    }, 'workspace.import.applied', { timeoutMs: LONG_MS })).payload;
  } finally {
    stop();
  }
  if (applied.ok !== true) {
    const hint = applied.reason === 'PASSPHRASE_MISMATCH' ? 'Nothing was imported. Try again, or add --skip-keys to import everything except the keys.' : 'Nothing was changed on the phone.';
    if (applied.reason !== 'PASSPHRASE_MISMATCH') await discard();
    throw failure('import failed', applied, hint);
  }
  const summary = applied.summary as { added: Record<string, number>; renamed: Array<{ kind: string; from: string; to: string }>; review: { skills: Array<{ name: string }>; mcp: Array<{ name: string }> }; pausedSchedules: number; warnings: string[]; todo: string[] };
  const keys = applied.keys as { providers: string[]; runtime: string[] };
  ctx.out.result({ ok: true, mode, summary, keys, undo: applied.undo ?? null }, () => {
    const added = Object.entries(summary.added).map(([k, n]) => `${k} ${n}`).join(' · ');
    ctx.out.line(`${ctx.out.ok('✓')} ${mode === 'replace' ? 'Replaced the workspace' : 'Imported'}${added ? `: ${added}` : ''}`);
    for (const r of summary.renamed) ctx.out.line(`  ${r.kind} "${r.from}" was added as "${r.to}"`);
    if (keys.providers.length || keys.runtime.length) ctx.out.line(`  Keys imported: ${[...keys.providers, ...keys.runtime].join(', ')}`);
    if (summary.review.skills.length || summary.review.mcp.length) {
      ctx.out.line(`  Review before enabling (they arrived turned off): ${[...summary.review.skills, ...summary.review.mcp].map((x) => x.name).join(', ')}`);
    }
    if (summary.pausedSchedules) ctx.out.line(`  ${summary.pausedSchedules} schedule${summary.pausedSchedules === 1 ? '' : 's'} arrived paused: \`pa schedule list\`.`);
    if (summary.todo.includes('git_sign_in')) ctx.out.line('  Sign in to GitHub again on the phone (Settings › Accounts).');
    if (applied.undo) ctx.out.line(`  Changed your mind? \`pa workspace undo\` until ${new Date(Number((applied.undo as { expiresAt: number }).expiresAt)).toISOString().slice(0, 10)}.`);
    for (const w of summary.warnings) ctx.out.warn(w);
  });
}

export async function undoWorkspace(ctx: Ctx): Promise<void> {
  const status = (await ctx.request('workspace.backup.status', {}, 'workspace.backup.status')).payload;
  const undo = status.undo as { createdAt: number; expiresAt: number } | null;
  if (!undo) throw new CliError(EXIT.CONFLICT, 'there is no restore to undo', 'Undo is kept for 7 days after "Replace everything".');
  await ctx.confirm(`Put back the workspace from before the restore on ${new Date(undo.createdAt).toISOString().slice(0, 16).replace('T', ' ')}?`);
  const done = (await ctx.request('workspace.backup.undo', {}, 'workspace.backup.undone', { timeoutMs: LONG_MS })).payload;
  if (done.ok !== true) throw failure('undo failed', done);
  ctx.out.result({ ok: true }, () => ctx.out.line(`${ctx.out.ok('✓')} The earlier workspace is back.`));
}

export async function workspace(ctx: Ctx, verb: string | undefined): Promise<void> {
  switch (verb) {
    case 'export': return exportWorkspace(ctx);
    case 'import': return importWorkspace(ctx);
    case 'undo': return undoWorkspace(ctx);
    case 'status': {
      const p = (await ctx.request('workspace.backup.status', {}, 'workspace.backup.status')).payload;
      const undo = p.undo as { expiresAt: number } | null;
      ctx.out.result({ ok: true, undo }, () => ctx.out.line(undo ? `Undo restore available until ${new Date(undo.expiresAt).toISOString().slice(0, 10)}.` : 'No restore to undo.'));
      return;
    }
    default:
      throw usage('pa workspace export [file] | import <file> | undo | status', 'Run `pa help`.');
  }
}

