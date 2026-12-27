import { ToolHostAdapter, ToolHostExecutionOptions, ToolHostExecutionResult } from './contract.js';
import { LoopbackToolHostAdapter, LoopbackClientConfig } from './loopback-client.js';
import { assertContainedWorkspace } from './security.js';
import type {
  ToolHost,
  ToolHostExecOpts,
  ToolHostStream,
  ToolHostEvent,
  ToolHostExitInfo,
} from '../../../adapters/toolhost/index.js';
import { randomUUID } from 'node:crypto';

export interface CompositeToolHostConfig {
  loopback: LoopbackClientConfig;
  workspaceRoot: string;
  spillDir: string;
  /** How long a transport health probe result is reused. Default 30 s. */
  availabilityTtlMs?: number;
}

interface AdapterStreamState {
  adapter: ToolHostAdapter | null;
  controller: AbortController;
  events: ToolHostEvent[];
  waiters: Array<() => void>;
  finished: boolean;
}

const DEFAULT_AVAILABILITY_TTL_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1_000_000;

/**
 * External-process ToolHost backed by the Termux loopback daemon. Implements
 * both the request/response ToolHostAdapter contract and the streaming
 * ToolHost port the Bridge consumes. The per-run project workspace from the
 * Bridge takes precedence over the fixed fallback root.
 *
 * An Android-intent transport is intentionally absent: it must travel over
 * the supervisor's existing bridge connection, not a second runtime client.
 */
export class CompositeToolHost implements ToolHostAdapter, ToolHost {
  readonly id = 'composite-toolhost';
  private readonly adapters: ToolHostAdapter[];
  private readonly workspaceRoot: string;
  private readonly spillDir: string;
  private readonly availabilityTtlMs: number;
  private availability = new Map<ToolHostAdapter, { ok: boolean; checkedAt: number }>();
  private streams = new Map<string, AdapterStreamState>();

  constructor(config: CompositeToolHostConfig) {
    this.workspaceRoot = config.workspaceRoot;
    this.spillDir = config.spillDir;
    this.availabilityTtlMs = config.availabilityTtlMs ?? DEFAULT_AVAILABILITY_TTL_MS;
    this.adapters = [new LoopbackToolHostAdapter(config.loopback)];
  }

  async isAvailable(): Promise<boolean> {
    return (await this.pickAdapter()) !== null;
  }

  async execute(opts: ToolHostExecutionOptions): Promise<ToolHostExecutionResult> {
    const adapter = await this.pickAdapter();
    if (!adapter) throw new Error('No ToolHost transport available');
    const result = await adapter.execute({
      ...opts,
      workspaceDir: this.workspaceRoot,
      spillDir: this.spillDir,
    });
    this.noteResult(adapter, result);
    return result;
  }

  // ToolHost port (Bridge-facing streaming interface)

  async exec(opts: ToolHostExecOpts): Promise<ToolHostStream> {
    const streamId = randomUUID();
    const workspaceDir = opts.workspaceRoot ?? this.workspaceRoot;
    let cwd: string;
    try {
      cwd = assertContainedWorkspace(opts.cwd ?? '.', workspaceDir);
    } catch {
      throw new Error('TOOLHOST_CWD_OUTSIDE_WORKSPACE');
    }

    const state: AdapterStreamState = {
      adapter: null,
      controller: new AbortController(),
      events: [],
      waiters: [],
      finished: false,
    };
    this.streams.set(streamId, state);

    void this.run(streamId, state, {
      command: opts.command,
      args: opts.args ?? [],
      cwd,
      workspaceDir,
      spillDir: this.spillDir,
      runId: streamId,
      timeoutMs: opts.timeoutMs,
      env: opts.env,
      signal: state.controller.signal,
    }, opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES);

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
        yield state.events[idx++];
      } else {
        await new Promise<void>((resolve) => state.waiters.push(resolve));
      }
    }
    this.streams.delete(streamId);
  }

  async cancel(streamId: string): Promise<boolean> {
    const state = this.streams.get(streamId);
    if (!state || state.finished) return false;
    // Aborting the run's signal cancels the transport request; run() then
    // records the 'cancelled' exit so output() consumers still terminate.
    state.controller.abort();
    return true;
  }

  private async run(
    streamId: string,
    state: AdapterStreamState,
    opts: ToolHostExecutionOptions,
    maxOutputBytes: number,
  ): Promise<void> {
    let result: ToolHostExecutionResult;
    let error: string | undefined;
    try {
      const adapter = await this.pickAdapter();
      if (!adapter) throw new Error('No ToolHost transport available');
      state.adapter = adapter;
      result = await adapter.execute(opts);
      this.noteResult(adapter, result);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      result = { status: 'error', exitCode: -1, stdout: '', stderr: '', durationMs: 0 };
    }

    const stdout = capBytes(result.stdout, maxOutputBytes);
    const stderr = capBytes(result.stderr, maxOutputBytes);
    const now = Date.now();
    if (stdout.text) state.events.push({ type: 'stdout', data: stdout.text, streamId, timestamp: now });
    if (stderr.text) state.events.push({ type: 'stderr', data: stderr.text, streamId, timestamp: now });

    const exitInfo: ToolHostExitInfo & { error?: string; spillPath?: string; cancelled?: boolean } = {
      streamId,
      ok: result.status === 'ok',
      exitCode: result.exitCode,
      timedOut: result.status === 'timeout',
      outputTruncated: !!result.spillPath || stdout.truncated || stderr.truncated,
      stdoutBytes: Buffer.byteLength(result.stdout, 'utf8'),
      stderrBytes: Buffer.byteLength(result.stderr, 'utf8'),
    };
    if (result.status === 'cancelled') exitInfo.cancelled = true;
    if (result.spillPath) exitInfo.spillPath = result.spillPath;
    if (error) exitInfo.error = error;

    state.events.push({ type: 'exit', data: JSON.stringify(exitInfo), streamId, timestamp: now });
    state.finished = true;
    state.waiters.splice(0).forEach((wake) => wake());
  }

  private async pickAdapter(): Promise<ToolHostAdapter | null> {
    const now = Date.now();
    for (const adapter of this.adapters) {
      const cached = this.availability.get(adapter);
      let ok: boolean;
      if (cached && now - cached.checkedAt < this.availabilityTtlMs) {
        ok = cached.ok;
      } else {
        ok = await adapter.isAvailable();
        this.availability.set(adapter, { ok, checkedAt: now });
      }
      if (ok) return adapter;
    }
    return null;
  }

  /** Transport failures invalidate the cached health so the next run re-probes. */
  private noteResult(adapter: ToolHostAdapter, result: ToolHostExecutionResult): void {
    if (result.status === 'error' && result.stderr.startsWith('TRANSPORT_FAILED')) {
      this.availability.delete(adapter);
    }
  }
}

function capBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return { text, truncated: false };
  return { text: buffer.subarray(0, maxBytes).toString('utf8'), truncated: true };
}

export { LoopbackToolHostAdapter } from './loopback-client.js';
export type { LoopbackClientConfig } from './loopback-client.js';
export * from './contract.js';
export * from './security.js';
