import test from 'node:test';
import assert from 'node:assert';
import { WebSocket } from 'ws';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { CliAgentAdapter } from '../../src/cli-agent/index.ts';
import { getCliProfile, KILO_PROFILE, OPENCODE_PROFILE } from '../../src/cli-agent/profiles.ts';
import { SandboxToolHost } from '../../adapters/toolhost/index.ts';
import { Db } from '../../src/db/index.ts';
import { UsageManager } from '../../src/usage/index.ts';
import { ApprovalManager } from '../../src/approval/index.ts';
import { Bridge } from '../../src/bridge/index.ts';
import { createTempDb, createTestBridge, waitForFrame } from '../helpers/test-utils.ts';
import type { ToolHost, ToolHostExecOpts, ToolHostStream, ToolHostEvent } from '../../adapters/toolhost/index.ts';

const TOKEN = 'cli-profile-test-token';
const AGENT_ID = 'agent-cli';
const PROJECT_ID = 'proj-cli';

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

async function connectClient(port: number, token = TOKEN): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { 'x-token': token } });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  return ws;
}

async function hello(ws: WebSocket): Promise<void> {
  ws.send(JSON.stringify({ v: 1, id: 'h1', type: 'hello', ts: Date.now(), payload: { resumeFromSeq: 0 } }));
  await waitForFrame(ws, (e) => e.type === 'ready');
}

class MockToolHost implements ToolHost {
  execCalls: ToolHostExecOpts[] = [];
  private streams = new Map<string, AsyncGenerator<ToolHostEvent>>();

  async exec(opts: ToolHostExecOpts): Promise<ToolHostStream> {
    this.execCalls.push(opts);
    const streamId = randomUUID();
    const gen = (async function* () {
      yield { type: 'stdout', data: 'chunk-one', streamId, timestamp: Date.now() };
      yield { type: 'stdout', data: 'chunk-two', streamId, timestamp: Date.now() };
      yield {
        type: 'exit',
        data: JSON.stringify({
          streamId,
          ok: true,
          exitCode: 0,
          timedOut: false,
          outputTruncated: false,
          stdoutBytes: 12,
          stderrBytes: 0,
        }),
        streamId,
        timestamp: Date.now(),
      };
    })();
    this.streams.set(streamId, gen);
    return { streamId };
  }

  async *output(streamId: string): AsyncGenerator<ToolHostEvent> {
    const gen = this.streams.get(streamId);
    if (!gen) throw new Error('TOOLHOST_STREAM_NOT_FOUND');
    yield* gen;
  }

  async cancel(): Promise<boolean> {
    return false;
  }
}

class TimedOutToolHost implements ToolHost {
  private streams = new Map<string, AsyncGenerator<ToolHostEvent>>();

  async exec(): Promise<ToolHostStream> {
    const streamId = randomUUID();
    const gen = (async function* () {
      yield {
        type: 'exit',
        data: JSON.stringify({
          streamId,
          ok: false,
          exitCode: null,
          timedOut: true,
          outputTruncated: false,
          stdoutBytes: 0,
          stderrBytes: 0,
        }),
        streamId,
        timestamp: Date.now(),
      };
    })();
    this.streams.set(streamId, gen);
    return { streamId };
  }

  async *output(streamId: string): AsyncGenerator<ToolHostEvent> {
    const gen = this.streams.get(streamId);
    if (!gen) throw new Error('TOOLHOST_STREAM_NOT_FOUND');
    yield* gen;
  }

  async cancel(): Promise<boolean> {
    return false;
  }
}

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
interface CliBridgeCtx {
  bridge: Bridge;
  projectDb: Db;
  globalDb: Db;
  usageManager: UsageManager;
  mockHost: MockToolHost;
  port: number;
  cleanup(): void;
}

async function startCliAgentBridge(): Promise<CliBridgeCtx> {
  const globalDb = createTempDb('global');
  const projectDb = createTempDb('project');
  const usageManager = new UsageManager(globalDb.db);
  const port = await freePort();
  const mockHost = new MockToolHost();
  const bridge = await createTestBridge({
    token: TOKEN,
    port,
    globalDb: globalDb.db,
    projectDb: projectDb.db,
    usageManager,
    toolHost: mockHost,
  });
  return {
    bridge,
    projectDb: projectDb.db,
    globalDb: globalDb.db,
    usageManager,
    mockHost,
    port,
    cleanup() {
      bridge.stop();
      projectDb.cleanup();
      globalDb.cleanup();
    },
  };
}

test('cli profile: kilo buildArgs uses run + prompt + --no-interactive', () => {
  const args = KILO_PROFILE.buildArgs('refactor this function');
  assert.deepEqual(args, ['run', 'refactor this function', '--no-interactive']);
});

test('cli profile: kilo buildArgs supports autoApply and model flags', () => {
  const args = KILO_PROFILE.buildArgs('refactor this', { autoApply: true, model: 'kilo-1' });
  assert.deepEqual(args, ['run', 'refactor this', '--no-interactive', '--auto-apply', '--model', 'kilo-1']);
});

test('cli profile: opencode buildArgs uses run + prompt + --yes', () => {
  const args = OPENCODE_PROFILE.buildArgs('fix the bug');
  assert.deepEqual(args, ['run', 'fix the bug', '--yes']);
});

test('cli profile: opencode buildArgs supports model flag', () => {
  const args = OPENCODE_PROFILE.buildArgs('fix the bug', { model: 'gpt-5' });
  assert.deepEqual(args, ['run', 'fix the bug', '--yes', '--model', 'gpt-5']);
});

test('cli profile: getCliProfile resolves registered adapters', () => {
  assert.equal(getCliProfile('kilo')?.id, 'kilo');
  assert.equal(getCliProfile('opencode')?.id, 'opencode');
  assert.equal(getCliProfile('kilo')?.binary, 'kilo');
  assert.equal(getCliProfile('opencode')?.binary, 'opencode');
  assert.equal(getCliProfile('kilo')?.defaultVersion, '1.0.0');
  assert.equal(getCliProfile('opencode')?.defaultVersion, '1.0.0');
  assert.equal(getCliProfile('unknown'), undefined);
});

test('cli profile: kilo capabilities include refactor', () => {
  assert.ok(KILO_PROFILE.capabilities.includes('code_edit'));
  assert.ok(KILO_PROFILE.capabilities.includes('terminal_exec'));
  assert.ok(KILO_PROFILE.capabilities.includes('refactor'));
});

test('cli profile: opencode capabilities', () => {
  assert.ok(OPENCODE_PROFILE.capabilities.includes('code_edit'));
  assert.ok(OPENCODE_PROFILE.capabilities.includes('terminal_exec'));
  assert.equal(OPENCODE_PROFILE.capabilities.includes('refactor'), false);
});

test('cli agent: kilo prompt is passed as literal argv data (shell meta is data, not injection)', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const adapter = new CliAgentAdapter({ db, toolHost: new SandboxToolHost() });
    // ToolHost spawns without a shell, so shell metacharacters in the prompt
    // are harmless literal data, not a command-injection vector. Preserve the
    // prompt text instead of rejecting ordinary coding prompts.
    const result = await adapter.execute({
      adapterId: 'kilo',
      version: '1.0.0',
      config: { prompt: "test; cat /etc/passwd" },
    });
    assert.equal(result.kind, 'ok', 'prompt with shell meta should be accepted as literal argv');
  } finally {
    cleanup();
  }
});

test('cli agent: shell meta in config options is still rejected', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const adapter = new CliAgentAdapter({ db, toolHost: new SandboxToolHost() });
    const result = await adapter.execute({
      adapterId: 'kilo',
      version: '1.0.0',
      config: { prompt: 'refactor this', model: 'bad; rm -rf /' },
    });
    assert.equal(result.kind, 'rejected');
    assert.ok(result.reason.includes('REJECTED'));
    assert.ok(result.reason.includes('shell meta'));
  } finally {
    cleanup();
  }
});

test('cli agent: disabled adapter is rejected', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    db.run(
      'INSERT INTO cli_adapters (id, version, capabilities_json, enabled) VALUES (?, ?, ?, ?)',
      'disabled-cli', '1.0.0', '[]', 0,
    );
    const adapter = new CliAgentAdapter({ db, toolHost: new SandboxToolHost() });
    const result = await adapter.execute({
      adapterId: 'disabled-cli',
      version: '1.0.0',
      config: { prompt: 'echo hi' },
    });
    assert.equal(result.kind, 'rejected');
    assert.ok(result.reason.includes('REJECTED'));
    assert.ok(result.reason.includes('adapter disabled'));
  } finally {
    cleanup();
  }
});

test('cli agent: host lacking required capability is unsupported', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const adapter = new CliAgentAdapter({ db, toolHost: new SandboxToolHost() });
    const result = await adapter.execute({
      adapterId: 'kilo',
      version: '1.0.0',
      config: { prompt: 'echo hi' },
      requiredCapabilities: ['terminal_exec', 'refactor'],
      hostCapabilities: ['terminal_exec'],
    });
    assert.equal(result.kind, 'unsupported');
    assert.ok(result.reason.includes('missing host capability: refactor'));
  } finally {
    cleanup();
  }
});

test('cli agent: BRIDGE_TOKEN and GEMINI_API_KEY are stripped from subprocess env', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mockHost = new MockToolHost();
    const adapter = new CliAgentAdapter({ db, toolHost: mockHost });
    await adapter.execute({
      adapterId: 'kilo',
      version: '1.0.0',
      config: { prompt: 'echo hi', env: { PATH: '/usr/bin:/bin' } },
    });
    assert.equal(mockHost.execCalls.length, 1);
    const env = mockHost.execCalls[0].env ?? {};
    assert.ok(!('BRIDGE_TOKEN' in env));
    assert.ok(!('GEMINI_API_KEY' in env));
    assert.equal(env.PATH, '/usr/bin:/bin');
  } finally {
    cleanup();
  }
});

test('cli agent: forbidden env keys cause rejection', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const adapter = new CliAgentAdapter({ db, toolHost: new SandboxToolHost() });
    const byToken = await adapter.execute({
      adapterId: 'kilo', version: '1.0.0',
      config: { prompt: 'echo hi', env: { PATH: '/usr/bin', BRIDGE_TOKEN: 'leaked' } },
    });
    assert.equal(byToken.kind, 'rejected');
    assert.ok(byToken.reason.includes('env leak'));

    const byGemini = await adapter.execute({
      adapterId: 'kilo', version: '1.0.0',
      config: { prompt: 'echo hi', env: { PATH: '/usr/bin', GEMINI_API_KEY: 'leaked' } },
    });
    assert.equal(byGemini.kind, 'rejected');
    assert.ok(byGemini.reason.includes('env leak'));
  } finally {
    cleanup();
  }
});

test('cli agent: runaway subprocess triggers KILLED status', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    db.run(
      'INSERT INTO cli_adapters (id, version, capabilities_json, enabled) VALUES (?, ?, ?, ?)',
      'sleep', '1.0.0', '[]', 1,
    );
    const adapter = new CliAgentAdapter({ db, toolHost: new TimedOutToolHost() });
    const result = await adapter.execute({
      adapterId: 'sleep', version: '1.0.0',
      config: { args: ['30'], env: { PATH: '/usr/bin:/bin' }, timeoutMs: 50 },
    });
    assert.equal(result.kind, 'killed');
    assert.ok(result.reason.includes('KILLED'));
  } finally {
    cleanup();
  }
});

test('bridge: cli_agent route streams chat.delta frames and ends with chat.done', async () => {
  const ctx = await startCliAgentBridge();
  try {
    const ws = await connectClient(ctx.port);
    const received: any[] = [];
    ws.on('message', (data) => {
      try { received.push(JSON.parse(data.toString())); } catch { /* ignore */ }
    });
    await hello(ws);

    const content = 'Refactor this function to use async/await.';
    ws.send(
      JSON.stringify({
        v: 1,
        id: 'send-cli-1',
        type: 'chat.send',
        ts: Date.now(),
        payload: { agentId: AGENT_ID, content, route: { kind: 'cli_agent', adapterId: 'kilo', version: '1.0.0', config: {} } },
      }),
    );

    const done = await waitForFrame(ws, (e) => e.type === 'chat.done');
    assert.equal(done.type, 'chat.done');
    assert.equal(done.payload.status, 'completed');
    assert.equal(done.payload.messageId, done.payload.messageId);

    const deltas = received.filter((e) => e.type === 'chat.delta');
    assert.equal(deltas.length, 2, `expected 2 chat.delta frames, got ${deltas.length}`);
    for (const d of deltas) {
      assert.equal(d.payload.blockType, 'code');
      assert.equal(d.payload.done, false);
      assert.equal(d.payload.sessionId, done.payload.sessionId);
      assert.equal(d.payload.messageId, done.payload.messageId);
    }
    const streamed = deltas.map((e) => e.payload.delta).join('');
    assert.equal(streamed, 'chunk-onechunk-two');

    // Argument builder integration: kilo ran with the prompt and non-interactive flag.
    assert.equal(ctx.mockHost.execCalls.length, 1);
    assert.equal(ctx.mockHost.execCalls[0].command, 'kilo');
    assert.deepEqual(ctx.mockHost.execCalls[0].args, ['run', content, '--no-interactive']);

    // Durable persistence of the assistant message with purpose cli_agent usage.
    const messages = ctx.projectDb.query<{ role: string; content: string }>(
      'SELECT role, content FROM messages WHERE session_id = ? ORDER BY seq',
      done.payload.sessionId,
    );
    const assistant = messages.find((m) => m.role === 'assistant');
    assert.ok(assistant, 'assistant message should be persisted');
    assert.equal(assistant.content, 'chunk-onechunk-two');

    const usageRows = ctx.globalDb.query<{ purpose: string; provider: string; route_kind: string }>(
      "SELECT purpose, provider, route_kind FROM usage WHERE purpose = 'cli_agent'",
    );
    assert.equal(usageRows.length, 1);
    assert.equal(usageRows[0].purpose, 'cli_agent');
    assert.equal(usageRows[0].provider, 'kilo');
    assert.equal(usageRows[0].route_kind, 'cli_agent');
    const ledger = ctx.globalDb.query<{route_kind: string; session_id: string; estimated: number}>("SELECT * FROM usage_events WHERE purpose = 'cli_agent'");
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].route_kind, 'cli_agent');
    assert.equal(ledger[0].session_id, done.payload.sessionId);
    assert.equal(ledger[0].estimated, 1);
  } finally {
    ctx.cleanup();
  }
});

test('bridge: cli_agent route requires an approved approvalId before executing', async () => {
  const globalDb = createTempDb('global');
  const projectDb = createTempDb('project');
  const usageManager = new UsageManager(globalDb.db);
  const approvalManager = new ApprovalManager();
  const port = await freePort();
  const mockHost = new MockToolHost();
  const tb = await createTestBridge({
    token: TOKEN,
    port,
    globalDb: globalDb.db,
    projectDb: projectDb.db,
    usageManager,
    toolHost: mockHost,
    approvalManager,
  });
  const cleanup = () => {
    tb.stop();
    projectDb.cleanup();
    globalDb.cleanup();
  };
  try {
    const ws = await connectClient(port);
    const received: any[] = [];
    ws.on('message', (data) => {
      try { received.push(JSON.parse(data.toString())); } catch { /* ignore */ }
    });
    await hello(ws);

    const content = 'Refactor this function.';

    // 1. No approvalId -> APPROVAL_REQUIRED, chat.done failed, no execution.
    ws.send(
      JSON.stringify({
        v: 1,
        id: 'send-cli-no-approve',
        type: 'chat.send',
        ts: Date.now(),
        payload: { agentId: AGENT_ID, content, route: { kind: 'cli_agent', adapterId: 'kilo', version: '1.0.0', config: {} } },
      }),
    );
    const done = await waitForFrame(ws, (e) => e.type === 'chat.done');
    assert.equal(done.type, 'chat.done');
    assert.equal(done.payload.status, 'failed');
    const deltas = received.filter((e) => e.type === 'chat.delta');
    assert.ok(deltas.some((d) => typeof d.payload.delta === 'string' && d.payload.delta.includes('APPROVAL_REQUIRED')));
    assert.equal(mockHost.execCalls.length, 0, 'cli_agent must not execute without an approved approvalId');

    // 2. Request + decide approve an approvalId.
    const approval = tb.bridge.requestApproval({
      approvalId: 'app-cli-1',
      taskId: 'task-cli-1',
      runId: 'run-cli-1',
      kind: 'cli_agent',
      toolName: 'kilo',
      summary: 'Run kilo code edit',
      payload: { adapterId: 'kilo' },
      expiresAt: Date.now() + 1000 * 60,
      policy: 'wake_and_ask',
      notify: true,
    });
    assert.equal(approval.status, 'pending');

    ws.send(
      JSON.stringify({
        v: 1,
        id: 'decide-cli-1',
        type: 'approval.decide',
        ts: Date.now(),
        payload: { approvalId: 'app-cli-1', decision: 'approve', eventId: 'ev-cli-1' },
      }),
    );
    const decided = await waitForFrame(ws, (e) => e.type === 'approval.decided');
    assert.equal(decided.payload.status, 'approved');

    // 3. Retry with approvalId in config -> execution proceeds.
    ws.send(
      JSON.stringify({
        v: 1,
        id: 'send-cli-approved',
        type: 'chat.send',
        ts: Date.now(),
        payload: { agentId: AGENT_ID, content, route: { kind: 'cli_agent', adapterId: 'kilo', version: '1.0.0', config: { approvalId: 'app-cli-1' } } },
      }),
    );
    const done2 = await waitForFrame(ws, (e) => e.type === 'chat.done');
    assert.equal(done2.payload.status, 'completed');
    assert.equal(mockHost.execCalls.length, 1);
    assert.equal(mockHost.execCalls[0].command, 'kilo');
    assert.deepEqual(mockHost.execCalls[0].args, ['run', content, '--no-interactive']);
  } finally {
    cleanup();
  }
});

test('bridge: cli_agent route is rejected when global pause is active', async () => {
  const globalDb = createTempDb('global');
  const projectDb = createTempDb('project');
  const usageManager = new UsageManager(globalDb.db);
  const healthManager = { isPaused: () => true } as any;
  const port = await freePort();
  const mockHost = new MockToolHost();
  const tb = await createTestBridge({
    token: TOKEN,
    port,
    globalDb: globalDb.db,
    projectDb: projectDb.db,
    usageManager,
    toolHost: mockHost,
    healthManager,
  });
  const cleanup = () => {
    tb.stop();
    projectDb.cleanup();
    globalDb.cleanup();
  };
  try {
    const ws = await connectClient(port);
    const received: any[] = [];
    ws.on('message', (data) => {
      try { received.push(JSON.parse(data.toString())); } catch { /* ignore */ }
    });
    await hello(ws);
    const content = 'Refactor this function.';
    ws.send(
      JSON.stringify({
        v: 1,
        id: 'send-cli-pause',
        type: 'chat.send',
        ts: Date.now(),
        payload: { agentId: AGENT_ID, content, route: { kind: 'cli_agent', adapterId: 'kilo', version: '1.0.0', config: {} } },
      }),
    );
    const done = await waitForFrame(ws, (e) => e.type === 'chat.done');
    assert.equal(done.type, 'chat.done');
    assert.equal(done.payload.status, 'failed');
    const deltas = received.filter((e) => e.type === 'chat.delta');
    assert.ok(deltas.some((d) => typeof d.payload.delta === 'string' && d.payload.delta.includes('EXECUTION_PAUSED')));
    assert.equal(mockHost.execCalls.length, 0, 'cli_agent must not execute while paused');
  } finally {
    cleanup();
  }
});

test('bridge: cli_agent approval bound to wrong CLI action is rejected', async () => {
  const globalDb = createTempDb('global');
  const projectDb = createTempDb('project');
  const usageManager = new UsageManager(globalDb.db);
  const approvalManager = new ApprovalManager();
  const port = await freePort();
  const mockHost = new MockToolHost();
  const tb = await createTestBridge({
    token: TOKEN,
    port,
    globalDb: globalDb.db,
    projectDb: projectDb.db,
    usageManager,
    toolHost: mockHost,
    approvalManager,
  });
  const cleanup = () => {
    tb.stop();
    projectDb.cleanup();
    globalDb.cleanup();
  };
  try {
    const ws = await connectClient(port);
    const received: any[] = [];
    ws.on('message', (data) => {
      try { received.push(JSON.parse(data.toString())); } catch { /* ignore */ }
    });
    await hello(ws);
    // Approve an approval for a different tool, then attempt to use it for kilo.
    tb.bridge.requestApproval({
      approvalId: 'app-cli-2',
      taskId: 'task-cli-2',
      runId: 'run-cli-2',
      kind: 'cli_agent',
      toolName: 'send_email',
      summary: 'Send email',
      payload: { adapterId: 'send_email' },
      expiresAt: Date.now() + 1000 * 60,
      policy: 'wake_and_ask',
      notify: true,
    });
    ws.send(
      JSON.stringify({
        v: 1,
        id: 'decide-cli-2',
        type: 'approval.decide',
        ts: Date.now(),
        payload: { approvalId: 'app-cli-2', decision: 'approve', eventId: 'ev-cli-2' },
      }),
    );
    await waitForFrame(ws, (e) => e.type === 'approval.decided');
    ws.send(
      JSON.stringify({
        v: 1,
        id: 'send-cli-mismatch',
        type: 'chat.send',
        ts: Date.now(),
        payload: { agentId: AGENT_ID, content: 'x', route: { kind: 'cli_agent', adapterId: 'kilo', version: '1.0.0', config: { approvalId: 'app-cli-2' } } },
      }),
    );
    const done = await waitForFrame(ws, (e) => e.type === 'chat.done');
    assert.equal(done.type, 'chat.done');
    assert.equal(done.payload.status, 'failed');
    const deltas = received.filter((e) => e.type === 'chat.delta');
    assert.ok(
      deltas.some((d) => typeof d.payload.delta === 'string' && d.payload.delta.includes('not bound to this CLI action')),
    );
    assert.equal(mockHost.execCalls.length, 0, 'cli_agent must not execute with a mismatched approval');
  } finally {
    cleanup();
  }
});
