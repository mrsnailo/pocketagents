import net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { WebSocket } from 'ws';
import { Bridge, type BridgeConfig } from '../../src/bridge/index.ts';
import { Db } from '../../src/db/index.ts';
import { ApprovalManager } from '../../src/approval/index.ts';
import type { ScheduleManager } from '../../src/scheduler/index.ts';
import type { NotesManager } from '../../src/memory/index.ts';
import type { UsageManager } from '../../src/usage/index.ts';
import type { HealthManager } from '../../src/health/index.ts';

export interface TestEnvelope {
  v: number;
  id: string;
  type: string;
  ts: number;
  seq?: number;
  payload: any;
}

export const MIGRATIONS_DIR = resolve(import.meta.dirname, '../../src/db/migrations/global');
export const PROJECT_MIGRATIONS_DIR = resolve(import.meta.dirname, '../../src/db/migrations/project');

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Resolve on the first frame matching `predicate`; rejects after `timeoutMs`. */
export function waitForFrame<T = TestEnvelope>(
  ws: WebSocket,
  predicate: (env: TestEnvelope) => boolean,
  timeoutMs = 5000,
): Promise<T> {
  return new Promise<T>((resolveFrame, reject) => {
    const handler = (data: any) => {
      let env: TestEnvelope;
      try {
        env = JSON.parse(data.toString()) as TestEnvelope;
      } catch {
        return;
      }
      if (!predicate(env)) return;
      clearTimeout(timer);
      ws.removeListener('message', handler);
      resolveFrame(env as T);
    };
    const timer = setTimeout(() => {
      ws.removeListener('message', handler);
      reject(new Error('timeout waiting for frame'));
    }, timeoutMs);
    ws.on('message', handler);
  });
}

async function freePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const address = srv.address();
  if (address === null || typeof address === 'string') throw new Error('failed to allocate test port');
  const { port } = address;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

export interface TestBridge {
  bridge: Bridge;
  port: number;
  token: string;
  /** Connect an authorized client (or pass a token to exercise auth failure). */
  connect(token?: string): Promise<WebSocket>;
  stop(): void;
}

import type { SkillManager } from '../../src/skills/index.ts';
import type { SkillInstaller } from '../../src/skills/install.ts';
import type { McpManager } from '../../src/mcp/index.ts';
import type { ToolGateway } from '../../src/tools/gateway.ts';
import type { ConfigManager } from '../../src/config/index.ts';
import type { ToolHost } from '../../adapters/toolhost/index.ts';
import type { SteeringManager } from '../../src/steering/index.ts';
import type { ProjectManager } from '../../src/projects/manager.ts';

export interface TestBridgeOptions {
  token?: string;
  port?: number;
  spillDir?: string;
  approvalManager?: ApprovalManager;
  scheduleManager?: ScheduleManager;
  notesManager?: NotesManager;
  usageManager?: UsageManager;
  healthManager?: HealthManager;
  skillManager?: SkillManager;
  skillsInstaller?: SkillInstaller;
  mcpManager?: McpManager;
  toolGateway?: ToolGateway;
  configManager?: ConfigManager;
  toolHost?: ToolHost;
  globalDb?: Db;
  projectDb?: Db;
  projectId?: string;
  projectManager?: ProjectManager;
  steeringManager?: SteeringManager;
  setProjectRemote?: BridgeConfig['setProjectRemote'];
}

/** Start a loopback Bridge on an ephemeral port and track its client sockets. */
export async function createTestBridge(options: TestBridgeOptions = {}): Promise<TestBridge> {
  const token = options.token ?? 'test-token';
  const port = options.port ?? (await freePort());
  const config: BridgeConfig = {
    port,
    host: '127.0.0.1',
    token,
    spillDir: options.spillDir,
    approvalManager: options.approvalManager,
    scheduleManager: options.scheduleManager,
    notesManager: options.notesManager,
    usageManager: options.usageManager,
    healthManager: options.healthManager,
    skillManager: options.skillManager,
    skillsInstaller: options.skillsInstaller,
    mcpManager: options.mcpManager,
    toolGateway: options.toolGateway,
    configManager: options.configManager,
    toolHost: options.toolHost,
    globalDb: options.globalDb,
    projectDb: options.projectDb,
    projectManager: options.projectManager,
    projectId: options.projectId ?? 'default',
    steeringManager: options.steeringManager,
    setProjectRemote: options.setProjectRemote,
  };
  const bridge = new Bridge(config);
  bridge.start();
  await delay(50);

  const sockets: WebSocket[] = [];
  return {
    bridge,
    port,
    token,
    async connect(asToken = token) {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { 'x-token': asToken } });
      await new Promise<void>((resolveOpen, rejectOpen) => {
        ws.once('open', () => resolveOpen());
        ws.once('error', rejectOpen);
      });
      sockets.push(ws);
      return ws;
    },
    stop() {
      for (const ws of sockets) {
        try {
          ws.close();
        } catch {
          /* already closed */
        }
      }
      bridge.stop();
    },
  };
}

export interface TestDb {
  db: Db;
  dir: string;
  path: string;
  cleanup(): void;
}

/** Create an isolated on-disk SQLite database with the specified migrations applied. */
export function createTempDb(scope: 'global' | 'project' = 'global'): TestDb {
  const dir = mkdtempSync(join(tmpdir(), 'pa-test-'));
  const path = join(dir, `${scope}.db`);
  const migrationsDir = scope === 'project' ? PROJECT_MIGRATIONS_DIR : MIGRATIONS_DIR;
  const db = new Db({ path, migrationsDir });
  return {
    db,
    dir,
    path,
    cleanup() {
      try {
        db.close();
      } catch {
        /* already closed */
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
