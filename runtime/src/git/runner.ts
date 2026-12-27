/**
 * The only code path allowed to execute git (docs/git-integration-design.md §3.2).
 *
 * - argv arrays only (never a shell); the first argument must be an allowlisted
 *   subcommand, so callers cannot inject global options such as `-c`, `-C` or
 *   `--exec-path`.
 * - cwd confined to the caller's root (project workspace or worktree), symlinks
 *   resolved; repository discovery cannot climb above the root's parent.
 * - Environment built from scratch (env.ts) plus per-invocation `-c` hardening that
 *   outranks anything a repository's own `.git/config` sets.
 * - Per-call timeout, output cap and AbortSignal; the whole process group is killed.
 * - Output scrubbed of credentials before it is returned.
 */
import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { resolveContainedPath } from '../adapters/toolhost/security.js';
import { buildGitEnv, type GitInstallation } from './env.js';
import { scrubSecrets } from './scrub.js';
import type { CredentialGrant, GitCredentialBroker } from './credential-helper.js';
import { GitUrlError, hasUrlUserinfo, looksLikeUrl, normalizeGitHost, parseHttpsRemote, type GitCredential } from './credentials.js';

export interface GitIdentity {
  name: string;
  email: string;
}

export const DEFAULT_OWNER_IDENTITY: GitIdentity = {
  name: 'PocketAgents Owner',
  email: 'owner@pocketagents.local',
};

/** Subcommands the runner will execute. Extend deliberately as typed tools are added. */
export const ALLOWED_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'version', 'init', 'status', 'log', 'show', 'diff', 'add', 'rm', 'mv', 'restore', 'commit',
  'rev-parse', 'rev-list', 'ls-files', 'branch', 'switch', 'checkout', 'merge', 'symbolic-ref',
  'worktree', 'clone', 'fetch', 'pull', 'push', 'remote', 'ls-remote', 'merge-base', 'update-ref',
  // Read-only lookups only (validateArgs enforces `config --get*`).
  'config',
]);

/** `git config` modes the runner accepts (internal lookups; never writes). */
const READ_ONLY_CONFIG_MODES: ReadonlySet<string> = new Set(['--get', '--get-all', '--get-regexp']);

/**
 * Subcommands that may lazily fetch missing objects from a partial clone's promisor
 * remote (`--filter=blob:none`): they read blob contents (checkout, diff, show, log -p,
 * merge, worktree add, …). In a promisor repository they get the same host-bound
 * credential grant as remote subcommands, so private repositories keep working.
 */
export const LAZY_FETCH_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'checkout', 'switch', 'restore', 'show', 'diff', 'log', 'merge', 'worktree', 'rev-list',
]);
const PROMISOR_CACHE_TTL_MS = 60_000;

/**
 * Forced on every invocation. Command-line config has the highest precedence, so a
 * repository (cloned, or edited by an agent) cannot re-enable hooks, external helpers or
 * non-HTTPS transports through its local config.
 */
export const HARDENING_CONFIG: ReadonlyArray<readonly [string, string]> = [
  ['core.hooksPath', '/dev/null'],
  ['core.fsmonitor', 'false'],
  ['core.askPass', ''],
  ['core.sshCommand', ''],
  ['credential.helper', ''],
  ['protocol.allow', 'never'],
  ['protocol.https.allow', 'always'],
  ['http.proxy', ''],
  ['commit.gpgSign', 'false'],
  ['tag.gpgSign', 'false'],
  ['log.showSignature', 'false'],
  ['submodule.recurse', 'false'],
  ['init.templateDir', ''],
];

/** Subcommands that talk to a remote and may receive a credential (§3.3). */
export const REMOTE_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set(['clone', 'fetch', 'pull', 'push', 'ls-remote']);

/**
 * Options of remote subcommands that name programs to run or config to write; typed
 * tools never need them, so they are refused outright (defence in depth on top of
 * protocol.allow=never).
 */
const REJECTED_REMOTE_OPTIONS = /^(--upload-pack|--receive-pack|--exec|-u|--config|-c|--template)(=|$)/;
/** Options of remote subcommands whose value is the next argv element. */
const VALUE_OPTIONS = new Set([
  '-b', '--branch', '--depth', '--filter', '-o', '--origin', '--server-option', '--push-option',
  '--reference', '--reference-if-able', '--separate-git-dir', '-j', '--jobs', '--shallow-since',
  '--shallow-exclude', '--deepen', '--negotiation-tip', '--recurse-submodules-default',
]);

export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
const KILL_GRACE_MS = 2_000;
const CONFIG_KEY = /^[A-Za-z][A-Za-z0-9-]*(\.[^\s=]+)*\.[A-Za-z][A-Za-z0-9-]*$/;

export interface GitRunOptions {
  /** Confinement root (project workspace or session worktree). Must exist. */
  root: string;
  /** Working directory, relative to `root` or absolute inside it. Defaults to `root`. */
  cwd?: string;
  timeoutMs?: number;
  /** Cap per stream (stdout and stderr separately). */
  maxOutputBytes?: number;
  signal?: AbortSignal;
  /** Author/committer; defaults to the runner's owner identity. Never agent-supplied. */
  identity?: GitIdentity;
  /** Extra `-c key=value` pairs (internal callers only). */
  config?: Record<string, string>;
  stdin?: string;
  /**
   * Account whose credentials a remote operation may use (`git:<host>`). G1 attaches
   * the in-memory credential helper for it; without one only anonymous HTTPS works.
   */
  accountRef?: string;
  /**
   * Internal: answer the helper with exactly this credential instead of the stored
   * account (validating a token before it is saved). Requires `accountRef`.
   */
  credential?: GitCredential;
  /** Live stderr (e.g. `--progress`), scrubbed per chunk; the result still carries it. */
  onStderr?: (chunk: string) => void;
}

export interface GitResult {
  /** Exit code; null when the process was killed. */
  code: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  truncated: boolean;
  timedOut: boolean;
  aborted: boolean;
}

export class GitCommandError extends Error {
  constructor(
    message: string,
    readonly result: GitResult,
  ) {
    super(message);
    this.name = 'GitCommandError';
  }
}

export interface GitRunnerOptions {
  /**
   * Owner identity for commits and reflogs. Read per call so Settings/account changes
   * apply; `root` lets the caller pick the identity of the project's account.
   */
  identity?: (ctx: { root?: string }) => GitIdentity;
  /** In-memory credential helper broker (G1). Without it remotes are anonymous. */
  credentials?: GitCredentialBroker;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

function validIdentityPart(value: string): boolean {
  return value.length > 0 && value.length <= 200 && !/[<>\r\n\0]/.test(value);
}

export class GitRunner {
  private readonly secrets = new Set<string>();
  /** Promisor remote host per checkout (null: not a partial clone), briefly cached. */
  private readonly promisorHosts = new Map<string, { host: string | null; at: number }>();

  constructor(
    readonly installation: GitInstallation,
    private readonly options: GitRunnerOptions = {},
  ) {}

  /** Register a literal (e.g. a session token) that must never appear in output. */
  addSecret(secret: string): void {
    if (secret) this.secrets.add(secret);
  }

  removeSecret(secret: string): void {
    this.secrets.delete(secret);
  }

  scrub(text: string): string {
    return scrubSecrets(text, this.secrets);
  }

  setCredentialBroker(broker: GitCredentialBroker | undefined): void {
    this.options.credentials = broker;
  }

  ownerIdentity(ctx: { root?: string } = {}): GitIdentity {
    let identity: GitIdentity;
    try {
      identity = this.options.identity?.(ctx) ?? DEFAULT_OWNER_IDENTITY;
    } catch {
      identity = DEFAULT_OWNER_IDENTITY;
    }
    return validIdentityPart(identity.name) && validIdentityPart(identity.email) ? identity : DEFAULT_OWNER_IDENTITY;
  }

  /** Resolve `cwd` inside `root` or throw. Exposed for callers that pre-validate. */
  resolveCwd(root: string, cwd = '.'): string {
    if (!isAbsolute(root)) throw new Error('GIT_ROOT_NOT_ABSOLUTE');
    let rootStat;
    try {
      rootStat = statSync(root);
    } catch {
      throw new Error(`GIT_ROOT_MISSING: ${root}`);
    }
    if (!rootStat.isDirectory()) throw new Error(`GIT_ROOT_MISSING: ${root}`);
    const resolved = resolveContainedPath(cwd, root);
    if (resolved === null) throw new Error(`GIT_CWD_OUTSIDE_WORKSPACE: '${cwd}' resolves outside '${root}'`);
    try {
      if (!statSync(resolved).isDirectory()) throw new Error('not a directory');
    } catch {
      throw new Error(`GIT_CWD_MISSING: ${cwd}`);
    }
    return resolved;
  }

  /**
   * Run `git <args>`. Resolves with a structured result for any exit status (including
   * timeouts and aborts); rejects only for invalid input or when git cannot be started.
   */
  async run(args: readonly string[], opts: GitRunOptions): Promise<GitResult> {
    validateArgs(args);
    const cwd = this.resolveCwd(opts.root, opts.cwd);
    const binary = this.installation.binary;
    if (!binary) throw new Error('GIT_UNAVAILABLE: no git executable found');

    const identity = opts.identity && validIdentityPart(opts.identity.name) && validIdentityPart(opts.identity.email)
      ? opts.identity
      : this.ownerIdentity({ root: opts.root });
    const configArgs: string[] = [];
    const pushConfig = (key: string, value: string) => {
      if (!CONFIG_KEY.test(key) || /[\r\n\0]/.test(value)) throw new Error(`GIT_CONFIG_INVALID: ${key}`);
      configArgs.push('-c', `${key}=${value}`);
    };
    for (const [key, value] of Object.entries(opts.config ?? {})) pushConfig(key, value);
    // Hardening and identity go last so they win over any caller-supplied pair.
    for (const [key, value] of HARDENING_CONFIG) pushConfig(key, value);
    const grant = await this.credentialGrant(args, opts, cwd);
    // `credential.helper=` (hardening) cleared every helper a config file named; the
    // in-memory helper is the only one left.
    if (grant) pushConfig('credential.helper', grant.helper);
    pushConfig('user.name', identity.name);
    pushConfig('user.email', identity.email);

    const env = { ...buildGitEnv(this.installation, { ceilingDir: dirname(opts.root) }), ...(grant?.env ?? {}) };
    const timeoutMs = opts.timeoutMs ?? this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxBytes = opts.maxOutputBytes ?? this.options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const started = Date.now();

    if (opts.signal?.aborted) {
      grant?.revoke();
      return { code: null, stdout: '', stderr: '', durationMs: 0, truncated: false, timedOut: false, aborted: true };
    }

    return await new Promise<GitResult>((resolvePromise, reject) => {
      const child = spawn(binary, [...configArgs, ...args], {
        cwd,
        env,
        shell: false,
        // Own process group so a timeout/abort also stops helpers (remote-https, index-pack).
        detached: process.platform !== 'win32',
        stdio: [opts.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });

      const out = new CappedBuffer(maxBytes);
      const err = new CappedBuffer(maxBytes);
      child.stdout?.on('data', (chunk: Buffer) => out.push(chunk));
      child.stderr?.on('data', (chunk: Buffer) => {
        err.push(chunk);
        if (opts.onStderr) {
          try {
            opts.onStderr(this.scrub(chunk.toString('utf8')));
          } catch {
            /* a listener failure never breaks the git process */
          }
        }
      });
      if (opts.stdin !== undefined && child.stdin) {
        child.stdin.on('error', () => { /* git exited before reading stdin */ });
        child.stdin.end(opts.stdin);
      }

      let timedOut = false;
      let aborted = false;
      let killTimer: NodeJS.Timeout | undefined;
      const kill = () => {
        signalTree(child.pid, 'SIGTERM');
        killTimer ??= setTimeout(() => signalTree(child.pid, 'SIGKILL'), KILL_GRACE_MS);
        killTimer.unref?.();
      };
      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, timeoutMs);
      timer.unref?.();
      const onAbort = () => {
        aborted = true;
        kill();
      };
      opts.signal?.addEventListener('abort', onAbort, { once: true });

      const cleanup = () => {
        grant?.revoke();
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        opts.signal?.removeEventListener('abort', onAbort);
      };

      child.once('error', (e: NodeJS.ErrnoException) => {
        cleanup();
        reject(new Error(e.code === 'ENOENT' || e.code === 'EACCES' ? `GIT_UNAVAILABLE: ${e.code}` : `GIT_SPAWN_FAILED: ${e.code ?? e.message}`));
      });
      child.once('close', (code) => {
        cleanup();
        resolvePromise({
          code: timedOut || aborted ? null : code,
          stdout: this.scrub(out.text()),
          stderr: this.scrub(err.text()),
          durationMs: Date.now() - started,
          truncated: out.truncated || err.truncated,
          timedOut,
          aborted,
        });
      });
    });
  }

  /**
   * Credential grant for a remote subcommand (§3.3): bound to the remote's host (from a
   * URL argument, else the named remote's configured URL) and valid only while this git
   * process runs. `opts.accountRef` (`git:<host>`) pins the host; a remote on any other
   * host then gets no credential. URLs carrying userinfo are rejected outright.
   */
  private async credentialGrant(args: readonly string[], opts: GitRunOptions, cwd: string): Promise<CredentialGrant | null> {
    const sub = args[0];
    if (!REMOTE_GIT_SUBCOMMANDS.has(sub)) {
      if (opts.credential) throw new Error('GIT_CREDENTIAL_NOT_REMOTE');
      if (LAZY_FETCH_GIT_SUBCOMMANDS.has(sub)) return await this.lazyFetchGrant(opts, cwd);
      return null;
    }
    const positionals: string[] = [];
    let endOfOptions = false;
    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (!endOfOptions && arg === '--') {
        endOfOptions = true;
        continue;
      }
      if (!endOfOptions && arg.startsWith('-')) {
        if (REJECTED_REMOTE_OPTIONS.test(arg)) throw new Error(`GIT_OPTION_REJECTED: '${arg.split('=')[0]}' is not allowed`);
        if (VALUE_OPTIONS.has(arg)) i++;
        continue;
      }
      positionals.push(arg);
    }
    for (const arg of args) {
      if (hasUrlUserinfo(arg)) throw new GitUrlError('GIT_URL_USERINFO_REJECTED');
    }

    const pinnedHost = opts.accountRef !== undefined ? hostFromAccountRef(opts.accountRef) : undefined;
    if (opts.accountRef !== undefined && !pinnedHost) throw new Error('GIT_ACCOUNT_REF_INVALID');
    if (opts.credential && !pinnedHost) throw new Error('GIT_CREDENTIAL_REQUIRES_ACCOUNT');
    const broker = this.options.credentials;
    if (!broker) {
      if (opts.credential) throw new Error('GIT_CREDENTIALS_UNAVAILABLE');
      return null;
    }

    // clone/ls-remote/fetch/pull/push: the first positional is the repository.
    const repository = positionals[0];
    let remoteUrl: string | undefined;
    if (repository && looksLikeUrl(repository)) {
      remoteUrl = repository;
    } else if (sub !== 'clone') {
      const name = repository ?? 'origin';
      if (/^[A-Za-z0-9][A-Za-z0-9._/-]{0,100}$/.test(name)) {
        const lookup = await this.run(['remote', 'get-url', ...(sub === 'push' ? ['--push'] : []), '--', name], {
          root: opts.root, cwd, timeoutMs: 10_000, signal: opts.signal,
        });
        if (lookup.code === 0) remoteUrl = lookup.stdout.trim().split('\n')[0];
      }
    }
    let remoteHost: string | undefined;
    if (remoteUrl) {
      if (hasUrlUserinfo(remoteUrl)) throw new GitUrlError('GIT_URL_USERINFO_REJECTED');
      try {
        remoteHost = parseHttpsRemote(remoteUrl).host;
      } catch {
        remoteHost = undefined; // not https: no credential (protocol.allow blocks it anyway)
      }
    }
    if (pinnedHost && remoteHost && pinnedHost !== remoteHost) throw new Error(`GIT_ACCOUNT_HOST_MISMATCH: account ${opts.accountRef} cannot be used for ${remoteHost}`);
    const host = remoteHost ?? (remoteUrl ? undefined : pinnedHost);
    if (!host) return null;
    const fixed = opts.credential;
    return broker.grant({ hosts: [host], ...(fixed ? { resolve: () => fixed } : {}) });
  }

  /**
   * Grant for objects a partial clone fetches on demand. Bound to the promisor remote's
   * host only; a pinned account for a different host gets nothing (never an error: the
   * command may not need to fetch at all).
   */
  private async lazyFetchGrant(opts: GitRunOptions, cwd: string): Promise<CredentialGrant | null> {
    const broker = this.options.credentials;
    if (!broker) return null;
    const host = await this.promisorHost(opts.root, cwd, opts.signal);
    if (!host) return null;
    if (opts.accountRef !== undefined && hostFromAccountRef(opts.accountRef) !== host) return null;
    return broker.grant({ hosts: [host] });
  }

  /** HTTPS host of the checkout's promisor remote, or null when it is not a partial clone. */
  private async promisorHost(root: string, cwd: string, signal?: AbortSignal): Promise<string | null> {
    const cached = this.promisorHosts.get(cwd);
    if (cached && Date.now() - cached.at < PROMISOR_CACHE_TTL_MS) return cached.host;
    let host: string | null = null;
    const promisors = await this.run(['config', '--get-regexp', '^remote\\..*\\.promisor$'], { root, cwd, timeoutMs: 10_000, signal });
    if (promisors.code === 0) {
      for (const line of promisors.stdout.split('\n')) {
        const m = /^remote\.(.+)\.promisor\s+(\S+)$/i.exec(line.trim());
        if (!m || !/^(true|yes|on|1)$/i.test(m[2]) || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,100}$/.test(m[1])) continue;
        const url = await this.run(['remote', 'get-url', '--', m[1]], { root, cwd, timeoutMs: 10_000, signal });
        if (url.code !== 0) continue;
        const remoteUrl = url.stdout.trim().split('\n')[0];
        if (hasUrlUserinfo(remoteUrl)) continue;
        try {
          host = parseHttpsRemote(remoteUrl).host;
          break;
        } catch {
          /* not https: no credential */
        }
      }
    }
    if (this.promisorHosts.size > 256) this.promisorHosts.clear();
    this.promisorHosts.set(cwd, { host, at: Date.now() });
    return host;
  }

  /** Like run(), but throws GitCommandError unless git exited 0. */
  async runOk(args: readonly string[], opts: GitRunOptions): Promise<GitResult> {
    const result = await this.run(args, opts);
    if (result.code === 0) return result;
    throw new GitCommandError(describeGitFailure(args[0], result), result);
  }
}

function validateArgs(args: readonly string[]): void {
  if (!Array.isArray(args) || args.length === 0) throw new Error('GIT_ARGS_INVALID: empty argv');
  for (const arg of args) {
    if (typeof arg !== 'string' || arg.includes('\0')) throw new Error('GIT_ARGS_INVALID: non-string or NUL argument');
  }
  if (!ALLOWED_GIT_SUBCOMMANDS.has(args[0])) {
    throw new Error(`GIT_SUBCOMMAND_REJECTED: '${args[0]}' is not an allowed git subcommand`);
  }
  if (args[0] === 'config' && !READ_ONLY_CONFIG_MODES.has(args[1] ?? '')) {
    throw new Error('GIT_SUBCOMMAND_REJECTED: git config is read-only (--get, --get-all, --get-regexp)');
  }
}

/** One-line, already-scrubbed description of a failed git invocation. */
export function describeGitFailure(subcommand: string, result: GitResult): string {
  if (result.timedOut) return `GIT_TIMEOUT: git ${subcommand} exceeded ${result.durationMs} ms`;
  if (result.aborted) return `GIT_ABORTED: git ${subcommand} was cancelled`;
  const detail = (result.stderr.trim() || result.stdout.trim()).split('\n').slice(-3).join(' | ').slice(0, 500);
  return `GIT_FAILED: git ${subcommand} exited ${result.code}${detail ? `: ${detail}` : ''}`;
}

function signalTree(pid: number | undefined, sig: NodeJS.Signals): void {
  if (!pid) return;
  try {
    process.kill(process.platform === 'win32' ? pid : -pid, sig);
  } catch {
    try {
      process.kill(pid, sig);
    } catch {
      /* already gone */
    }
  }
}

class CappedBuffer {
  private chunks: Buffer[] = [];
  private size = 0;
  truncated = false;

  constructor(private readonly max: number) {}

  push(chunk: Buffer): void {
    if (this.size >= this.max) {
      this.truncated = true;
      return;
    }
    const room = this.max - this.size;
    if (chunk.length > room) {
      this.chunks.push(chunk.subarray(0, room));
      this.size = this.max;
      this.truncated = true;
      return;
    }
    this.chunks.push(chunk);
    this.size += chunk.length;
  }

  text(): string {
    // A cut may split a UTF-8 sequence; the decoder replaces the partial tail.
    return Buffer.concat(this.chunks, this.size).toString('utf8');
  }
}

/** Host named by an account ref (`git:<host>` or `git:<host>:<account>`), or undefined. */
export function hostFromAccountRef(accountRef: string): string | undefined {
  if (typeof accountRef !== 'string' || !accountRef.startsWith('git:')) return undefined;
  const rest = accountRef.slice(4);
  try {
    return normalizeGitHost(rest);
  } catch {
    const i = rest.indexOf(':');
    if (i <= 0) return undefined;
    try {
      return normalizeGitHost(rest.slice(0, i));
    } catch {
      return undefined;
    }
  }
}
