import { execFileSync } from 'node:child_process';
import { closeSync, constants, existsSync, fstatSync, ftruncateSync, mkdirSync, openSync, readSync, readdirSync, lstatSync, realpathSync, statSync, writeSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Ctx } from '../context.ts';
import { CliError, EXIT, invalid, usage } from '../errors.ts';
import { listProjects, pick } from './resolve.ts';
import { IMPORT_CHUNK_BYTES, IMPORT_DEFAULT_MAX_TOTAL_BYTES, IMPORT_EXCLUDES, IMPORT_MAX_FILES, IMPORT_MAX_FILE_BYTES, importExcludeMatcher } from '../../../shared/validation/import-rules.ts';

// Limits and excludes are shared with the phone's own import (shared/protocol/import-rules.json).
const CHUNK_BYTES = IMPORT_CHUNK_BYTES;
const MAX_FILE_BYTES = IMPORT_MAX_FILE_BYTES;
const MAX_FILES = IMPORT_MAX_FILES;
const DEFAULT_MAX_MB = IMPORT_DEFAULT_MAX_TOTAL_BYTES / 1048576;
const DEFAULT_EXCLUDES = IMPORT_EXCLUDES;
/** Characters of a single document the phone puts into every prompt. */
const PROMPT_DOCUMENT_CHARS = 60_000;

interface LocalFile { abs: string; rel: string; size: number }

const matcher = importExcludeMatcher;

function walk(root: string, excluded: (rel: string) => boolean): { files: LocalFile[]; skipped: string[] } {
  const files: LocalFile[] = [];
  const skipped: string[] = [];
  const stack = [''];
  while (stack.length) {
    const dir = stack.pop()!;
    for (const name of readdirSync(join(root, dir)).sort()) {
      const rel = dir ? `${dir}/${name}` : name;
      if (excluded(rel)) { skipped.push(rel); continue; }
      const abs = join(root, rel);
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) { skipped.push(`${rel} (symlink)`); continue; }
      if (st.isDirectory()) { stack.push(rel); continue; }
      if (!st.isFile()) continue;
      if (st.size > MAX_FILE_BYTES) throw invalid(`${rel} is ${(st.size / 1048576).toFixed(1)} MB; files are at most 50 MB`, 'Exclude it with --exclude.');
      files.push({ abs, rel, size: st.size });
      if (files.length > MAX_FILES) throw invalid(`more than ${MAX_FILES} files`, 'Exclude build output or dependencies with --exclude.');
    }
  }
  return { files: files.sort((a, b) => (a.rel < b.rel ? -1 : 1)), skipped };
}

function mb(bytes: number): string { return `${(bytes / 1048576).toFixed(bytes < 1048576 ? 2 : 1)} MB`; }

async function upload(ctx: Ctx, projectId: string, file: LocalFile): Promise<void> {
  const fd = openSync(file.abs, 'r');
  try {
    let offset = 0;
    const buf = Buffer.alloc(CHUNK_BYTES);
    do {
      const n = readSync(fd, buf, 0, CHUNK_BYTES, offset);
      const p = (await ctx.request('projects.files.put', { projectId, path: file.rel, offset, data: buf.subarray(0, n).toString('base64') }, 'projects.files.put')).payload;
      if (p.ok !== true) throw new CliError(EXIT.VALIDATION, `${file.rel}: ${String(p.message ?? p.reason)}`);
      offset += n;
      if (n === 0) break;
    } while (offset < file.size);
  } finally {
    closeSync(fd);
  }
}

/**
 * The https form of a git remote URL, without credentials, or null when it has no https
 * equivalent (local paths, file://, unknown schemes). `git@host:o/r.git` and
 * `ssh://git@host[:port]/o/r.git` become `https://host/o/r.git`; userinfo is dropped.
 */
export function httpsRemoteUrl(raw: string): string | null {
  const value = raw.trim();
  if (!value || /\s/.test(value)) return null;
  const scp = /^(?:[^@/\s]+@)?([A-Za-z0-9.-]+):(?!\/)(.+)$/.exec(value);
  let url: URL;
  try {
    if (scp && scp[1].includes(".") && !/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) url = new URL(`https://${scp[1]}/${scp[2].replace(/^\/+/, '')}`);
    else url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol === 'ssh:' || url.protocol === 'git+ssh:' || url.protocol === 'git:' || url.protocol === 'http:') {
    url = new URL(`https://${url.hostname}${url.pathname}`);
  }
  if (url.protocol !== 'https:' || !url.hostname || url.pathname.length <= 1) return null;
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  return url.toString();
}

/**
 * `origin` of a folder that is itself a git repository's top level, as an https URL without
 * credentials (see httpsRemoteUrl). Null when git is missing, the folder is not a repository
 * root, there is no origin, or it has no https form.
 */
export function folderOrigin(folder: string): { url: string } | { url: null; raw?: string } {
  const git = (args: string[]) => execFileSync('git', ['-C', folder, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 }).trim();
  try {
    if (realpathSync(git(['rev-parse', '--show-toplevel'])) !== realpathSync(folder)) return { url: null };
    const raw = git(['config', '--get', 'remote.origin.url']);
    const url = httpsRemoteUrl(raw);
    // Never echo a raw URL that might carry credentials.
    return url ? { url } : { url: null, raw: raw.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, '$1') };
  } catch {
    return { url: null };
  }
}

/**
 * `pa project import <folder|file> [--name N] [--exclude a,b] [--message M] [--max-size MB] [--switch]`.
 * A folder becomes a git_repo project whose files are one local commit (agents read them with
 * the git tools; nothing is pushed anywhere). When the folder is a git repository with an
 * `origin`, its https URL (credentials removed) becomes the project's origin on the phone.
 * A single file becomes a single_file project whose text is part of every prompt in that project.
 */
export async function importProject(ctx: Ctx): Promise<void> {
  const source = resolve(ctx.args.need(0, 'folder or file'));
  if (!existsSync(source)) throw usage(`${source} does not exist`);
  const st = statSync(source);
  const single = st.isFile();
  const name = ctx.args.str('name') ?? (single ? basename(source, extname(source)) : basename(source));
  if (!name.trim()) throw usage('give the project a name with --name');
  const existing = await listProjects(ctx);
  if (existing.some((p) => p.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
    throw new CliError(EXIT.CONFLICT, `a project named "${name}" already exists`, 'Pick another name with --name.');
  }

  let files: LocalFile[];
  let skipped: string[] = [];
  if (single) {
    if (st.size > MAX_FILE_BYTES) throw invalid(`${basename(source)} is larger than 50 MB`);
    files = [{ abs: source, rel: basename(source), size: st.size }];
  } else {
    const excluded = matcher([...DEFAULT_EXCLUDES, ...(ctx.args.list('exclude') ?? [])]);
    ({ files, skipped } = walk(source, excluded));
    if (files.length === 0) throw invalid(`no files to import in ${source}`);
  }
  const total = files.reduce((s, f) => s + f.size, 0);
  const maxMb = ctx.args.num('max-size') ?? DEFAULT_MAX_MB;
  if (total > maxMb * 1048576) throw invalid(`${mb(total)} is more than the ${maxMb} MB limit`, 'Exclude large folders with --exclude, or raise it with --max-size <MB>.');

  const type = single ? 'single_file' : 'git_repo';
  const origin = single ? { url: null } : folderOrigin(source);
  ctx.out.info(`Importing ${files.length} file${files.length === 1 ? '' : 's'} (${mb(total)}) as ${type} project "${name}"…`);
  if (skipped.length) ctx.out.info(`Skipped ${skipped.length}: ${skipped.slice(0, 6).join(', ')}${skipped.length > 6 ? ', …' : ''}`);

  const created = (await ctx.request('projects.create', { name, type }, 'projects.created', { timeoutMs: 120_000 })).payload;
  if (created.ok !== true) throw new CliError(EXIT.VALIDATION, `project create failed: ${String(created.reason ?? 'unknown')}`);
  const project = created.project as { id: string; name: string };

  let sent = 0;
  let lastReport = Date.now();
  for (const [i, file] of files.entries()) {
    try {
      await upload(ctx, project.id, file);
    } catch (error) {
      throw new CliError(EXIT.PARTIAL, `import stopped after ${i} of ${files.length} files: ${error instanceof Error ? error.message : String(error)}`,
        `Project "${name}" exists with the files sent so far (not committed). Fix the cause and import again under another --name.`);
    }
    sent += file.size;
    if (!ctx.out.json && Date.now() - lastReport > 2_000) { ctx.out.info(`  ${i + 1}/${files.length} files · ${mb(sent)}`); lastReport = Date.now(); }
  }

  const finish = (await ctx.request('projects.import.finish', single
    ? { projectId: project.id, contextPath: files[0].rel }
    : { projectId: project.id, message: ctx.args.str('message') ?? `Import ${basename(source)} from ${ctx.computerName}`, ...(origin.url ? { remoteUrl: origin.url } : {}) },
  'projects.import.finished', { timeoutMs: 300_000 })).payload;
  if (finish.ok !== true) throw new CliError(EXIT.PARTIAL, `files uploaded but the import was not finished: ${String(finish.message ?? finish.reason)}`);

  if (ctx.args.bool('switch')) {
    const sw = (await ctx.request('projects.switch', { projectId: project.id }, 'projects.switched')).payload;
    if (sw.ok !== true) throw new CliError(EXIT.RUNTIME, `imported, but switching failed: ${String(sw.reason)}`);
  }
  const truncated = single && total > PROMPT_DOCUMENT_CHARS;
  const remote = (finish.remote as { url?: string } | undefined)?.url ?? null;
  const remoteError = typeof finish.remoteError === 'string' ? finish.remoteError : null;
  ctx.out.result({ ok: true, project: { id: project.id, name, type }, files: files.length, bytes: total, skipped, commit: finish.commit ?? null, origin: remote, ...(remoteError ? { originError: remoteError } : {}), switched: ctx.args.bool('switch') }, () => {
    ctx.out.line(`${ctx.out.ok('✓')} Imported ${files.length} file${files.length === 1 ? '' : 's'} (${mb(total)}) into ${name} (${type}${finish.commit ? `, commit ${String(finish.commit).slice(0, 7)}` : ''})`);
    if (single) ctx.out.line(`  Agents in this project get ${basename(source)} in every prompt${truncated ? ` (first ${PROMPT_DOCUMENT_CHARS.toLocaleString()} characters)` : ''}.`);
    else ctx.out.line('  Agents in this project read these files with their git tools. Nothing was pushed anywhere.');
    if (remote) ctx.out.line(`  Origin: ${remote} (only this URL was sent; branches and history stay on this computer).`);
    else if (remoteError) ctx.out.line(`  Origin ${origin.url} was not set on the phone: ${remoteError}`);
    else if ('raw' in origin && origin.raw) ctx.out.line(`  Origin ${origin.raw} has no https form, so it was not set; an agent can add one with git_remote_set.`);
    if (!ctx.args.bool('switch')) ctx.out.line(`  Use it: ${ctx.out.bold(`pa project switch "${name}"`)}`);
  });
}

/**
 * Where an exported file goes, or an error. The phone is not trusted: the same path rules as
 * the phone's own (relative, no empty/./.. segments, nothing under .git, no drive letters or
 * backslashes), the result must stay inside [out], and no existing symlink may be on the way.
 */
function exportDestination(out: string, phonePath: unknown): string {
  const bad = () => new CliError(EXIT.RUNTIME, `the phone sent an unsafe path: ${String(phonePath)}`, 'Nothing outside the export folder was written. Do not trust this phone connection.');
  if (typeof phonePath !== 'string' || !phonePath || phonePath.length > 1024 || phonePath.includes('\0') || phonePath.includes('\\') || phonePath.startsWith('/') || /^[A-Za-z]:/.test(phonePath)) throw bad();
  const segments = phonePath.split('/');
  // Trailing dots/spaces are stripped by Windows (`.git.` would become `.git`).
  if (segments.some((s) => s === '' || s === '.' || s === '..' || s.toLowerCase() === '.git' || s.includes(':') || /[. ]$/.test(s))) throw bad();
  const dest = resolve(out, ...segments);
  const rel = relative(out, dest);
  if (!dest.startsWith(out + sep) || isAbsolute(rel) || rel.startsWith('..')) throw bad();
  let cursor = out;
  for (const s of segments) {
    cursor = join(cursor, s);
    if (existsSync(cursor) && lstatSync(cursor).isSymbolicLink()) {
      throw new CliError(EXIT.CONFLICT, `${cursor} is a symbolic link; refusing to write through it`, 'Export into an empty folder.');
    }
  }
  return dest;
}

/** `pa project export <project> [dir] [--force]`: every file of the project, written under dir (default ./<name>). */
export async function exportProject(ctx: Ctx): Promise<void> {
  const target = pick(await listProjects(ctx), ctx.args.need(0, 'project'), 'project', 'pa project list');
  const out = resolve(ctx.args.positional[1] ?? target.name.replace(/[\\/:*?"<>|]/g, '_'));
  if (existsSync(out) && readdirSync(out).length > 0 && !ctx.args.bool('force')) {
    throw new CliError(EXIT.CONFLICT, `${out} is not empty`, 'Pick an empty folder, or add --force to write into it (existing files with the same names are replaced).');
  }
  // Paged listing: one reply stays under the gateway frame limit.
  const files: Array<{ path: string; size: number }> = [];
  let listed: Record<string, unknown> = {};
  let cursor: number | null = 0;
  while (cursor !== null) {
    listed = (await ctx.request('projects.files.list', { projectId: target.id, cursor }, 'projects.files.list')).payload;
    if (listed.ok !== true) throw new CliError(EXIT.VALIDATION, `cannot list ${target.name}: ${String(listed.message ?? listed.reason)}`);
    files.push(...((listed.files ?? []) as Array<{ path: string; size: number }>));
    if (files.length > MAX_FILES) throw new CliError(EXIT.RUNTIME, `the phone listed more than ${MAX_FILES} files`, 'Nothing was written.');
    const next = listed.nextCursor;
    cursor = typeof next === 'number' && next > cursor ? next : null;
  }
  const outReal = resolve(out);
  mkdirSync(outReal, { recursive: true });
  let bytes = 0;
  for (const f of files) {
    const dest = exportDestination(outReal, f.path);
    const expected = Math.min(Number(f.size) || 0, MAX_FILE_BYTES);
    mkdirSync(dirname(dest), { recursive: true });
    exportDestination(outReal, f.path); // parents may not have been created as links meanwhile
    const fd = openSync(dest, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o644);
    try {
      // Checked before truncating, so a hard link in the target folder is never emptied.
      const st = fstatSync(fd);
      if (!st.isFile() || st.nlink > 1) throw new CliError(EXIT.CONFLICT, `${dest} is not a plain file (hard link?); refusing to overwrite it`, 'Export into an empty folder.');
      ftruncateSync(fd, 0);
      let offset = 0;
      while (offset < expected) {
        const p = (await ctx.request('projects.files.get', { projectId: target.id, path: f.path, offset, length: CHUNK_BYTES }, 'projects.files.get')).payload;
        if (p.ok !== true) throw new CliError(EXIT.PARTIAL, `${f.path}: ${String(p.message ?? p.reason)}`, `Exported ${bytes} bytes so far into ${out}.`);
        const data = Buffer.from(String(p.data ?? ''), 'base64').subarray(0, expected - offset);
        if (data.length === 0) break;
        writeSync(fd, data, 0, data.length, offset);
        offset += data.length;
        bytes += data.length;
        if (p.eof === true) break;
      }
    } finally {
      closeSync(fd);
    }
  }
  ctx.out.result({ ok: true, project: { id: target.id, name: target.name, type: listed.type }, dir: out, files: files.length, bytes, truncated: listed.truncated === true, contextPath: listed.contextPath ?? null }, () => {
    ctx.out.line(`${ctx.out.ok('✓')} Exported ${files.length} file${files.length === 1 ? '' : 's'} (${mb(bytes)}) from ${target.name} to ${out}`);
    if (files.length === 0 && listed.type === 'notes_only') ctx.out.line('  notes_only projects keep their notes in Memory: `pa memory list`.');
    if (listed.truncated === true) ctx.out.warn('The project has more than 20 000 files; only the first 20 000 were written.');
  });
}
