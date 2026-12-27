/**
 * Bounded diffs for agents (git_diff / git_show) and the app's Changes view
 * (docs/git-integration-design.md §7: "diff stat + capped hunks, never raw multi-MB output").
 *
 * Every invocation passes `--no-ext-diff --no-textconv --no-color`: a repository's
 * `.gitattributes` cannot make git run an external diff driver or textconv filter.
 */
import { open, lstat } from 'node:fs/promises';
import { resolveContainedPath, pathTouchesGitDir } from '../adapters/toolhost/security.js';
import type { GitRunner } from './runner.js';
import { describeGitFailure, GitCommandError } from './runner.js';

export const DIFF_SAFETY_ARGS: readonly string[] = ['--no-ext-diff', '--no-textconv', '--no-color'];

/** What to compare. */
export type DiffSpec =
  /** Working tree vs index (what `git add` would stage). */
  | { kind: 'unstaged' }
  /** Index vs HEAD (what the next commit contains). */
  | { kind: 'staged' }
  /** Working tree (staged + unstaged) vs a commit. */
  | { kind: 'worktree'; against: string }
  /** Commits on `to` since it forked from `from` (`from...to`). */
  | { kind: 'range'; from: string; to: string };

export type DiffStatus = 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | 'U' | '?';

export interface DiffFileStat {
  path: string;
  oldPath?: string;
  status: DiffStatus;
  /** Null for binary files. */
  additions: number | null;
  deletions: number | null;
  binary: boolean;
}

export interface DiffSummary {
  files: DiffFileStat[];
  additions: number;
  deletions: number;
  /** More files changed than were listed. */
  truncated: boolean;
}

export interface FilePatch {
  path: string;
  /** Unified diff text for this file (header + hunks), possibly cut. */
  patch: string;
  binary: boolean;
  truncated: boolean;
}

export const MAX_DIFF_FILES = 500;
export const DEFAULT_FILE_PATCH_BYTES = 200 * 1024;
const MAX_PATCH_LINES = 4000;
const REF = /^(?!-)(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._/@{}^~+-]{1,200}$/;

/** Throw unless `ref` is a plain revision expression (no options, ranges, pathspecs or spaces). */
export function assertSafeRef(ref: string, label = 'ref'): string {
  if (typeof ref !== 'string' || !REF.test(ref) || ref.includes('@{-')) {
    throw new Error(`INVALID_ARGUMENT: ${label} '${String(ref).slice(0, 80)}' is not a valid revision`);
  }
  return ref;
}

/** Resolve a revision to a commit id, or throw REF_NOT_FOUND. */
export async function resolveCommit(runner: GitRunner, root: string, ref: string, signal?: AbortSignal): Promise<string> {
  assertSafeRef(ref);
  const result = await runner.run(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { root, signal, timeoutMs: 15_000 });
  if (result.code !== 0) throw new Error(`REF_NOT_FOUND: '${ref}' does not name a commit`);
  return result.stdout.trim();
}

function specArgs(spec: DiffSpec): string[] {
  switch (spec.kind) {
    case 'unstaged':
      return [];
    case 'staged':
      return ['--cached'];
    case 'worktree':
      return [assertSafeRef(spec.against, 'against')];
    case 'range':
      return [`${assertSafeRef(spec.from, 'from')}...${assertSafeRef(spec.to, 'to')}`];
  }
}

/** Changed files with line counts. Renames are detected (-M). */
export async function diffSummary(
  runner: GitRunner,
  root: string,
  spec: DiffSpec,
  opts: { signal?: AbortSignal; maxFiles?: number; cwd?: string; paths?: readonly string[] } = {},
): Promise<DiffSummary> {
  const base = ['diff', ...DIFF_SAFETY_ARGS, '-M', ...specArgs(spec)];
  const pathArgs = opts.paths && opts.paths.length > 0 ? ['--', ...opts.paths] : ['--'];
  const run = async (extra: string[]) => {
    const result = await runner.run([...base, ...extra, ...pathArgs], { root, cwd: opts.cwd, signal: opts.signal, timeoutMs: 60_000, maxOutputBytes: 4 * 1024 * 1024 });
    if (result.code !== 0) throw new GitCommandError(describeGitFailure('diff', result), result);
    return result;
  };
  const [numstat, nameStatus] = [await run(['--numstat', '-z']), await run(['--name-status', '-z'])];
  const statuses = parseNameStatus(nameStatus.stdout);
  const files = parseNumstat(numstat.stdout).map((f) => ({ ...f, status: statuses.get(f.path) ?? (f.oldPath ? 'R' : 'M') }));
  const max = opts.maxFiles ?? MAX_DIFF_FILES;
  let additions = 0;
  let deletions = 0;
  for (const f of files) {
    additions += f.additions ?? 0;
    deletions += f.deletions ?? 0;
  }
  return { files: files.slice(0, max), additions, deletions, truncated: files.length > max || numstat.truncated };
}

/** Unified diff of one file (both sides of a rename when `oldPath` is given), capped. */
export async function diffFile(
  runner: GitRunner,
  root: string,
  spec: DiffSpec,
  path: string,
  opts: { signal?: AbortSignal; oldPath?: string; maxBytes?: number; contextLines?: number } = {},
): Promise<FilePatch> {
  if (typeof path !== 'string' || path.length === 0 || path.includes('\0')) throw new Error('INVALID_ARGUMENT: path is required');
  const maxBytes = opts.maxBytes ?? DEFAULT_FILE_PATCH_BYTES;
  const context = Math.min(Math.max(Math.trunc(opts.contextLines ?? 3), 0), 20);
  const paths = opts.oldPath && opts.oldPath !== path ? [opts.oldPath, path] : [path];
  const result = await runner.run(
    ['diff', ...DIFF_SAFETY_ARGS, '-M', `-U${context}`, ...specArgs(spec), '--', ...paths],
    { root, signal: opts.signal, timeoutMs: 60_000, maxOutputBytes: maxBytes },
  );
  if (result.code !== 0) throw new GitCommandError(describeGitFailure('diff', result), result);
  const { text, truncated } = capLines(result.stdout, MAX_PATCH_LINES);
  return { path, patch: text, binary: /^Binary files .* differ$/m.test(text), truncated: truncated || result.truncated };
}

/**
 * Split a multi-file unified diff into per-file chunks and cap each one (and the total)
 * so a model sees every file's header plus the beginning of its hunks.
 */
export function capPatchPerFile(patch: string, perFileChars: number, totalChars: number): { text: string; truncatedFiles: number } {
  const chunks = patch.split(/(?=^diff --git )/m).filter((c) => c.length > 0);
  let out = '';
  let truncatedFiles = 0;
  for (const chunk of chunks) {
    const room = totalChars - out.length;
    if (room <= 0) {
      truncatedFiles++;
      continue;
    }
    const limit = Math.min(perFileChars, room);
    if (chunk.length <= limit) {
      out += chunk;
    } else {
      truncatedFiles++;
      const cut = chunk.slice(0, limit);
      out += `${cut.slice(0, Math.max(cut.lastIndexOf('\n'), 0))}\n… [diff for this file truncated]\n`;
    }
  }
  return { text: out, truncatedFiles };
}

function capLines(text: string, maxLines: number): { text: string; truncated: boolean } {
  let index = -1;
  for (let i = 0; i < maxLines; i++) {
    index = text.indexOf('\n', index + 1);
    if (index === -1) return { text, truncated: false };
  }
  return index === text.length - 1 ? { text, truncated: false } : { text: text.slice(0, index + 1), truncated: true };
}

/** Parse `--numstat -z` (renames: `a\tb\t\0old\0new\0`). */
export function parseNumstat(stdout: string): Array<Omit<DiffFileStat, 'status'>> {
  const fields = stdout.split('\0');
  const out: Array<Omit<DiffFileStat, 'status'>> = [];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (!field) continue;
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(field);
    if (!m) continue;
    const binary = m[1] === '-' && m[2] === '-';
    const additions = m[1] === '-' ? null : Number(m[1]);
    const deletions = m[2] === '-' ? null : Number(m[2]);
    if (m[3] === '') {
      const oldPath = fields[++i] ?? '';
      const path = fields[++i] ?? '';
      if (path) out.push({ path, oldPath, additions, deletions, binary });
    } else {
      out.push({ path: m[3], additions, deletions, binary });
    }
  }
  return out;
}

/** Parse `--name-status -z` into path → status letter. */
export function parseNameStatus(stdout: string): Map<string, DiffStatus> {
  const fields = stdout.split('\0');
  const map = new Map<string, DiffStatus>();
  for (let i = 0; i < fields.length; i++) {
    const code = fields[i];
    if (!code) continue;
    const letter = code[0] as DiffStatus;
    if (letter === 'R' || letter === 'C') {
      i++; // old path
      const path = fields[++i];
      if (path) map.set(path, letter);
    } else {
      const path = fields[++i];
      if (path) map.set(path, 'MADTU'.includes(letter) ? letter : 'M');
    }
  }
  return map;
}

/** Untracked (not ignored) files of a checkout, relative to its root. */
export async function untrackedFiles(runner: GitRunner, root: string, signal?: AbortSignal, max = MAX_DIFF_FILES): Promise<{ paths: string[]; truncated: boolean }> {
  const result = await runner.run(['ls-files', '--others', '--exclude-standard', '-z', '--', '.'], { root, signal, timeoutMs: 30_000, maxOutputBytes: 1024 * 1024 });
  if (result.code !== 0) throw new GitCommandError(describeGitFailure('ls-files', result), result);
  const paths = result.stdout.split('\0').filter(Boolean);
  return { paths: paths.slice(0, max), truncated: paths.length > max || result.truncated };
}

/**
 * A new-file patch for an untracked file (git has nothing to diff it against). Reads at
 * most `maxBytes` of a regular file contained in `root`; binary content is reported as such.
 */
export async function untrackedFilePatch(root: string, path: string, maxBytes = DEFAULT_FILE_PATCH_BYTES): Promise<FilePatch> {
  const target = resolveContainedPath(path, root);
  if (target === null || pathTouchesGitDir(path)) throw new Error(`PATH_TRAVERSAL_DENIED: '${path}'`);
  const info = await lstat(target);
  if (!info.isFile()) return { path, patch: `new file ${path} (not a regular file)\n`, binary: true, truncated: false };
  const handle = await open(target, 'r');
  try {
    const buffer = Buffer.alloc(Math.min(info.size, maxBytes));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const bytes = buffer.subarray(0, bytesRead);
    const header = `diff --git a/${path} b/${path}\nnew file\n--- /dev/null\n+++ b/${path}\n`;
    if (bytes.includes(0)) return { path, patch: `${header}Binary file ${path} added\n`, binary: true, truncated: false };
    const lines = bytes.toString('utf8').split('\n');
    if (lines.at(-1) === '') lines.pop();
    const capped = lines.slice(0, MAX_PATCH_LINES);
    const body = `@@ -0,0 +1,${capped.length} @@\n${capped.map((l) => `+${l}`).join('\n')}\n`;
    return { path, patch: header + body, binary: false, truncated: info.size > maxBytes || lines.length > MAX_PATCH_LINES };
  } finally {
    await handle.close();
  }
}
