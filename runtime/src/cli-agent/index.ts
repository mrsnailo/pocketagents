import type { ToolHost, ToolHostExecOpts, ToolHostStream } from '../../adapters/toolhost/index.js';
import type { Db } from '../db/index.js';
import type { ConfigManager } from '../config/index.js';
import { getCliProfile } from './profiles.ts';

export type CliAgentResult =
  | { kind: 'ok'; output: string; exitCode: number | null }
  | { kind: 'rejected'; reason: string }
  | { kind: 'unsupported'; reason: string }
  | { kind: 'killed'; reason: string };

/** Shell metacharacters that indicate an injection / escape attempt. */
const SHELL_META = new Set([
  ';', '|', '&', '>', '<', '`', '$', '(', ')', '{', '}', '[', ']',
  '\n', '\r', '\0', '~', '*', '?', '\'', '"', '\\',
]);

/** Environment keys that must never be inherited into a CLI agent subprocess. */
const FORBIDDEN_ENV_KEYS = new Set([
  'API_KEY', 'API_SECRET', 'SECRET', 'TOKEN', 'PASSWORD', 'PASSWD',
  'CREDENTIAL', 'PRIVATE_KEY', 'ACCESS_TOKEN', 'REFRESH_TOKEN',
  'AUTHORIZATION', 'X_API_KEY', 'GEMINI', 'OPENAI', 'ANTHROPIC',
]);

function isForbiddenEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  for (const forbidden of FORBIDDEN_ENV_KEYS) {
    if (upper.includes(forbidden)) return true;
  }
  return false;
}

function containsShellMeta(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (SHELL_META.has(value[i])) return true;
  }
  return false;
}

/**
 * Hardened CLI agent adapter execution (F36).
 *
 * Fail-closed policy:
 *  - Unregistered adapter id        -> CLI_ROUTE_UNSUPPORTED
 *  - Escaped args / shell injection -> REJECTED
 *  - Inherited environment leak     -> REJECTED
 *  - Subprocess runaway             -> KILLED (via ToolHost timeout)
 */
export interface CliAgentTarget {
  adapterId: string;
  version: string;
  config: Record<string, unknown>;
  requiredCapabilities?: string[];
  hostCapabilities?: string[];
}

export class CliAgentAdapter {
  private db: Db;
  private toolHost: ToolHost;

  constructor(opts: { db: Db; toolHost: ToolHost }) {
    this.db = opts.db;
    this.toolHost = opts.toolHost;
  }

  /** Resolve and validate a cli_agent route target, then execute it. */
  async execute(
    target: CliAgentTarget,
    onChunk?: (chunk: { type: 'stdout' | 'stderr'; data: string }) => void,
  ): Promise<CliAgentResult> {
    // Enforce global tool enablement from settings
    const cliEnabled = this.db.query<{ value_json: string }>(
      'SELECT value_json FROM app_config WHERE key = ?',
      'tool.cli_agent.enabled',
    );
    if (cliEnabled.length > 0) {
      try {
        const parsed = JSON.parse(cliEnabled[0].value_json);
        if (parsed.enabled === false) {
          return { kind: 'rejected', reason: 'TOOL_DISABLED' };
        }
      } catch {
        /* ignore parse errors, default to enabled */
      }
    }

    // 1. Adapter must be registered and enabled.
    const registered = this.db.query<{
      id: string; version: string; capabilities_json: string; enabled: number;
    }>(
      'SELECT id, version, capabilities_json, enabled FROM cli_adapters WHERE id = ? AND version = ?',
      target.adapterId,
      target.version,
    );

    if (registered.length === 0) {
      return { kind: 'unsupported', reason: 'CLI_ROUTE_UNSUPPORTED: adapter not registered' };
    }

    const adapter = registered[0];
    if (adapter.enabled !== 1) {
      return { kind: 'rejected', reason: 'REJECTED: adapter disabled' };
    }

    // 1b. Capability attestation: verify adapter and host capabilities.
    let adapterCaps: string[] = [];
    try {
      adapterCaps = JSON.parse(adapter.capabilities_json || '[]');
    } catch {
      adapterCaps = [];
    }

    if (target.requiredCapabilities) {
      for (const cap of target.requiredCapabilities) {
        if (!adapterCaps.includes(cap)) {
          return { kind: 'unsupported', reason: `CLI_ROUTE_UNSUPPORTED: adapter lacks required capability: ${cap}` };
        }
      }
    }

    if (target.hostCapabilities) {
      const capsToCheck = target.requiredCapabilities ?? adapterCaps;
      for (const cap of capsToCheck) {
        if (!target.hostCapabilities.includes(cap)) {
          return { kind: 'unsupported', reason: `CLI_ROUTE_UNSUPPORTED: missing host capability: ${cap}` };
        }
      }
    }

    const profile = getCliProfile(target.adapterId);

    const config = target.config ?? {};
    let execArgs: string[] = [];
    let command = target.adapterId;
    let prompt = '';
    if (profile) {
      command = profile.binary;
      prompt = typeof config.prompt === 'string' ? config.prompt : '';
      execArgs = profile.buildArgs(prompt, config);
    } else {
      const rawArgs = config.args;
      if (Array.isArray(rawArgs)) {
        for (const arg of rawArgs) {
          if (typeof arg !== 'string') {
            return { kind: 'rejected', reason: 'REJECTED: non-string arg' };
          }
          execArgs.push(arg);
        }
      }
    }

    for (const arg of execArgs) {
      // The prompt is a literal argv element passed to `spawn` (no shell), so
      // shell metacharacters in it are harmless data, not injection. Preserve
      // ordinary punctuation/code in prompts; executable options are validated
      // separately via the config loop below.
      if (arg === prompt) continue;
      if (containsShellMeta(arg)) {
        return { kind: 'rejected', reason: 'REJECTED: shell meta in args' };
      }
    }

    for (const [key, value] of Object.entries(config)) {
      if (key === 'args' || key === 'env' || key === 'prompt' || key === 'timeoutMs' || key === 'maxOutputBytes') continue;
      if (typeof value !== 'string') continue;
      if (containsShellMeta(value)) {
        return { kind: 'rejected', reason: `REJECTED: shell meta in config.${key}` };
      }
    }

    // 3. Reject inherited environment leak.
    const env = config.env as Record<string, string> | undefined;
    if (env) {
      for (const [k, v] of Object.entries(env)) {
        if (isForbiddenEnvKey(k)) {
          return { kind: 'rejected', reason: `REJECTED: inherited env leak ${k}` };
        }
        if (containsShellMeta(v)) {
          return { kind: 'rejected', reason: `REJECTED: shell meta in env ${k}` };
        }
      }
    }

    // 4. Execute via sandboxed ToolHost with hard timeout (runaway -> KILLED).
    const timeoutMs = typeof config.timeoutMs === 'number' ? config.timeoutMs : undefined;
    const maxOutputBytes = typeof config.maxOutputBytes === 'number' ? config.maxOutputBytes : undefined;
    const execOpts: ToolHostExecOpts = {
      command,
      args: execArgs,
      cwd: typeof config.cwd === 'string' ? config.cwd : undefined,
      // The resolved project/session directory is also the confinement root.
      ...(typeof config.cwd === 'string' ? { workspaceRoot: config.cwd } : {}),
      env: config.env as Record<string, string> | undefined,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(maxOutputBytes !== undefined ? { maxOutputBytes } : {}),
    };

    let stream: ToolHostStream;
    try {
      stream = await this.toolHost.exec(execOpts);
    } catch (e) {
      return { kind: 'rejected', reason: `REJECTED: exec failed ${(e as Error).message}` };
    }

    let output = '';
    let exitCode: number | null = null;
    let killed = false;
    let timedOut = false;

    for await (const ev of this.toolHost.output(stream.streamId)) {
      if (ev.type === 'stdout') {
        output += ev.data;
        onChunk?.({ type: 'stdout', data: ev.data });
      } else if (ev.type === 'stderr') {
        output += ev.data;
        onChunk?.({ type: 'stderr', data: ev.data });
      } else if (ev.type === 'exit') {
        const info = JSON.parse(ev.data) as {
          ok: boolean; exitCode: number | null; timedOut: boolean;
          outputTruncated: boolean; stdoutBytes: number; stderrBytes: number;
        };
        exitCode = info.exitCode ?? null;
        timedOut = info.timedOut ?? false;
      }
    }

    if (timedOut) {
      killed = true;
      return { kind: 'killed', reason: 'KILLED: subprocess runaway (timeout)' };
    }

    return { kind: 'ok', output, exitCode };
  }
}
