/**
 * Scripted fake provider for loop tests (R2). No network, no model: each model request is
 * answered by the next step of a script, and every request is recorded as the bridge sent it.
 *
 * `FakeProvider.router` stands in for the Router; `startLoopHarness` builds a Bridge around it
 * with one agent and a set of test tools, and `turn()` runs one chat turn to `chat.done`.
 */
import net from 'node:net';
import { WebSocket } from 'ws';
import { ApprovalManager } from '../../src/approval/index.ts';
import { UsageManager } from '../../src/usage/index.ts';
import type { Router } from '../../src/router/index.ts';
import { Bridge } from '../../src/bridge/index.ts';
import { DbConfigManager } from '../../src/config/index.ts';
import { McpManager, InMemorySecretStore } from '../../src/mcp/index.ts';
import { ToolGateway } from '../../src/tools/gateway.ts';
import { SkillManager } from '../../src/skills/index.ts';
import { NotesManager } from '../../src/memory/index.ts';
import type { ChatMessage, OpenAIToolDefinition, ProviderUsage, StreamEvent } from '../../src/router/client.ts';
import type { Db } from '../../src/db/index.ts';
import { createTempDb, waitForFrame, type TestEnvelope } from './test-utils.ts';

/** One scripted model response. */
export interface FakeStep {
  text?: string;
  /** `args` is serialised; `raw` sends the arguments string exactly as given (malformed calls). */
  toolCalls?: Array<{ name: string; args?: Record<string, unknown>; raw?: string; callId?: string }>;
  /** Defaults to `tool_calls` with calls, else `stop`. */
  finishReason?: string;
  usage?: ProviderUsage;
  /** Thrown instead of answering (provider failure). */
  error?: Error;
  /** Wait before answering; the request's abort signal ends the wait. */
  delayMs?: number;
}

/** One model request as the fake provider received it. */
export interface FakeRequest {
  n: number;
  messages: ChatMessage[];
  tools: OpenAIToolDefinition[] | undefined;
}

export type FakeScript = FakeStep[] | ((request: FakeRequest) => FakeStep);

export const FAKE_CANDIDATE = { provider: 'fake', model: 'fake-1' };

export class FakeProvider {
  readonly requests: FakeRequest[] = [];
  constructor(private readonly script: FakeScript) {}

  private next(request: FakeRequest): FakeStep {
    if (typeof this.script === 'function') return this.script(request);
    const step = this.script[request.n - 1];
    if (!step) throw new Error(`fake provider: no scripted step for request ${request.n}`);
    return step;
  }

  /** Drop-in for `Router` in a Bridge under test. */
  get router(): Router {
    const self = this;
    return {
      isHealthy: () => true,
      async *streamWithFallback(_group: unknown, messages: ChatMessage[], opts: {
        signal?: AbortSignal;
        tools?: OpenAIToolDefinition[];
        onCandidateUsed?: (c: { provider: string; model: string }) => void;
      } = {}): AsyncGenerator<StreamEvent> {
        const n = self.requests.length + 1;
        const request: FakeRequest = {
          n,
          messages: messages.map((m) => ({ ...m, ...(m.toolCalls ? { toolCalls: m.toolCalls.map((t) => ({ ...t })) } : {}) })),
          tools: opts.tools ? structuredClone(opts.tools) : undefined,
        };
        self.requests.push(request);
        const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
        if (opts.signal?.aborted) throw abortError();
        const step = self.next(request);
        if (step.delayMs) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, step.delayMs);
            opts.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(abortError()); }, { once: true });
          });
        }
        if (step.error) throw step.error;
        opts.onCandidateUsed?.(FAKE_CANDIDATE);
        if (step.text) yield { type: 'text', delta: step.text };
        const toolCalls = (step.toolCalls ?? []).map((t, i) => ({
          callId: t.callId ?? `call-${n}-${i}`,
          name: t.name,
          arguments: t.raw ?? JSON.stringify(t.args ?? {}),
        }));
        yield {
          type: 'complete',
          finishReason: step.finishReason ?? (toolCalls.length > 0 ? 'tool_calls' : 'stop'),
          toolCalls,
          ...(step.usage ? { usage: step.usage } : {}),
        };
      },
    } as unknown as Router;
  }
}

/** A tool offered to the test agent. */
export interface HarnessTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
  /** Needs owner approval before it runs. Default false. */
  sideEffecting?: boolean;
  handler: (args: Record<string, unknown>, ctx: { signal?: AbortSignal }) => unknown | Promise<unknown>;
}

export interface LoopHarnessOptions {
  script: FakeScript;
  tools?: HarnessTool[];
  agentConfig?: Record<string, unknown>;
  instructions?: string;
  /** Folder of the test project; with it the bridge gets a project manager that knows this one project (attachments). */
  workspaceDir?: string;
}

export interface StoredRow {
  role: string;
  content: string;
  blocks: Array<Record<string, unknown>>;
}

export interface TurnResult {
  done: TestEnvelope;
  frames: TestEnvelope[];
  sessionId: string;
}

export interface LoopHarness {
  provider: FakeProvider;
  bridge: Bridge;
  projectDb: Db;
  globalDb: Db;
  approvals: ApprovalManager;
  skills: SkillManager;
  notes: NotesManager;
  agentId: string;
  ws: WebSocket;
  /** Send one owner message and wait for the turn's `chat.done`. */
  turn(content: string, extra?: Record<string, unknown>, timeoutMs?: number): Promise<TurnResult>;
  /** Send a frame without waiting. */
  send(type: string, payload: Record<string, unknown>): void;
  /** Stored transcript rows of a session (all rows when omitted), oldest first. */
  rows(sessionId?: string): StoredRow[];
  cleanup(): void;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

const TOKEN = 'loop-harness-token';

export async function startLoopHarness(options: LoopHarnessOptions): Promise<LoopHarness> {
  const project = createTempDb('project');
  const global = createTempDb('global');
  const agentId = 'agent-loop';
  const projectId = 'proj-loop';
  const now = Date.now();
  global.db.run(`INSERT OR IGNORE INTO projects (id, name, created_at) VALUES (?, 'Loop', ?)`, projectId, now);
  global.db.run(
    `INSERT INTO agents (id, project_id, name, description, instructions, config_json, created_at, updated_at)
     VALUES (?, ?, 'Loop Agent', 'Test agent', ?, ?, ?, ?)`,
    agentId, projectId, options.instructions ?? 'persona', JSON.stringify(options.agentConfig ?? {}), now, now,
  );
  const approvals = new ApprovalManager();
  const usageManager = new UsageManager(global.db);
  const mcpManager = new McpManager(global.db, new InMemorySecretStore());
  const gateway = new ToolGateway({ db: global.db, mcpManager, usageManager, approvalManager: approvals });
  mcpManager.setRegistrationLookup((sid, tool) => gateway.toolRegistration(sid, tool));
  const tools = options.tools ?? [];
  if (tools.length > 0) {
    const server = mcpManager.upsertServer({ name: 'testtools', kind: 'bundled', enabled: true });
    mcpManager.registerBundledServer(
      'testtools',
      tools.map((t) => ({ name: t.name, description: t.description ?? t.name, inputSchema: t.inputSchema ?? { type: 'object', properties: {} } })),
      async (tool, args, ctx) => {
        const found = tools.find((t) => t.name === tool);
        if (!found) throw new Error(`unknown test tool ${tool}`);
        return found.handler(args as Record<string, unknown>, { signal: (ctx as { signal?: AbortSignal } | undefined)?.signal });
      },
    );
    for (const t of tools) gateway.registerTool(server.serverId, t.name, { sideEffecting: t.sideEffecting === true, mutatesProject: false });
    mcpManager.attachServerForAgent(agentId, server.serverId, tools.map((t) => t.name));
  }
  const provider = new FakeProvider(options.script);
  const skills = new SkillManager(global.db);
  const notes = new NotesManager(project.db, projectId);
  const port = await freePort();
  const bridge = new Bridge({
    port, host: '127.0.0.1', token: TOKEN,
    router: provider.router,
    projectDb: project.db, globalDb: global.db, usageManager, configManager: new DbConfigManager(global.db),
    mcpManager, toolGateway: gateway, approvalManager: approvals, projectId,
    skillManager: skills, notesManager: notes,
    ...(options.workspaceDir ? {
      projectManager: {
        getProject: (id: string) => (id === projectId ? { id: projectId, name: 'Loop project', type: 'git_repo', workspaceDir: options.workspaceDir, createdAt: 0 } : null),
        listProjects: () => [{ id: projectId, name: 'Loop project', type: 'git_repo', workspaceDir: options.workspaceDir, createdAt: 0 }],
        openProjectDb: () => project.db,
        resolveWorkspace: () => options.workspaceDir,
      },
    } : {}),
  } as never);
  bridge.start();
  await new Promise((r) => setTimeout(r, 50));
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { 'x-token': TOKEN } });
  await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
  let frameId = 0;
  const send = (type: string, payload: Record<string, unknown>): void => {
    ws.send(JSON.stringify({ v: 1, id: `f${++frameId}`, type, ts: Date.now(), payload }));
  };
  send('hello', { resumeFromSeq: 0 });
  await waitForFrame(ws, (e) => e.type === 'ready');
  return {
    provider, bridge, projectDb: project.db, globalDb: global.db, approvals, skills, notes, agentId, ws, send,
    async turn(content, extra = {}, timeoutMs = 10_000) {
      const frames: TestEnvelope[] = [];
      const collect = (data: { toString(): string }) => {
        try { frames.push(JSON.parse(data.toString()) as TestEnvelope); } catch { /* not a frame */ }
      };
      ws.on('message', collect);
      try {
        send('chat.send', { agentId, content, ...extra });
        const done = await waitForFrame(ws, (e) => e.type === 'chat.done', timeoutMs);
        return { done, frames, sessionId: String(done.payload.sessionId) };
      } finally {
        ws.removeListener('message', collect);
      }
    },
    rows(sessionId) {
      const sql = `SELECT role, content, blocks_json FROM messages ${sessionId ? 'WHERE session_id = ?' : ''} ORDER BY seq`;
      const raw = sessionId
        ? project.db.query<{ role: string; content: string; blocks_json: string }>(sql, sessionId)
        : project.db.query<{ role: string; content: string; blocks_json: string }>(sql);
      return raw.map((r) => ({ role: r.role, content: r.content, blocks: JSON.parse(r.blocks_json || '[]') as Array<Record<string, unknown>> }));
    },
    cleanup() {
      try { ws.close(); } catch { /* closed */ }
      try { bridge.stop(); } catch { /* stopped */ }
      project.cleanup();
      global.cleanup();
    },
  };
}

/** Structured log lines (`logEvent`) written while `run` executes. */
export async function captureLogs<T>(run: () => Promise<T>): Promise<{ result: T; logs: Array<Record<string, unknown>> }> {
  const logs: Array<Record<string, unknown>> = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
    const text = typeof chunk === 'string' ? chunk : '';
    if (text.startsWith('{"ts":')) {
      for (const line of text.split('\n')) {
        if (!line) continue;
        try { logs.push(JSON.parse(line) as Record<string, unknown>); } catch { /* not a log line */ }
      }
      return true;
    }
    return (original as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stdout.write;
  try {
    return { result: await run(), logs };
  } finally {
    process.stdout.write = original;
  }
}
