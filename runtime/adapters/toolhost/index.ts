import { spawn, type ChildProcess } from 'node:child_process';
import { resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { assertNoGitDirAccess } from '../../src/adapters/toolhost/security.js';

/**
 * ToolHost port interface — backend-agnostic sandboxed process execution.
 *
 * Commands run in an isolated sandbox: workspace-only cwd, filtered environment,
 * output byte caps, and hard timeouts. No shared storage is exposed.
 */
export interface ToolHost {
  /**
   * Spawn a sandboxed process and return a stream id. Output is streamed via
   * [output] and can be terminated via [cancel].
   */
  exec(opts: ToolHostExecOpts): Promise<ToolHostStream>;

  /**
   * Stream output events for a given stream id. Yields stdout/stderr chunks
   * followed by a final 'exit' event. Throws TOOLHOST_STREAM_NOT_FOUND if the
   * stream id is unknown.
   */
  output(streamId: string): AsyncGenerator<ToolHostEvent>;

  /**
   * Terminate a running stream's process. Returns true if a process was killed.
   */
  cancel(streamId: string): Promise<boolean>;
}

export interface ToolHostExecOpts {
  command: string;
  args: string[];
  cwd?: string;              // workspace-relative or absolute path within workspace
  /** Per-run project workspace root used to validate the cwd boundary. Defaults
   *  to the host's fixed workspaceRoot when omitted. */
  workspaceRoot?: string;
  env?: Record<string, string>;
  timeoutMs?: number;        // default 30000
  maxOutputBytes?: number;   // default 1_000_000 (1 MB)
}

export interface ToolHostStream {
  streamId: string;
}

export interface ToolHostEvent {
  type: 'stdout' | 'stderr' | 'exit';
  data: string;
  streamId: string;
  timestamp: number;
}

export interface ToolHostExitInfo {
  streamId: string;
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  outputTruncated: boolean;
  stdoutBytes: number;
  stderrBytes: number;
}

/** Defaults. */
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1_000_000;

/** Allowed environment variables that may be passed into the sandbox. */
const ALLOWED_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LANG',
  'LC_ALL',
  'TZ',
  'NODE_ENV',
]);

/**
 * Node.js implementation of the ToolHost port. Runs in the `:sandbox` process
 * slot (or in-process under host=node for portability/tests).
 */
export class SandboxToolHost implements ToolHost {
  private workspaceRoot: string;
  private streams = new Map<string, StreamState>();
  private defaultTimeoutMs: number;
  private defaultMaxOutputBytes: number;

  constructor(opts: {
    workspaceRoot?: string;
    defaultTimeoutMs?: number;
    defaultMaxOutputBytes?: number;
  } = {}) {
    this.workspaceRoot = opts.workspaceRoot ?? process.cwd();
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.defaultMaxOutputBytes = opts.defaultMaxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  }

  async exec(opts: ToolHostExecOpts): Promise<ToolHostStream> {
    const streamId = randomUUID();
    const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs;
    const maxOutputBytes = opts.maxOutputBytes ?? this.defaultMaxOutputBytes;

    // Resolve and validate cwd: must be within the workspace root.
    const resolvedCwd = this.resolveCwd(opts.cwd, opts.workspaceRoot);

    // Validate command & arguments against sensitive system boundary escapes
    this.validateExecutionSafety(opts.command, opts.args ?? []);
    // Repository metadata (.git) is only changed through the typed git tools.
    assertNoGitDirAccess(resolvedCwd, opts.workspaceRoot ?? this.workspaceRoot, opts.args ?? []);

    // Build filtered environment (no inherited secrets).
    const env = this.buildEnv(opts.env);

    const state: StreamState = {
      streamId,
      stdout: '',
      stderr: '',
      stdoutBytes: 0,
      stderrBytes: 0,
      truncated: false,
      exitCode: null,
      timedOut: false,
      finished: false,
      events: [],
      waiters: [],
      proc: null,
      timer: null,
    };
    this.streams.set(streamId, state);

    let proc: ChildProcess | null = null;
    try {
      proc = spawn(opts.command, opts.args ?? [], {
        cwd: resolvedCwd,
        env: env ?? {},
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      state.finished = true;
      state.exitCode = -1;
      state.timedOut = false;
      this.pushEvent(state, {
        type: 'exit',
        data: JSON.stringify({
          streamId,
          ok: false,
          exitCode: -1,
          timedOut: false,
          outputTruncated: false,
          stdoutBytes: 0,
          stderrBytes: 0,
          error: e instanceof Error ? e.message : String(e),
        }),
      });
      this.wakeWaiters(state);
      return { streamId };
    }

    state.proc = proc;

    // Timeout enforcement.
    const timer = setTimeout(() => {
      if (state.finished) return;
      state.timedOut = true;
      if (proc.pid) {
        try {
          process.kill(-proc.pid, 'SIGTERM');
        } catch {
          try { proc.kill('SIGTERM'); } catch { /* best effort */ }
        }
      } else {
        try { proc.kill('SIGTERM'); } catch { /* best effort */ }
      }
      setTimeout(() => {
        if (!state.finished && proc.pid) {
          try {
            process.kill(-proc.pid, 'SIGKILL');
          } catch {
            try { proc.kill('SIGKILL'); } catch { /* best effort */ }
          }
        }
      }, 1000);
    }, timeoutMs);
    state.timer = timer;

    proc.stdout.on('data', (chunk: Buffer) => {
      if (state.finished) return;
      this.appendChunk(state, 'stdout', chunk, maxOutputBytes);
    });

    proc.stderr.on('data', (chunk: Buffer) => {
      if (state.finished) return;
      this.appendChunk(state, 'stderr', chunk, maxOutputBytes);
    });

    proc.on('close', (code: number | null) => {
      if (state.finished) return;
      state.finished = true;
      state.exitCode = code ?? null;
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      const exitInfo: ToolHostExitInfo = {
        streamId,
        ok: state.exitCode === 0 && !state.timedOut,
        exitCode: state.exitCode,
        timedOut: state.timedOut,
        outputTruncated: state.truncated,
        stdoutBytes: state.stdoutBytes,
        stderrBytes: state.stderrBytes,
      };
      this.pushEvent(state, {
        type: 'exit',
        data: JSON.stringify(exitInfo),
        streamId,
        timestamp: Date.now(),
      });
      this.wakeWaiters(state);
      this.cleanupOldStreams();
    });

    proc.on('error', (e: Error) => {
      if (state.finished) return;
      state.finished = true;
      state.exitCode = -1;
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      this.pushEvent(state, {
        type: 'exit',
        data: JSON.stringify({
          streamId,
          ok: false,
          exitCode: -1,
          timedOut: false,
          outputTruncated: false,
          stdoutBytes: state.stdoutBytes,
          stderrBytes: state.stderrBytes,
          error: e.message,
        }),
        streamId,
        timestamp: Date.now(),
      });
      this.wakeWaiters(state);
      this.cleanupOldStreams();
    });

    return { streamId };
  }

  async *output(streamId: string): AsyncGenerator<ToolHostEvent> {
    const state = this.streams.get(streamId);
    if (!state) {
      throw new Error('TOOLHOST_STREAM_NOT_FOUND');
    }

    let idx = 0;
    while (!state.finished || idx < state.events.length) {
      if (idx < state.events.length) {
        yield state.events[idx];
        idx++;
      } else {
        await new Promise<void>((resolve) => {
          state.waiters.push(resolve);
        });
      }
    }
  }

  async cancel(streamId: string): Promise<boolean> {
    const state = this.streams.get(streamId);
    if (!state || state.finished || !state.proc) return false;

    state.timedOut = true;
    const proc = state.proc;
    try {
      if (proc.pid) {
        try {
          process.kill(-proc.pid, 'SIGTERM');
        } catch {
          proc.kill('SIGTERM');
        }
      } else {
        proc.kill('SIGTERM');
      }
    } catch {
      return false;
    }

    // Force escalate to SIGKILL if child/tree ignores SIGTERM
    setTimeout(() => {
      if (!state.finished && proc.pid) {
        try {
          process.kill(-proc.pid, 'SIGKILL');
        } catch {
          try { proc.kill('SIGKILL'); } catch { /* ignore */ }
        }
      }
    }, 500);

    return true;
  }

  private resolveCwd(cwd?: string, root?: string): string {
    const workspaceRoot = root ?? this.workspaceRoot;
    if (!cwd) return workspaceRoot;
    const resolved = resolve(workspaceRoot, cwd);
    // Ensure resolved path is within workspace root.
    const rel = resolved.split(sep);
    const rootParts = workspaceRoot.split(sep);
    let within = true;
    for (let i = 0; i < rootParts.length; i++) {
      if (rel[i] !== rootParts[i]) {
        within = false;
        break;
      }
    }
    if (!within) {
      throw new Error('TOOLHOST_CWD_OUTSIDE_WORKSPACE');
    }
    // Resolve symlinks to prevent cwd escape through workspace-internal symlinks
    // that point outside the workspace. If the path does not exist yet,
    // fall back to the string-prefix check.
    let realResolved: string;
    try {
      realResolved = realpathSync(resolved);
    } catch {
      return resolved;
    }
    const realRel = realResolved.split(sep);
    let realWithin = true;
    for (let i = 0; i < rootParts.length; i++) {
      if (realRel[i] !== rootParts[i]) {
        realWithin = false;
        break;
      }
    }
    if (!realWithin) {
      throw new Error('TOOLHOST_CWD_OUTSIDE_WORKSPACE');
    }
    return resolved;
  }

  private buildEnv(env?: Record<string, string>): Record<string, string> | undefined {
    if (!env || Object.keys(env).length === 0) return undefined;
    const filtered: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) {
      if (ALLOWED_ENV_KEYS.has(k)) filtered[k] = v;
    }
    return Object.keys(filtered).length > 0 ? filtered : undefined;
  }

  private validateExecutionSafety(command: string, args: string[]): void {
    const isSensitive = (p: string) => {
      const lower = p.toLowerCase();
      return (
        lower.startsWith('/etc') ||
        lower.startsWith('/data/system') ||
        lower.startsWith('/proc') ||
        lower.startsWith('/sys') ||
        lower.startsWith('/root')
      );
    };
    if (isSensitive(command)) {
      throw new Error('TOOLHOST_COMMAND_RESTRICTED');
    }
    for (const arg of args) {
      if (isSensitive(arg)) {
        throw new Error('TOOLHOST_ARG_RESTRICTED');
      }
    }
  }

  private cleanupOldStreams() {
    if (this.streams.size > 50) {
      for (const [id, s] of this.streams.entries()) {
        if (s.finished && this.streams.size > 50) {
          this.streams.delete(id);
        }
      }
    }
  }

  private pushEvent(state: StreamState, event: ToolHostEvent) {
    state.events.push(event);
    const waiters = state.waiters.splice(0, state.waiters.length);
    for (const w of waiters) w();
  }

  private appendChunk(state: StreamState, type: 'stdout' | 'stderr', chunk: Buffer, maxOutputBytes: number) {
    if (state.truncated) return;
    const bytesField = type === 'stdout' ? 'stdoutBytes' : 'stderrBytes';
    const textField = type === 'stdout' ? 'stdout' : 'stderr';
    if (state[bytesField] >= maxOutputBytes) {
      state.truncated = true;
      return;
    }
    const text = chunk.toString('utf8');
    const newBytes = Buffer.byteLength(text, 'utf8');
    let emitText = text;
    if (state[bytesField] + newBytes > maxOutputBytes) {
      const remaining = Math.max(0, maxOutputBytes - state[bytesField]);
      emitText = text.slice(0, Math.max(0, remaining));
      state[textField] += emitText;
      state[bytesField] = maxOutputBytes;
      state.truncated = true;
    } else {
      state[textField] += text;
      state[bytesField] += newBytes;
    }
    if (emitText.length > 0) {
      this.pushEvent(state, { type, data: emitText, streamId: state.streamId, timestamp: Date.now() });
    }
  }

  private wakeWaiters(state: StreamState) {
    const waiters = state.waiters.splice(0, state.waiters.length);
    for (const w of waiters) w();
  }
}

interface StreamState {
  streamId: string;
  stdout: string;
  stderr: string;
  stdoutBytes: number;
  stderrBytes: number;
  truncated: boolean;
  exitCode: number | null;
  timedOut: boolean;
  finished: boolean;
  events: ToolHostEvent[];
  waiters: Array<() => void>;
  proc: ChildProcess | null;
  timer: NodeJS.Timeout | null;
}
