export * from './skills/index.js';
export * from './memory/index.js';
export * from './memory/embeddings.js';
export * from './usage/index.js';
export * from './health/index.js';
export * from './mcp/index.js';
export * from './tools/gateway.js';
export * from './config/index.js';
export * from '../adapters/toolhost/index.js';
export * from './tools/git/index.js';
export * from './skills/reach.js';

import { resolve } from 'node:path';
import { existsSync, mkdirSync } from 'node:fs';
import { Bridge } from './bridge/index.js';
import { Db } from './db/index.js';
import { findMigrationsDir } from './db/migrations-dir.js';
import { ProjectManager } from './projects/manager.js';
import { pruneEmptySessions } from './projects/sessions.js';
import { seedBuiltInAgents } from './agents/defaults.js';
import { ApprovalManager } from './approval/index.js';
import { ApprovalStore } from './approval/store.js';
import { ScheduleManager } from './scheduler/index.js';
import { NotesManager } from './memory/index.js';
import { createMemoryTools, MEMORY_SERVER_NAME } from './memory/tools.js';
import { createSetupTools, SETUP_SERVER_NAME } from './setup/index.ts';
import { SetupChangeStore } from './setup/changes.ts';
import { createCalendarService, CALENDAR_SERVER_NAME } from './calendar/index.js';
import { createMailService, MAIL_SERVER_NAME } from './mail/index.js';
import { UsageManager } from './usage/index.js';
import { HealthManager } from './health/index.js';
import { SkillManager } from './skills/index.js';
import { seedBuiltinSkills } from './skills/builtin.js';
import { SkillInstaller } from './skills/install.js';
import { McpManager, InMemorySecretStore } from './mcp/index.js';
import { McpOAuthFlow } from './mcp/oauth-flow.js';
import { SecretCustody } from './secrets/custody.js';
import { ToolGateway } from './tools/gateway.js';
import { DbConfigManager } from './config/index.js';
import { CompositeToolHost } from './adapters/toolhost/index.js';
import { SandboxToolHost } from '../adapters/toolhost/index.js';
import { webSearchTool, WebSearchTool, type WebSearchArgs, type WebSearchConfig } from './tools/index.js';
import { SteeringManager } from './steering/index.js';
import { Router } from './router/index.js';
import { runModelGroupsCli, readModelGroupsConfigFile, persistModelGroupsConfig } from './cli/model-groups.js';
import { GitTool } from './tools/git/index.js';
import { createGitAgentTools, GIT_NETWORK_TOOLS } from './tools/git/agent-tools.js';
import { GitRunner, gitInstallationFromEnv, initRepository, createInitialCommit, commitAll, workspacesRootFromEnv, DEFAULT_OWNER_IDENTITY, type GitIdentity } from './git/index.js';
import { setupGitProjects } from './git/projects-setup.js';
import { setProjectRemote } from './git/project-remote.js';
import { ChatsService } from './projects/chats.js';
import { setupGitAccounts } from './git/accounts-setup.js';
import { logEvent } from './logger.js';
import { AgentReachSkill } from './skills/reach.js';
import { BrowserTaskStore, createBrowserTaskStore } from './browser/tasks.js';
import { createBrowserTools, createBrowserApprovalScope } from './browser/tools.js';
import { registerBrowserServer } from './browser/register.js';
import { browserToolDescriptions, browserToolSchemas } from './browser/schemas.js';
import { WorkspaceBackupService } from './bridge/workspace-backup.js';
import { recoverInterruptedImports } from './backup/import.js';
import runtimePackage from '../package.json' with { type: 'json' };

// Config commands also run from the single embedded bundle and never need a bridge token.
if (process.argv[2] === 'config') {
  process.exit(runModelGroupsCli(process.argv.slice(3)));
}
// Validate external config before opening/migrating either database or starting sockets.
const startupModelGroupsConfig = process.env.POCKETAGENTS_CONFIG
  ? readModelGroupsConfigFile(resolve(process.env.POCKETAGENTS_CONFIG))
  : undefined;

const token = process.env.BRIDGE_TOKEN;
if (!token) throw new Error('BRIDGE_TOKEN required');
const host = process.env.BRIDGE_HOST ?? '127.0.0.1';
if (host !== '127.0.0.1' && host !== 'localhost') {
  throw new Error('Networking rule violation: BRIDGE_HOST must be 127.0.0.1 loopback only');
}

const dataDir = process.env.DATA_DIR ?? './data';
if (dataDir !== ':memory:' && !existsSync(dataDir)) {
  try {
    mkdirSync(dataDir, { recursive: true });
  } catch {
    /* best effort */
  }
}

// A workspace restore interrupted by a crash is finished or undone before any database opens.
if (dataDir !== ':memory:') {
  for (const r of recoverInterruptedImports(workspacesRootFromEnv(), resolve(dataDir))) {
    logEvent({ level: 'warn', msg: 'backup.recovered_interrupted', state: r.state });
  }
}

const globalDbPath = dataDir === ':memory:' ? ':memory:' : resolve(dataDir, 'global.db');
const projectDbPath = dataDir === ':memory:' ? ':memory:' : resolve(dataDir, 'project.db');

const globalDb = new Db({
  path: globalDbPath,
  migrationsDir: findMigrationsDir('global'),
});

const projectDb = new Db({
  path: projectDbPath,
  migrationsDir: findMigrationsDir('project'),
});

const configManager = new DbConfigManager(globalDb);

// Git (G0): the bundled binary on Android, system git on hosts. GitRunner is the only
// component that executes git; ToolHost no longer allows it.
const gitInstallation = gitInstallationFromEnv();
// Commit identity (G1 §4.3): the project's account, else the default GitHub account,
// else config `git.identity`, else the G0 default.
const gitRunner = new GitRunner(gitInstallation, { identity: (ctx) => gitAccounts.identityFor(ctx.root) ?? ownerGitIdentity() });
// G1: in-memory credentials (restored from the Android Keystore via secrets.set), the
// credential-helper broker and GitHub/PAT sign-in frames.
const gitAccounts = setupGitAccounts({ runner: gitRunner, installation: gitInstallation, config: configManager, log: logEvent });
logEvent({ level: 'info', msg: 'git.installation', kind: gitInstallation.kind, available: gitInstallation.binary !== null });

/** Owner commit identity from config `git.identity` ({name,email}); default otherwise. */
function ownerGitIdentity(): GitIdentity {
  try {
    const raw = configManager.getConfig('git.identity');
    if (raw) {
      const parsed = JSON.parse(raw) as { config?: Partial<GitIdentity> } & Partial<GitIdentity>;
      const value = parsed.config ?? parsed;
      if (typeof value.name === 'string' && typeof value.email === 'string') return { name: value.name, email: value.email };
    }
  } catch {
    /* fall back to the default identity */
  }
  return DEFAULT_OWNER_IDENTITY;
}

const projectManager = new ProjectManager(globalDb, {
  workspacesRoot: workspacesRootFromEnv(),
  initRepository: (dir) => initRepository(gitRunner, dir),
  createInitialCommit: (dir) => createInitialCommit(gitRunner, dir),
  commitAll: (dir, message) => commitAll(gitRunner, dir, message),
});

// G2/G2.5: clone jobs, project git state, session worktrees and the GitHub repo picker.
const gitProjects = setupGitProjects({
  runner: gitRunner,
  projects: projectManager,
  config: configManager,
  accessToken: (accountRef) => gitAccounts.accessToken(accountRef),
  activeProjectId: () => bridge.activeProjectId,
  log: logEvent,
});
// Remote operations and commit identity in a project use that project's account (G1).
gitAccounts.setProjectAccountResolver((root) => gitProjects.accountRefForPath(root));

// The app data directory (databases) is never a workspace: repoint legacy projects to
// their own empty workspace. Nothing on disk is moved or deleted.
for (const m of projectManager.migrateLegacyWorkspaces(dataDir)) {
  logEvent({ level: 'info', msg: 'projects.workspace.migrated', projectId: m.projectId });
  const migrated = projectManager.getProject(m.projectId);
  const error = migrated ? await projectManager.ensureRepository(migrated) : undefined;
  if (error) logEvent({ level: 'warn', msg: 'projects.workspace.git_init_failed', projectId: m.projectId, error });
}

// Ensure a default project exists so the runtime always has an active project
// to scope sessions, messages, notes and tasks against.
const existingProjects = projectManager.listProjects();
let defaultProject = existingProjects[0];
if (!defaultProject) {
  const created = await projectManager.createProjectWithRepository({ name: 'Default', type: 'git_repo' });
  if (created.repoError) logEvent({ level: 'warn', msg: 'projects.default.git_init_failed', error: created.repoError });
  defaultProject = created;
}

const projectId = process.env.PROJECT_ID ?? defaultProject.id;
if (!projectManager.getProject(projectId)) throw new Error(`PROJECT_NOT_FOUND: ${projectId}`);
seedBuiltInAgents(globalDb, projectId);
// Sessions belong to one project. Older builds created empty copies of a chat
// in whichever project was active on resync; drop those (never a session that
// holds a message) so they stop hiding the real conversation.
for (const project of projectManager.listProjects()) {
  try {
    const removed = pruneEmptySessions(projectManager.openProjectDb(project.id), Date.now() - 60 * 60_000);
    if (removed > 0) logEvent({ level: 'info', msg: 'sessions.empty_pruned', projectId: project.id, removed });
  } catch (error) {
    logEvent({ level: 'warn', msg: 'sessions.empty_prune_failed', projectId: project.id, error: error instanceof Error ? error.message : String(error) });
  }
}

const approvalStore = new ApprovalStore(globalDb);
const approvalManager = new ApprovalManager(30 * 60 * 1000, approvalStore);
const scheduleManager = new ScheduleManager(projectDb, projectId);
const notesManager = new NotesManager(projectDb, projectId);
const usageManager = new UsageManager(globalDb);
const steeringManager = new SteeringManager();
const healthManager = new HealthManager(globalDbPath);
const skillManager = new SkillManager(globalDb);
// R2: built-in skills (browser-operator, git-workflow) are stored like installed ones; a new
// runtime version adds a skill version.
try { seedBuiltinSkills(skillManager, globalDb); } catch (error) { logEvent({ level: 'warn', msg: 'skills.builtin.seed_failed', error: error instanceof Error ? error.message : String(error) }); }
const skillsInstaller = new SkillInstaller(globalDb, skillManager, { fetchImpl: fetch });
const secretStore = new InMemorySecretStore();
const mcpManager = new McpManager(globalDb, secretStore);
// One secret store (R3): non-provider secrets are persisted by the app's Keystore store.
const secretCustody = new SecretCustody(mcpManager, { log: logEvent });
mcpManager.setSecretCustody(secretCustody);
// MCP OAuth sign-in (R3): tokens live in the same store and are refreshed when due.
const mcpOAuth = new McpOAuthFlow(mcpManager, {
  confirmed: (name) => secretCustody.confirmed(name),
  clientMetadataUrl: () => configManager.getConfig('mcp.oauth.client_metadata_url'),
  log: logEvent,
});
mcpManager.setOAuthTokenProvider(mcpOAuth.accessToken);
if (startupModelGroupsConfig) {
  persistModelGroupsConfig(configManager, startupModelGroupsConfig, 'startup:config-file');
}
const toolGateway = new ToolGateway({
  db: globalDb,
  mcpManager,
  usageManager,
  approvalManager,
  configManager,
});

// Register the built-in read-only web_search tool as a bundled MCP server so it
// is discoverable via ToolGateway.searchTools for any agent that enables it.
// Reads saved provider/credential config so Settings selections take effect.
const webSearchServer = mcpManager.upsertServer({
  name: 'web-search',
  kind: 'bundled',
  enabled: true,
});
toolGateway.registerTool(webSearchServer.serverId, 'web_search', {
  sideEffecting: false,
  mutatesProject: false,
});
toolGateway.registerTool('web-search', 'web_search', {
  sideEffecting: false,
  mutatesProject: false,
});

// M1 seed-once (DR6): attach the bundled read-only web-search server to every
// existing agent so the chat tool loop can discover it. The marker is written
// once — an owner detachment afterwards is never re-attached or overwritten.
if (configManager.getConfig('mcp.seed.v1') === null) {
  const seedAgents = globalDb.query<{ id: string }>('SELECT id FROM agents');
  for (const agent of seedAgents) {
    // Empty per-agent grant = read tools only (write tools stay opt-in).
    mcpManager.attachServerForAgent(agent.id, webSearchServer.serverId);
  }
  configManager.setConfig('mcp.seed.v1', JSON.stringify({ webSearchAttachedAt: Date.now() }), 'seed:m1');
}

mcpManager.registerBundledServer('web-search', [webSearchTool.definition], async (_tool, args) => {
  const configJson = configManager.getConfig('tool.web_search');
  const wsConfig: WebSearchConfig = {};
  let provider: string | undefined;
  if (configJson) {
    try {
      const parsed = JSON.parse(configJson);
      const cfg = parsed.config ?? parsed;
      if (cfg.provider) {
        wsConfig.provider = cfg.provider;
        provider = cfg.provider;
      }
      if (cfg.provider === 'brave') wsConfig.braveApiKey = mcpManager.getSecret('brave_api_key');
      if (cfg.provider === 'tavily') wsConfig.tavilyApiKey = mcpManager.getSecret('tavily_api_key');
    } catch {}
  }
  // AUTO: load whichever credential exists (even with no stored config)
  if (!provider || provider === 'auto') {
    if (mcpManager.getSecret('brave_api_key')) {
      provider = 'brave';
      wsConfig.provider = 'brave';
      wsConfig.braveApiKey = mcpManager.getSecret('brave_api_key');
    } else if (mcpManager.getSecret('tavily_api_key')) {
      provider = 'tavily';
      wsConfig.provider = 'tavily';
      wsConfig.tavilyApiKey = mcpManager.getSecret('tavily_api_key');
    }
  }
  // Reject explicit provider with missing credentials instead of silent fallback
  if (provider === 'brave' && !wsConfig.braveApiKey) {
    return { ok: false, serverId: 'web-search', tool: 'web_search', error: 'BRAVE_API_KEY_MISSING' };
  }
  if (provider === 'tavily' && !wsConfig.tavilyApiKey) {
    return { ok: false, serverId: 'web-search', tool: 'web_search', error: 'TAVILY_API_KEY_MISSING' };
  }
  const tool = new WebSearchTool(wsConfig);
  return tool.execute(args as WebSearchArgs);
});

// Git tools (G0–G4): typed wrappers over GitRunner. Each call resolves the chat session's
// worktree (or the project checkout); push/merge/PR/sync asks are kind-scoped (G3).
const gitTool = new GitTool({ workspaceDir: () => bridge.resolveActiveWorkspaceRoot(), runner: gitRunner });
const gitAgentTools = createGitAgentTools({
  runner: gitRunner,
  gitTool,
  remote: gitProjects.remote,
  github: gitProjects.github,
  projects: projectManager,
  store: gitProjects.store,
  worktrees: gitProjects.worktrees,
  projectOfSession: (sessionId) => gitProjects.service.projectOfSession(sessionId),
  activeProjectId: () => bridge.activeProjectId,
  approval: (approvalId) => approvalManager.get(approvalId),
  agentName: (agentId) => (agentId ? bridge.agentDisplayName(agentId) : undefined),
  config: configManager,
});
const gitServer = mcpManager.upsertServer({
  name: 'git',
  kind: 'bundled',
  enabled: true,
});
for (const registration of gitAgentTools.registrations) {
  toolGateway.registerTool(gitServer.serverId, registration.tool, {
    ...registration,
    ...(GIT_NETWORK_TOOLS.has(registration.tool) ? { timeoutMs: 4 * 60_000 } : {}),
  });
}
// Git grants saved before these tools existed: agents with Git get the newer read tools,
// agents that may push also get git_remote_set (which still asks the owner every time).
mcpManager.extendBundledGrants('git', 'git_status', ['git_remote_list', 'github_repo_list', 'git_list_files']);
mcpManager.extendBundledGrants('git', 'git_push', ['git_remote_set']);
toolGateway.registerApprovalBuilder(gitServer.serverId, gitAgentTools.buildApproval);
toolGateway.registerApprovalScope(gitServer.serverId, gitAgentTools.approvalScope);
mcpManager.registerBundledServer('git', [...gitAgentTools.definitions], gitAgentTools.handler);

// Memory tools: save/search notes in the chat's project (the Memory tab's notes). The
// owner switches Memory on per agent; it is never attached by a seed.
const memoryTools = createMemoryTools({
  notesFor: (id) => bridge.notesFor(id),
  projectOfSession: (sessionId) => gitProjects.service.projectOfSession(sessionId),
  activeProjectId: () => bridge.activeProjectId,
  config: configManager,
});
const memoryServer = mcpManager.upsertServer({ name: MEMORY_SERVER_NAME, kind: 'bundled', enabled: true });
for (const registration of memoryTools.registrations) {
  toolGateway.registerTool(memoryServer.serverId, registration.tool, registration);
}
mcpManager.registerBundledServer(MEMORY_SERVER_NAME, [...memoryTools.definitions], memoryTools.handler);

// Self-setup (R6): agents propose skills (later MCP servers, tool grants, jobs) for themselves;
// every change asks the owner and is recorded for undo. Switched on per agent, never seeded.
const setupChanges = new SetupChangeStore(globalDb, (agentId) => bridge.agentDisplayName(agentId));
const setupTools = createSetupTools({
  db: globalDb,
  skills: skillManager,
  changes: setupChanges,
  approval: (approvalId) => approvalManager.get(approvalId),
  agentName: (agentId) => bridge.agentDisplayName(agentId),
  projectOfSession: (sessionId) => gitProjects.service.projectOfSession(sessionId),
  mcp: mcpManager,
  // Debug builds only (EmbeddedRuntime): an MCP server on the phone itself over plain HTTP.
  allowLoopbackHttp: () => process.env.PA_DEV_LOOPBACK_MCP === '1',
  jobs: {
    scopes: () => bridge.jobScopes(),
    projectOfSession: (sessionId) => gitProjects.service.projectOfSession(sessionId),
    projectName: (projectId) => projectManager.getProject(projectId)?.name,
    sync: () => bridge.broadcastScheduleSync(),
  },
});
const setupServer = mcpManager.upsertServer({ name: SETUP_SERVER_NAME, kind: 'bundled', enabled: true });
for (const registration of setupTools.registrations) {
  toolGateway.registerTool(setupServer.serverId, registration.tool, registration);
}
toolGateway.registerApprovalBuilder(setupServer.serverId, setupTools.buildApproval);
mcpManager.registerBundledServer(SETUP_SERVER_NAME, [...setupTools.definitions], setupTools.handler);
// Self-setup grants saved before part 2 also get mcp_add and agent_request_tools (each still asks).
mcpManager.extendBundledGrants(SETUP_SERVER_NAME, 'skill_create', ['mcp_add', 'agent_request_tools', 'job_create', 'job_list', 'job_stop']);

// Calendar (the phone's calendar provider, read by the app) and mail (IMAP/SMTP with an app
// password). Like Memory, the owner switches each on per agent; every write or send asks.
const calendar = createCalendarService({ log: logEvent });
const mail = createMailService({ secrets: mcpManager, confirmed: (name) => secretCustody.confirmed(name), log: logEvent });
for (const [name, service] of [[CALENDAR_SERVER_NAME, calendar], [MAIL_SERVER_NAME, mail]] as const) {
  const server = mcpManager.upsertServer({ name, kind: 'bundled', enabled: true });
  for (const registration of service.registrations) {
    toolGateway.registerTool(server.serverId, registration.tool, registration);
  }
  toolGateway.registerApprovalBuilder(server.serverId, service.buildApproval);
  mcpManager.registerBundledServer(name, [...service.definitions], service.handler);
}

// Browser tools (bundled server)
  const browserTaskStore = createBrowserTaskStore(globalDb);
  // Persisted tasks are reconciled once the bridge exists (see reconcileBrowserTasksOnBoot below).
 const browserServer = mcpManager.upsertServer({
   name: 'browser',
   kind: 'bundled',
   enabled: true,
 });
const browserTools = createBrowserTools(
    {
      dispatchAction: (action: BrowserAction) => bridge.sendBrowserAction(action),
      requestApproval: (input: any) => bridge.requestApproval(input),
    },
    browserTaskStore,
    (input: any) => bridge.requestApproval(input),
    (approval: any) => bridge.onBrowserApprovalDecided(approval),
    (type: string, payload: unknown) => bridge.broadcastFrame(type, payload),
    // Site memory follows the active project (not the project active at boot).
    () => bridge.notesFor(bridge.activeProjectId),
    configManager,
    {
      // B7 §3.3: in-turn (chat) calls block on the owner's decision.
      awaitDecision: (approvalId: string, signal?: AbortSignal) => bridge.awaitApprovalDecision(approvalId, signal),
      awaitCommitResult: (approvalId: string, timeoutMs: number) => bridge.awaitCommitResult(approvalId, timeoutMs),
      claimApproval: (approvalId: string) => bridge.claimBrowserApproval(approvalId),
      // B8: agent names for takeover notifications.
      agentName: (agentId) => bridge.agentDisplayName(agentId),
    },
  );
 // Browser grants saved before browser_tab existed: give tabs to agents that can already open pages.
 mcpManager.extendBundledGrants('browser', 'browser_open', ['browser_tab']);
 // Likewise page search (browser_find) for agents that can already read pages.
 mcpManager.extendBundledGrants('browser', 'browser_snapshot', ['browser_find']);
 registerBrowserServer(mcpManager, browserTools as Record<string, (args: any, ctx?: any) => Promise<unknown>>, browserToolDescriptions, browserToolSchemas);
 // B7 §3.2 (M47): an approved, active task covers navigate/act/takeover for its agent.
 toolGateway.registerApprovalScope(browserServer.serverId, createBrowserApprovalScope(browserTaskStore));
 
 // Read-only browser tools: zero approval required
 toolGateway.registerTool(browserServer.serverId, 'browser_snapshot', { sideEffecting: false, mutatesProject: false });
 toolGateway.registerTool(browserServer.serverId, 'browser_find', { sideEffecting: false, mutatesProject: false });
 toolGateway.registerTool(browserServer.serverId, 'browser_wait', { sideEffecting: false, mutatesProject: false });
 toolGateway.registerTool(browserServer.serverId, 'browser_screenshot', { sideEffecting: false, mutatesProject: false });
 toolGateway.registerTool(browserServer.serverId, 'browser_close', { sideEffecting: false, mutatesProject: false });
 // Side-effecting browser tools: gated by task approval
 toolGateway.registerTool(browserServer.serverId, 'browser_open', { sideEffecting: false, mutatesProject: false });
 toolGateway.registerTool(browserServer.serverId, 'browser_navigate', { sideEffecting: true, mutatesProject: false });
 toolGateway.registerTool(browserServer.serverId, 'browser_act', { sideEffecting: true, mutatesProject: false });
 toolGateway.registerTool(browserServer.serverId, 'browser_tab', { sideEffecting: true, mutatesProject: false });
 toolGateway.registerTool(browserServer.serverId, 'browser_request_takeover', { sideEffecting: true, mutatesProject: false });
 
 // ToolHost selection. With a Termux daemon token, external commands go to the
 // Termux loopback daemon (separate Android UID). Without one (host=node,
 // Docker, desktop dev) the in-process SandboxToolHost keeps local spawn working.
const spillDir = process.env.SPILL_DIR ?? resolve(dataDir, 'toolhost-spill');
// Fallback ToolHost root when no project is active: the startup project's own
// workspace (never the data directory).
const workspaceRoot = projectManager.resolveWorkspace(projectId);
const toolHostToken = process.env.TOOLHOST_TOKEN;
const termuxToolHost = toolHostToken
  ? new CompositeToolHost({
      loopback: {
        endpoint: process.env.TOOLHOST_ENDPOINT ?? 'http://127.0.0.1:49152',
        token: toolHostToken,
      },
      workspaceRoot,
      spillDir,
    })
  : null;
const toolHost = termuxToolHost ?? new SandboxToolHost({
  // Per-project workspace roots are resolved dynamically by the Bridge on every
  // toolhost.exec (AGENTS.md: no process.chdir()). This is only the fallback
  // used when no project is active.
  workspaceRoot,
});

// agent-reach channel discovery runs through the Termux host only.
if (termuxToolHost) {
  const agentReachSkill = new AgentReachSkill(termuxToolHost, workspaceRoot, spillDir);
  agentReachSkill.probe().catch(err => {
    console.error('[AgentReach] Initial probe failed:', err.message);
  });
}

// Minimal OmniRoute provider port (PRD §20.1): gemini -> groq -> openrouter
// with the Router's circuit breaker and fallback chain.
const router = new Router({ db: globalDb });
router.register({ kind: 'api_provider', provider: 'gemini', model: 'gemini-flash-latest' });
router.register({ kind: 'api_provider', provider: 'groq', model: 'llama-3.3-70b-versatile' });
router.register({ kind: 'api_provider', provider: 'openrouter', model: 'auto' });
router.register({
  kind: 'cli_agent',
  adapterId: 'kilo',
  version: '1.0.0',
  config: { requiredCapabilities: ['code_edit', 'terminal_exec', 'refactor'] },
});
router.register({
  kind: 'cli_agent',
  adapterId: 'opencode',
  version: '1.0.0',
  config: { requiredCapabilities: ['code_edit', 'terminal_exec'] },
});

// Registration-authoritative classification shared with McpManager so the
// per-agent default grant (read-only) can use the same fail-closed map.
mcpManager.setRegistrationLookup((serverId, tool) => toolGateway.toolRegistration(serverId, tool));

const bridge = new Bridge({
  sessionTitles: true,
  port: Number(process.env.BRIDGE_PORT ?? 8787),
  host,
  token,
  router,
  globalDb,
  approvalManager,
  scheduleManager,
  notesManager,
  usageManager,
  healthManager,
  skillManager,
  skillsInstaller,
  mcpManager,
  toolGateway,
  configManager,
  toolHost,
  steeringManager,
  projectManager,
  projectId,
  browserTaskStore,
  resolveSessionWorkspace: (input) => gitProjects.worktrees.resolveRoot(input),
  setProjectRemote: (id, name, url) => setProjectRemote({ remote: gitProjects.remote, store: gitProjects.store, projects: projectManager }, id, name, url),
});
// Turns and their browser waits died with the previous runtime: close tasks
// nobody can drive any more before any client or turn can see them.
bridge.reconcileBrowserTasksOnBoot();
gitAccounts.setBroadcast(bridge.registerFrameExtension(gitAccounts.extension));
bridge.registerFrameExtension(secretCustody.extension);
bridge.registerFrameExtension(mcpOAuth.extension);
bridge.registerFrameExtension(calendar.extension);
bridge.registerFrameExtension(mail.extension);
setupTools.setBroadcast(bridge.registerFrameExtension(setupTools.extension));
gitProjects.setBroadcast(bridge.registerFrameExtension(gitProjects.service.extension));
gitProjects.service.setSessionBusy((sessionId) => bridge.isSessionBusy(sessionId));
gitProjects.startMaintenance();
// Chat rename/archive/delete from the phone (R1b): delete also removes the chat's worktree and branch.
const chats = new ChatsService({
  projects: projectManager,
  activeProjectId: () => bridge.activeProjectId,
  isBusy: (sessionId) => bridge.isSessionBusy(sessionId),
  sessionWork: (projectId, sessionId) => gitProjects.worktrees.sessionWork(projectId, sessionId),
  dropWork: (projectId, sessionId) => gitProjects.worktrees.dropSession(projectId, sessionId),
});
chats.setBroadcast(bridge.registerFrameExtension(chats.extension));
// Workspace backup and restore (docs/workspace-backup-spec.md): Settings › Backup & restore and `pa workspace`.
const workspaceBackup = new WorkspaceBackupService({
  globalDb,
  projects: projectManager,
  config: configManager,
  dataDir: dataDir === ':memory:' ? resolve('.') : resolve(dataDir),
  appVersion: runtimePackage.version,
  secrets: { get: (name) => mcpManager.getSecret(name), set: (name, value) => mcpManager.setSecret(name, value), names: () => mcpManager.secretNames() },
  activeProjectId: () => bridge.activeProjectId,
  isBusy: () => bridge.hasActiveTurns(),
  afterReplace: (id) => bridge.afterWorkspaceReplaced(id),
  afterImport: () => bridge.broadcastScheduleSync(),
  sendToApp: (type, payload, sensitive) => bridge.sendToAppClients(type, payload, sensitive),
  log: logEvent,
});
workspaceBackup.start();
bridge.registerFrameExtension(workspaceBackup.extension);
bridge.start();

process.on('SIGTERM', () => {
  bridge.stop();
  globalDb.close();
  projectDb.close();
});
process.on('SIGINT', () => {
  bridge.stop();
  globalDb.close();
  projectDb.close();
});
console.log('PocketAgents runtime started with production managers');
export * from './browser/index.js';
export * from './cli/skill-export.js';
export * from './steering/index.js';
export * from './cli-agent/index.js';
export * from './projects/manager.js';
