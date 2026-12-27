import assert from 'node:assert';
import { describe, it, beforeEach, afterEach } from 'node:test';
import { ToolGateway } from '../../src/tools/gateway.ts';
import { ApprovalManager } from '../../src/approval/index.ts';
import { ApprovalStore } from '../../src/approval/store.ts';
import { McpManager, InMemorySecretStore } from '../../src/mcp/index.ts';
import { UsageManager } from '../../src/usage/index.ts';
import { DbConfigManager } from '../../src/config/index.ts';
import { createTempDb } from '../helpers/test-utils.ts';

describe('ToolGateway browser_task approval isolation', () => {
  let globalDb: any;
  let projectDb: any;
  let globalDbCleanup: () => void;
  let projectDbCleanup: () => void;
  let approvalManager: ApprovalManager;
  let mcpManager: any;
  let toolGateway: ToolGateway;
  let browserServerId: string;
  let gitServerId: string;

  beforeEach(() => {
    const globalDbObj = createTempDb('global');
    globalDb = globalDbObj.db;
    globalDbCleanup = globalDbObj.cleanup;
    const projectDbObj = createTempDb('project');
    projectDb = projectDbObj.db;
    projectDbCleanup = projectDbObj.cleanup;

    const now = Date.now();
    globalDb.run(`INSERT OR IGNORE INTO projects (id, name, created_at) VALUES ('proj-tg', 'TG Project', ?)`, now);
    const agentId = 'agent-1';
    globalDb.run(
      `INSERT INTO agents (id, project_id, name, description, instructions, created_at, updated_at)
       VALUES (?, 'proj-tg', 'TG Agent', 'Desc', 'instructions', ?, ?)`,
      agentId, now, now
    );

    const approvalStore = new ApprovalStore(globalDb);
    approvalManager = new ApprovalManager(60_000, approvalStore);
    const secretStore = new InMemorySecretStore();
    const mcpManager = new McpManager(globalDb, secretStore);
    const configManager = new DbConfigManager(globalDb);
    const usageManager = new UsageManager(globalDb);

    toolGateway = new ToolGateway({
      db: globalDb,
      mcpManager,
      usageManager,
      approvalManager,
      configManager,
    });

    // Set registration lookup for mcpManager to use gateway's tool registration
    mcpManager.setRegistrationLookup((serverId, tool) => toolGateway.toolRegistration(serverId, tool));

    // Register browser server with tool definitions in MCP manager
    const browserToolDefs = [
      { name: 'browser_open', description: '', inputSchema: { type: 'object', properties: {} } },
      { name: 'browser_snapshot', description: '', inputSchema: { type: 'object', properties: {} } },
      { name: 'browser_act', description: '', inputSchema: { type: 'object', properties: {} } },
      { name: 'browser_navigate', description: '', inputSchema: { type: 'object', properties: {} } },
      { name: 'browser_wait', description: '', inputSchema: { type: 'object', properties: {} } },
      { name: 'browser_screenshot', description: '', inputSchema: { type: 'object', properties: {} } },
      { name: 'browser_request_takeover', description: '', inputSchema: { type: 'object', properties: {} } },
      { name: 'browser_close', description: '', inputSchema: { type: 'object', properties: {} } },
    ];
    mcpManager.registerBundledServer('browser', browserToolDefs, async () => ({ ok: false, error: 'NOT_IMPLEMENTED' }));

    const browserServer = mcpManager.upsertServer({ name: 'browser', kind: 'bundled', enabled: true });
    browserServerId = browserServer.serverId;
    // Grant side-effecting browser tools to the agent
    mcpManager.attachServerForAgent(agentId, browserServerId, ['browser_act', 'browser_navigate', 'browser_request_takeover', 'browser_open', 'browser_snapshot', 'browser_wait', 'browser_screenshot', 'browser_close']);

    // Register git server
    const gitServer = mcpManager.upsertServer({ name: 'git', kind: 'bundled', enabled: true });
    gitServerId = gitServer.serverId;
    mcpManager.enableServerForAgent(agentId, gitServerId);

    // Register browser read-only tools as non-side-effecting
    toolGateway.registerTool(browserServerId, 'browser_snapshot', { sideEffecting: false, mutatesProject: false });
    toolGateway.registerTool(browserServerId, 'browser_wait', { sideEffecting: false, mutatesProject: false });
    toolGateway.registerTool(browserServerId, 'browser_screenshot', { sideEffecting: false, mutatesProject: false });
    toolGateway.registerTool(browserServerId, 'browser_close', { sideEffecting: false, mutatesProject: false });
    // Side-effecting browser tools
    toolGateway.registerTool(browserServerId, 'browser_open', { sideEffecting: false, mutatesProject: false });
    toolGateway.registerTool(browserServerId, 'browser_navigate', { sideEffecting: true, mutatesProject: false });
    toolGateway.registerTool(browserServerId, 'browser_act', { sideEffecting: true, mutatesProject: false });
    toolGateway.registerTool(browserServerId, 'browser_request_takeover', { sideEffecting: true, mutatesProject: false });

    // Cleanup
    return () => {
      globalDbObj.cleanup();
      projectDbObj.cleanup();
    };
  });

  describe('browser_task approval', () => {
    it('authorizes browser_navigate with matching taskId', async () => {
      const approvalId = 'ap-1';
      const taskId = 'task-1';
      approvalManager.request({
        approvalId, kind: 'browser_task', toolName: 'browser_task',
        summary: 'test', payload: { taskId, goal: 'test', domains: ['example.com'], space: 'owner', durationMin: 15, url: 'https://example.com' },
        policy: 'wake_and_ask', notify: true
      });
      approvalManager.decide(approvalId, 'approve');

      const result = await toolGateway.callTool('agent-1', browserServerId, 'browser_navigate', { taskId, url: 'https://example.com' }, { approvalId });
      assert.strictEqual(result.ok, true);
    });

    it('authorizes browser_act with matching taskId', async () => {
      const approvalId = 'ap-1';
      const taskId = 'task-1';
      approvalManager.request({
        approvalId, kind: 'browser_task', toolName: 'browser_task',
        summary: 'test', payload: { taskId, goal: 'test', domains: ['example.com'], space: 'owner', durationMin: 15, url: 'https://example.com' },
        policy: 'wake_and_ask', notify: true
      });
      approvalManager.decide(approvalId, 'approve');

      const result = await toolGateway.callTool('agent-1', browserServerId, 'browser_act', { taskId, ref: 'e1', kind: 'click' }, { approvalId });
      assert.strictEqual(result.ok, true);
    });

    it('authorizes browser_request_takeover with matching taskId', async () => {
      const approvalId = 'ap-1';
      const taskId = 'task-1';
      approvalManager.request({
        approvalId, kind: 'browser_task', toolName: 'browser_task',
        summary: 'test', payload: { taskId, goal: 'test', domains: ['example.com'], space: 'owner', durationMin: 15, url: 'https://example.com' },
        policy: 'wake_and_ask', notify: true
      });
      approvalManager.decide(approvalId, 'approve');

      const result = await toolGateway.callTool('agent-1', browserServerId, 'browser_request_takeover', { taskId, reason: 'login' }, { approvalId });
      assert.strictEqual(result.ok, true);
    });

    it('rejects browser_navigate with wrong taskId', async () => {
      const approvalId = 'ap-1';
      approvalManager.request({
        approvalId, kind: 'browser_task', toolName: 'browser_task',
        summary: 'test', payload: { taskId: 'task-1', goal: 'test', domains: ['example.com'], space: 'owner', durationMin: 15, url: 'https://example.com' },
        policy: 'wake_and_ask', notify: true
      });
      approvalManager.decide(approvalId, 'approve');

      const result = await toolGateway.callTool('agent-1', browserServerId, 'browser_navigate', { taskId: 'task-2', url: 'https://example.com' }, { approvalId });
      assert.strictEqual(result.ok, false);
      assert.strictEqual(result.error, 'APPROVAL_INVALID_OR_NOT_APPROVED');
    });

    it('rejects browser_act with wrong taskId', async () => {
      const approvalId = 'ap-1';
      approvalManager.request({
        approvalId, kind: 'browser_task', toolName: 'browser_task',
        summary: 'test', payload: { taskId: 'task-1', goal: 'test', domains: ['example.com'], space: 'owner', durationMin: 15, url: 'https://example.com' },
        policy: 'wake_and_ask', notify: true
      });
      approvalManager.decide(approvalId, 'approve');

      const result = await toolGateway.callTool('agent-1', browserServerId, 'browser_act', { taskId: 'task-2', ref: 'e1', kind: 'click' }, { approvalId });
      assert.strictEqual(result.ok, false);
      assert.strictEqual(result.error, 'APPROVAL_INVALID_OR_NOT_APPROVED');
    });

    it('rejects browser_request_takeover with wrong taskId', async () => {
      const approvalId = 'ap-1';
      approvalManager.request({
        approvalId, kind: 'browser_task', toolName: 'browser_task',
        summary: 'test', payload: { taskId: 'task-1', goal: 'test', domains: ['example.com'], space: 'owner', durationMin: 15, url: 'https://example.com' },
        policy: 'wake_and_ask', notify: true
      });
      approvalManager.decide(approvalId, 'approve');

      const result = await toolGateway.callTool('agent-1', browserServerId, 'browser_request_takeover', { taskId: 'task-2', reason: 'login' }, { approvalId });
      assert.strictEqual(result.ok, false);
      assert.strictEqual(result.error, 'APPROVAL_INVALID_OR_NOT_APPROVED');
    });

    it('rejects git_commit with browser_task approval', async () => {
      const approvalId = 'ap-1';
      approvalManager.request({
        approvalId, kind: 'browser_task', toolName: 'browser_task',
        summary: 'test', payload: { taskId: 'task-1', goal: 'test', domains: ['example.com'], space: 'owner', durationMin: 15, url: 'https://example.com' },
        policy: 'wake_and_ask', notify: true
      });
      approvalManager.decide(approvalId, 'approve');

      const result = await toolGateway.callTool('agent-1', gitServerId, 'git_commit', { message: 'test' }, { approvalId });
      assert.strictEqual(result.ok, false);
      assert.strictEqual(result.error, 'APPROVAL_INVALID_OR_NOT_APPROVED');
    });

    it('rejects browser_navigate with git approval', async () => {
      const approvalId = 'ap-1';
      approvalManager.request({
        approvalId, kind: 'browser_action', toolName: 'git_commit',
        summary: 'test', payload: {}, policy: 'wake_and_ask', notify: true
      });
      approvalManager.decide(approvalId, 'approve');

      const result = await toolGateway.callTool('agent-1', browserServerId, 'browser_navigate', { taskId: 'task-1', url: 'https://example.com' }, { approvalId });
      assert.strictEqual(result.ok, false);
      assert.strictEqual(result.error, 'APPROVAL_INVALID_OR_NOT_APPROVED');
    });
  });

  describe('browser_commit approval', () => {
    it('authorizes matching browser_act with matching taskId, ref, kind', async () => {
      const approvalId = 'ap-commit-1';
      const taskId = 'task-1';
      approvalManager.request({
        approvalId, kind: 'browser_commit', toolName: 'browser_act',
        summary: 'test', payload: { taskId, ref: 'e1', kind: 'click' },
        policy: 'wake_and_ask', notify: true
      });
      approvalManager.decide(approvalId, 'approve');

      const result = await toolGateway.callTool('agent-1', browserServerId, 'browser_act', { taskId, ref: 'e1', kind: 'click' }, { approvalId });
      assert.strictEqual(result.ok, true);
    });

    it('rejects with wrong ref', async () => {
      const approvalId = 'ap-commit-1';
      const taskId = 'task-1';
      approvalManager.request({
        approvalId, kind: 'browser_commit', toolName: 'browser_act',
        summary: 'test', payload: { taskId, ref: 'e1', kind: 'click' },
        policy: 'wake_and_ask', notify: true
      });
      approvalManager.decide(approvalId, 'approve');

      const result = await toolGateway.callTool('agent-1', browserServerId, 'browser_act', { taskId, ref: 'e2', kind: 'click' }, { approvalId });
      assert.strictEqual(result.ok, false);
      assert.strictEqual(result.error, 'APPROVAL_INVALID_OR_NOT_APPROVED');
    });

    it('rejects with wrong kind', async () => {
      const approvalId = 'ap-commit-1';
      const taskId = 'task-1';
      approvalManager.request({
        approvalId, kind: 'browser_commit', toolName: 'browser_act',
        summary: 'test', payload: { taskId, ref: 'e1', kind: 'click' },
        policy: 'wake_and_ask', notify: true
      });
      approvalManager.decide(approvalId, 'approve');

      const result = await toolGateway.callTool('agent-1', browserServerId, 'browser_act', { taskId, ref: 'e1', kind: 'fill' }, { approvalId });
      assert.strictEqual(result.ok, false);
      assert.strictEqual(result.error, 'APPROVAL_INVALID_OR_NOT_APPROVED');
    });

    it('rejects with wrong taskId', async () => {
      const approvalId = 'ap-commit-1';
      approvalManager.request({
        approvalId, kind: 'browser_commit', toolName: 'browser_act',
        summary: 'test', payload: { taskId: 'task-1', ref: 'e1', kind: 'click' },
        policy: 'wake_and_ask', notify: true
      });
      approvalManager.decide(approvalId, 'approve');

      const result = await toolGateway.callTool('agent-1', browserServerId, 'browser_act', { taskId: 'task-2', ref: 'e1', kind: 'click' }, { approvalId });
      assert.strictEqual(result.ok, false);
      assert.strictEqual(result.error, 'APPROVAL_INVALID_OR_NOT_APPROVED');
    });

    it('rejects git_commit with browser_commit approval', async () => {
      const approvalId = 'ap-commit-1';
      approvalManager.request({
        approvalId, kind: 'browser_commit', toolName: 'browser_act',
        summary: 'test', payload: { taskId: 'task-1', ref: 'e1', kind: 'click' },
        policy: 'wake_and_ask', notify: true
      });
      approvalManager.decide(approvalId, 'approve');

      const result = await toolGateway.callTool('agent-1', gitServerId, 'git_commit', { message: 'test' }, { approvalId });
      assert.strictEqual(result.ok, false);
      assert.strictEqual(result.error, 'APPROVAL_INVALID_OR_NOT_APPROVED');
    });

    // TODO: Implement commit approval consumption tracking (spec §3.6)
    // it('rejects reuse of consumed commit approval', async () => { ... });
  });

  describe('read-only browser tools', () => {
    it('allows browser_snapshot without approval', async () => {
      const result = await toolGateway.callTool('agent-1', browserServerId, 'browser_snapshot', { taskId: 'task-1' }, {});
      // Returns error because task doesn't exist, but not APPROVAL_REQUIRED
      assert.notStrictEqual(result.error, 'APPROVAL_REQUIRED');
    });

    it('allows browser_wait without approval', async () => {
      const result = await toolGateway.callTool('agent-1', browserServerId, 'browser_wait', { taskId: 'task-1' }, {});
      assert.notStrictEqual(result.error, 'APPROVAL_REQUIRED');
    });

    it('allows browser_screenshot without approval', async () => {
      const result = await toolGateway.callTool('agent-1', browserServerId, 'browser_screenshot', { taskId: 'task-1' }, {});
      assert.notStrictEqual(result.error, 'APPROVAL_REQUIRED');
    });

    it('allows browser_close without approval', async () => {
      const result = await toolGateway.callTool('agent-1', browserServerId, 'browser_close', { taskId: 'task-1' }, {});
      assert.notStrictEqual(result.error, 'APPROVAL_REQUIRED');
    });
  });
});