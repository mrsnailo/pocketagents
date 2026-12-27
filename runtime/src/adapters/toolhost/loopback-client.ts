import { ToolHostAdapter, ToolHostExecutionOptions, ToolHostExecutionResult } from './contract.js';
import {
  assertAllowedCommand,
  assertNoShellMeta,
  assertContainedWorkspace,
  assertNoGitDirAccess,
  sanitizeEnvironment,
  handleSpillToDisk,
} from './security.js';

export interface LoopbackClientConfig {
  endpoint?: string; // Default: 'http://127.0.0.1:49152'
  token: string;     // 32-byte hex token
}

export class LoopbackToolHostAdapter implements ToolHostAdapter {
  readonly id = 'termux-loopback';
  private readonly endpoint: string;

  constructor(private readonly config: LoopbackClientConfig) {
    this.endpoint = config.endpoint || 'http://127.0.0.1:49152';
  }

  async isAvailable(): Promise<boolean> {
    try {
      const res = await fetch(`${this.endpoint}/health`, {
        headers: { 'X-ToolHost-Token': this.config.token },
        signal: AbortSignal.timeout(1000),
      });
      return res.status === 200;
    } catch {
      return false;
    }
  }

  async execute(opts: ToolHostExecutionOptions): Promise<ToolHostExecutionResult> {
    const startTime = Date.now();
    assertAllowedCommand(opts.command);
    assertNoShellMeta(opts.args);
    const resolvedCwd = assertContainedWorkspace(opts.cwd, opts.workspaceDir);
    assertNoGitDirAccess(resolvedCwd, opts.workspaceDir, opts.args);
    const sanitizedEnv = sanitizeEnvironment(opts.env);

    // Check for pre-aborted signal before dispatching
    if (opts.signal?.aborted) {
      return {
        status: 'cancelled',
        exitCode: null,
        stdout: '',
        stderr: 'OPERATION_CANCELLED',
        durationMs: Date.now() - startTime,
      };
    }

    const timeoutMs = opts.timeoutMs ?? 30000;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    const onCallerAbort = () => controller.abort();
    opts.signal?.addEventListener('abort', onCallerAbort, { once: true });
    const settle = () => {
      clearTimeout(timeout);
      opts.signal?.removeEventListener('abort', onCallerAbort);
    };

    try {
      const res = await fetch(`${this.endpoint}/execute`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-ToolHost-Token': this.config.token,
        },
        body: JSON.stringify({
          command: opts.command,
          args: opts.args,
          cwd: resolvedCwd,
          env: sanitizedEnv,
          // The daemon enforces the same deadline and kills the process tree;
          // aborting the HTTP request alone does not stop the remote process.
          timeoutMs,
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        const errText = await res.text();
        settle();
        return {
          status: 'error',
          exitCode: res.status,
          stdout: '',
          stderr: `DAEMON_ERROR (${res.status}): ${errText}`,
          durationMs: Date.now() - startTime,
        };
      }

      const raw = await res.json() as { exitCode: number; stdout: string; stderr: string };
      settle();
      const processed = await handleSpillToDisk(raw.stdout, raw.stderr, opts.spillDir, opts.runId);

      return {
        status: raw.exitCode === 0 ? 'ok' : 'error',
        exitCode: raw.exitCode,
        stdout: processed.stdout,
        stderr: processed.stderr,
        spillPath: processed.spillPath,
        durationMs: Date.now() - startTime,
      };
    } catch (err: any) {
      settle();
      if (err.name === 'AbortError') {
        const wasCancelled = opts.signal?.aborted;
        return {
          status: wasCancelled ? 'cancelled' : 'timeout',
          exitCode: null,
          stdout: '',
          stderr: wasCancelled ? 'OPERATION_CANCELLED' : 'EXECUTION_TIMEOUT',
          durationMs: Date.now() - startTime,
        };
      }
      return {
        status: 'error',
        exitCode: null,
        stdout: '',
        stderr: `TRANSPORT_FAILED: ${err.message}`,
        durationMs: Date.now() - startTime,
      };
    }
  }
}