import path from 'node:path';
import fs from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';

export const ALLOWED_COMMANDS: ReadonlySet<string> = new Set([
  'python3',
  'python',
  'pip',
  'agent-reach',
  'curl',
  'jq',
  'node',
]);

const FORBIDDEN_SHELL_META = /[;&|><`$()]/;

const FORBIDDEN_ENV_PREFIXES = [
  'OPENAI_',
  'ANTHROPIC_',
  'GEMINI_',
  'DEEPSEEK_',
  'GROQ_',
  'MISTRAL_',
  'OPENROUTER_',
  'BRIDGE_',
  'TOOLHOST_',
  'POCKET_AGENTS_',
];

// Credential-shaped names are dropped wherever the marker appears, so
// GITHUB_TOKEN or AWS_SECRET_ACCESS_KEY cannot slip through a prefix check.
const FORBIDDEN_ENV_MARKERS = ['TOKEN', 'SECRET', 'KEY', 'AUTH', 'PASSWORD', 'PASSWD', 'CREDENTIAL', 'COOKIE', 'SESSION'];

export const MAX_IN_MEMORY_OUTPUT_BYTES = 64 * 1024; // 64 KB per PRD §F26

export function assertAllowedCommand(command: string): void {
  const binaryName = path.basename(command.trim());
  if (!ALLOWED_COMMANDS.has(binaryName)) {
    throw new Error(`SECURITY_REJECTED: command '${binaryName}' is not in the ToolHost allowlist`);
  }
}

export function assertNoShellMeta(args: string[]): void {
  for (const arg of args) {
    if (FORBIDDEN_SHELL_META.test(arg)) {
      throw new Error(`SECURITY_REJECTED: argument '${arg}' contains prohibited shell control characters`);
    }
  }
}

/**
 * Resolve `target` against `root` and require the result to stay inside `root`,
 * both lexically and after resolving symlinks. Both sides are realpath'd so a
 * symlinked root (macOS /tmp -> /private/tmp) does not look like an escape.
 * Paths that do not exist yet are checked lexically against the real root.
 */
export function resolveContainedPath(target: string, root: string): string | null {
  const resolved = path.resolve(root, target);
  if (!isWithin(root, resolved)) return null;
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    return resolved;
  }
  let realResolved: string;
  try {
    realResolved = realpathSync(resolved);
  } catch {
    // Not created yet: check the nearest existing ancestor instead.
    const ancestor = nearestExisting(resolved);
    realResolved = path.join(realpathSync(ancestor), path.relative(ancestor, resolved));
  }
  return isWithin(realRoot, realResolved) ? resolved : null;
}

function isWithin(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function nearestExisting(p: string): string {
  let current = p;
  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return current;
}

/**
 * True when any segment of `p` names a git metadata entry (`.git`), case-insensitively
 * and ignoring the trailing dots/spaces some filesystems drop. Agents must never write
 * repository metadata (config, hooks, refs) directly: a crafted `.git/config` could run
 * programs on the next git command, and a `.git` file in a worktree redirects its gitdir.
 */
export function pathTouchesGitDir(p: string): boolean {
  if (typeof p !== 'string' || p.length === 0) return false;
  return p.split(/[\\/]+/).some((segment) => segment.replace(/[. ]+$/, '').toLowerCase() === '.git');
}

/**
 * Reject a write target inside `.git` (lexically or through a symlink resolved inside
 * `root`). Returns the contained absolute path; throws `GIT_DIR_WRITE_DENIED` or
 * `PATH_TRAVERSAL_DENIED`.
 */
export function assertWritableWorkspacePath(target: string, root: string): string {
  const resolved = resolveContainedPath(target, root);
  if (resolved === null) throw new Error(`PATH_TRAVERSAL_DENIED: '${target}' resolves outside the workspace`);
  const lexical = path.relative(root, resolved);
  if (pathTouchesGitDir(target) || pathTouchesGitDir(lexical)) {
    throw new Error('GIT_DIR_WRITE_DENIED: files under .git are repository metadata; use the git tools');
  }
  try {
    const realRoot = realpathSync(root);
    const ancestor = nearestExisting(resolved);
    const real = path.join(realpathSync(ancestor), path.relative(ancestor, resolved));
    if (pathTouchesGitDir(path.relative(realRoot, real))) {
      throw new Error('GIT_DIR_WRITE_DENIED: files under .git are repository metadata; use the git tools');
    }
  } catch (e) {
    if (e instanceof Error && e.message.startsWith('GIT_DIR_WRITE_DENIED')) throw e;
  }
  return resolved;
}

/**
 * ToolHost guard (defence in depth): a command may not run inside `.git` nor name a
 * `.git` path in its arguments. Programs can still compute paths at run time, so the
 * typed git tools remain the supported way to change repository state.
 */
const EMBEDDED_GIT_DIR = /(^|[^A-Za-z0-9_.-])\.git[. ]*([\\/"'`\s),;]|$)/i;

export function assertNoGitDirAccess(cwd: string, workspaceDir: string, args: readonly string[]): void {
  const rel = path.relative(workspaceDir, cwd);
  if (pathTouchesGitDir(rel)) throw new Error('GIT_DIR_WRITE_DENIED: commands cannot run inside .git');
  for (const arg of args) {
    if (typeof arg !== 'string') continue;
    // `--out=.git/x` values and paths embedded in inline code (`open(".git/config")`).
    const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : arg;
    if (pathTouchesGitDir(arg) || pathTouchesGitDir(value) || EMBEDDED_GIT_DIR.test(arg)) {
      throw new Error('GIT_DIR_WRITE_DENIED: commands cannot name paths under .git; use the git tools');
    }
  }
}

export function assertContainedWorkspace(targetDir: string, workspaceDir: string): string {
  const resolved = resolveContainedPath(targetDir, workspaceDir);
  if (resolved === null) {
    throw new Error(`SECURITY_REJECTED: directory '${targetDir}' escapes workspace boundary '${workspaceDir}'`);
  }
  return resolved;
}

export function sanitizeEnvironment(userEnv?: Record<string, string>): Record<string, string> {
  const sanitized: Record<string, string> = {
    PATH: '/data/data/com.termux/files/usr/bin:/bin:/usr/bin',
    TERM: 'xterm-256color',
    LANG: 'en_US.UTF-8',
    HOME: '/data/data/com.termux/files/home',
  };

  if (!userEnv) return sanitized;

  for (const [k, v] of Object.entries(userEnv)) {
    const upper = k.toUpperCase();
    const isForbidden =
      FORBIDDEN_ENV_PREFIXES.some(prefix => upper.startsWith(prefix)) ||
      FORBIDDEN_ENV_MARKERS.some(marker => upper.includes(marker));
    if (!isForbidden) {
      sanitized[k] = v;
    }
  }
  return sanitized;
}

function truncateToBytes(str: string, maxBytes: number): string {
  const buffer = Buffer.from(str, 'utf8');
  if (buffer.length <= maxBytes) return str;
  return buffer.subarray(0, maxBytes).toString('utf8');
}

export async function handleSpillToDisk(
  stdout: string,
  stderr: string,
  spillDirectory: string,
  runId: string
): Promise<{ stdout: string; stderr: string; spillPath?: string }> {
  const stdoutBytes = Buffer.byteLength(stdout, 'utf8');
  const stderrBytes = Buffer.byteLength(stderr, 'utf8');
  const totalBytes = stdoutBytes + stderrBytes;
  if (totalBytes <= MAX_IN_MEMORY_OUTPUT_BYTES) {
    return { stdout, stderr };
  }

  await fs.mkdir(spillDirectory, { recursive: true });
  const filename = `toolhost-${runId}-${Date.now()}.log`;
  const spillPath = path.join(spillDirectory, filename);

  const fullLog = `=== STDOUT ===\n${stdout}\n\n=== STDERR ===\n${stderr}\n`;
  await fs.writeFile(spillPath, fullLog, 'utf8');

  // Truncate in-memory output to avoid V8 heap spikes (by UTF-8 bytes, not chars)
  const maxPerStream = MAX_IN_MEMORY_OUTPUT_BYTES / 2;
  const truncatedStdout = truncateToBytes(stdout, maxPerStream) + '\n... [TRUNCATED - Full log spilled to disk]';
  const truncatedStderr = truncateToBytes(stderr, maxPerStream);

  return {
    stdout: truncatedStdout,
    stderr: truncatedStderr,
    spillPath,
  };
}