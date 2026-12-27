export interface Envelope<T = unknown> {
  v: 1;
  id: string;
  type: string;
  ts: number;
  seq?: number;
  payload: T;
}

export interface HelloPayload {
  capabilities: string[];
  token: string;
  resumeFromSeq?: number;
}

export interface ReadyPayload {
  ok: boolean;
  serverSeq: number;
}

export interface ErrorPayload {
  code: number;
  message: string;
  retryable: boolean;
  details?: unknown;
}

export type BrowserActionKind =
  | 'open' | 'navigate' | 'snapshot' | 'act' | 'wait' | 'screenshot' | 'close'
  | 'tab'
  | 'mode'
  | 'extract' | 'click' | 'fill' | 'eval';

export type ActKind = 'click' | 'fill' | 'select' | 'check' | 'press' | 'scroll';

export interface BrowserAction {
  actionId: string;
  action: BrowserActionKind;
  taskId?: string;
  url?: string;
  ref?: string;
  kind?: ActKind;
  value?: string;
  selector?: string;
  snapshotId?: string;
  options?: {
    maxChars?: number;
    mode?: 'interactive' | 'text' | 'both';
    waitFor?: 'load' | 'settle' | 'text' | 'ref';
    waitValue?: string;
    maxWidth?: number;
    allowCommit?: boolean;
    /** act: click by visible text when there is no ref. */
    text?: string;
    /** tab: operation and target tab. */
    op?: 'new' | 'switch' | 'close' | 'list';
    tabId?: string;
    /** open: Space (session), its profile key and the approved domains. */
    space?: 'owner' | 'agent' | 'ephemeral';
    spaceKey?: string | null;
    domains?: string[];
  };
  needsApproval?: boolean;
  visible?: boolean;
  timeoutMs?: number;
  approvalId?: string;
}

export interface BrowserResult {
  actionId: string;
  ok: boolean;
  resultText?: string;
  resultJson?: unknown;
  error?: string;
  status?: 'ok' | 'waiting_browser' | 'waiting_approval' | 'waiting_owner' | 'timeout' | 'error';
}

export interface BrowserTaskPayload {
  taskId: string;
  op: 'open' | 'update' | 'close';
  agentId?: string;
  sessionId?: string;
  goal: string;
  domains: string[];
  space: 'owner' | 'agent' | 'ephemeral';
  spaceKey?: string;
  status: 'pending' | 'active' | 'closed';
  expiresAt: number;
  approvalId: string;
  httpHosts: string[];
}

export interface BrowserTasksSyncPayload {
}

export interface BrowserEventPayload {
  taskId: string;
  type: 'navigated' | 'auth_wall' | 'navigation_blocked' | 'download_blocked' | 'dialog' | 'renderer_gone' | 'commit_detected';
  url?: string;
  detail?: string;
  at: number;
}

export interface BrowserModePayload {
  taskId: string;
  mode: 'AGENT' | 'HUMAN' | 'PAUSED' | 'CLOSED';
  /** `restart` / `stale`: the runtime closed the task because its WebView is gone. */
  reason?: 'owner' | 'auth_wall' | 'agent_request' | 'payment' | 'timeout' | 'stop' | 'hand_back' | 'restart' | 'stale' | string;
  /** Owner hand-back note (≤200 chars). */
  note?: string;
  at: number;
  /** Runtime → requester only: the requested transition is not allowed by the state machine. */
  rejected?: boolean;
}

export interface BrowserTakeoverPayload {
  taskId: string;
  reason: string;
  message?: string;
  /** B8 notification fields. */
  agentId?: string | null;
  agentName?: string;
  sessionId?: string | null;
  domain?: string;
  url?: string;
  /** "<Agent> needs you in the browser — <reason> on <domain>" */
  notificationTitle?: string;
  notificationText?: string;
  /** `pocketagents://browser/<taskId>` */
  deepLink?: string;
}

/** B8: `browser.event {type:'page'}` from the device on every navigation. */
export interface BrowserPageEventPayload {
  taskId: string;
  type: 'page';
  url: string;
  title?: string;
  at?: number;
}

/** `chat.status` frame: runtime-reported per-turn tool status pulse. */
export type ChatStatus = 'idle' | 'tool_running' | 'waiting_approval' | 'waiting_owner' | 'tool_done';

export interface ChatStatusPayload {
  status: ChatStatus;
  /** The tool call id the status relates to, when applicable. */
  toolId?: string;
  /** Human-readable status word surfaced to the owner (accessible description). */
  message?: string;
}

/**
 * Tool-activity block carried by a `chat.delta` frame with
 * `blockType: 'tool_call'`. The frame `delta` is the JSON of this payload; the
 * chat renders it as an expandable tool chip (design-system §4.10) and never
 * exposes the raw JSON as prose.
 */
export interface ChatToolDeltaPayload {
  callId: string;
  /** Real (un-namespaced) tool name, e.g. `web_search`. */
  name: string;
  status: 'running' | 'done' | 'error';
  durationMs?: number;
  /** Validated call arguments, shown when the chip is expanded. */
  arguments?: Record<string, unknown>;
  /** One-line result summary shown right-aligned on the collapsed chip. */
  result?: string;
  /** Bounded result body shown when expanded. */
  detail?: string;
  /** B7 §3.7: name of the MCP server the tool came from (e.g. `browser`). */
  serverName?: string;
  /** B7 §3.7: browser task context, present for `browser_*` tools once a taskId is known. */
  browser?: { taskId: string; domain: string; url?: string; title?: string };
}

/**
 * B7 §3.7: browser card carried by a `chat.delta` frame with
 * `blockType: 'browser'` (`delta` is the JSON of this payload). `blockId` is
 * stable per task (`browser-<taskId>`) so the client updates one card in place.
 * The final state is persisted in `blocks_json` as `{ type: 'browser', ...this }`.
 */
export interface ChatBrowserBlockPayload {
  taskId: string;
  domain: string;
  url: string;
  title: string;
  /** B8 §6.3: waiting (approval) · active · needs_you (agent asked) · owner (owner in control) · closed. */
  status: 'waiting' | 'active' | 'needs_you' | 'owner' | 'closed';
  mode: 'AGENT' | 'HUMAN' | 'PAUSED' | 'CLOSED' | string;
  /** Distinct pages (origin+path) visited in the task. */
  pages: number;
  /** needs_you only: takeover reason (login | captcha | 2fa | consent | payment | other) and agent message. */
  reason?: string;
  message?: string;
}

/** B7 §3.4: why a chat turn ended. */
export type ChatStopReason = 'completed' | 'stuck' | 'failing' | 'budget' | 'ceiling' | 'stopped' | 'error';

/** `chat.done` payload (B7 additions: `paused` status, `stopReason`, `detail`). */
export interface ChatDonePayload {
  sessionId: string;
  messageId: string;
  status: 'completed' | 'failed' | 'paused';
  stopReason: ChatStopReason;
  /** Owner-facing pause explanation, only when `status === 'paused'`. */
  detail?: string;
  error?: { code: string; message: string };
  degraded: boolean;
  usage: { promptTokens: number; completionTokens: number; costUsd: number };
}

/** `chat.send` (B7: `continue` resumes a paused turn in the same session). */
export interface ChatSendPayload {
  agentId: string;
  sessionId?: string;
  /** Required unless `continue` is true; empty content then injects "Continue the task.". */
  content?: string;
  continue?: boolean;
  route?: unknown;
  /**
   * Files in the chat's project folder attached to this message (R1b), at most 8.
   * `content` may be empty when this is not. A path that cannot be read fails the
   * turn with `chat.done {status: 'failed', error.code: ATTACHMENT_NOT_FOUND | ...}`.
   * The stored message carries one `file` block per attachment in `blocksJson`.
   */
  attachments?: ChatAttachment[];
}
export interface ChatAttachment {
  /** Path relative to the project folder, `/` separators. */
  path: string;
  mimeType?: string;
  /** `upload` = the client copied the file in with `projects.files.put` first. */
  source?: 'project' | 'upload';
}

/** `chat.cancel` request → `chat.cancelled` response. */
export interface ChatCancelPayload {
  agentId?: string;
  sessionId: string;
}
export interface ChatCancelledPayload {
  sessionId?: string;
  ok: boolean;
  reason?: 'NO_ACTIVE_TURN';
}

/** `models.list` request/response (B7 §3.8). */
export interface ModelsListRequestPayload {
  provider?: string;
}
export interface ModelsListPayload {
  providers: Array<{
    id: string;
    name: string;
    keyless: boolean;
    hasKey: boolean;
    models: Array<{ id: string; name: string; free: boolean }>;
    error?: string;
  }>;
}

/**
 * Persisted `blocks_json` record shapes for tool turns. `tool_call` rows hold
 * the assistant transcript anatomy the next model turn needs; `tool_result`
 * rows carry the bounded owner-facing chip metadata.
 */
export interface ToolCallBlockRecord {
  type: 'tool_call';
  callId: string;
  name: string;
  arguments: string;
}

export interface ToolResultBlockRecord {
  type: 'tool_result';
  callId: string;
  toolName: string;
  ok: boolean;
  durationMs: number;
  preview: string;
}

// ── R8a: skills & MCP frames (settings-skills-mcp-spec §6) ──────────────────

/** `skills.resolve` request: a link or pasted SKILL.md content. */
export interface SkillsResolvePayload {
  url?: string;
  content?: string;
}

/** One preview row in `skills.resolved`. */
export interface SkillPreviewItemPayload {
  name: string;
  description: string;
  version?: string;
  requiredTools: string[];
  hasScripts: boolean;
  valid: boolean;
  error?: string;
  /** True when a skill with this name is already installed. */
  installed?: boolean;
}

/** `skills.resolved` response. */
export interface SkillsResolvedPayload {
  source: 'github' | 'raw' | 'skills_sh' | 'clawhub' | 'paste';
  ref: string;
  sha?: string;
  items: SkillPreviewItemPayload[];
  error?: string;
}

/** `skills.install` request — atomic: import + enable + attach. */
export interface SkillsInstallPayload {
  source: SkillsResolvedPayload['source'];
  ref: string;
  sha?: string;
  names: string[];
  agentIds: string[];
}

/** `skills.installed` response. */
export interface SkillsInstalledPayload {
  ok: boolean;
  installed?: Array<{ skillId: string; name: string; version: number }>;
  error?: string;
}

/** `skills.setEnabled` request. */
export interface SkillsSetEnabledPayload {
  skillId: string;
  enabled: boolean;
}

/** `skills.checkUpdate` request/response. */
export interface SkillsCheckUpdatePayload {
  skillId: string;
}
export interface SkillsUpdateCheckPayload {
  skillId: string;
  ok: boolean;
  updateAvailable?: boolean;
  currentSha?: string;
  latestSha?: string;
  latestVersion?: string;
  error?: string;
}

/** `mcp.test` request: draft server config; token used for the test only. */
export interface McpTestPayload {
  url?: string;
  transport?: 'auto' | 'streamable_http' | 'sse';
  token?: string;
  timeoutMs?: number;
}

/** One discovered tool with its fail-closed risk tag. */
export interface McpRiskToolPayload {
  name: string;
  description?: string;
  risk: 'read' | 'write';
}

/** `mcp.test_result` response. Never contains token text. */
export interface McpTestResultPayload {
  ok: boolean;
  transport?: 'streamable_http' | 'sse';
  tools?: McpRiskToolPayload[];
  error?: string;
}

/** `mcp.probe_result` response: a saved server checked with its stored token. Never contains token text. */
export interface McpProbeResultPayload {
  serverId: string;
  ok: boolean;
  transport?: 'streamable_http' | 'sse' | 'bundled_js';
  tools?: McpRiskToolPayload[];
  error?: string;
}

/** `mcp.attach` request. tools omitted/empty = read-only default grant. */
export interface McpAttachPayload {
  agentId: string;
  serverId: string;
  tools?: string[];
}

/** `mcp.listForAgent` response entry. */
export interface McpAgentServerPayload {
  id: string;
  name: string;
  kind: 'remote' | 'bundled';
  transport: string;
  url: string | null;
  enabled: boolean;
  auth: 'none' | 'token' | 'oauth';
  hasToken: boolean;
  allowedTools: string[];
  agentTools: string[];
}

/** Agent profile as returned by `agents.list`, `agents.detail` and `agents.created`. */
export interface AgentPayload {
  id: string;
  name: string;
  description: string;
  instructions: string;
  /** Serialized config object: `modelGroup`, optional pinned `model`, `avatarStyle`, `avatarSeed`, … */
  configJson: string;
  approvalMode: 'ask_first' | 'accept_edits' | 'plan_only';
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

/** `agents.create` request. `name` is trimmed, required, ≤40 chars, unique per project (case-insensitive). */
export interface AgentsCreatePayload {
  name: string;
  description?: string;
  /** Blank uses the runtime's default safety-first instructions. */
  instructions?: string;
  /** `@fast` (default) or `@reasoning`; aliases such as `Pro` are canonicalized. */
  modelGroup?: string;
  /** Stored as `avatarStyle` / `avatarSeed` in the config document. */
  avatar?: { style?: string; seed?: string };
  approvalMode?: 'ask_first' | 'accept_edits' | 'plan_only';
  /** Optional config object; `modelGroup`/`avatar` above take precedence. */
  configJson?: string;
}

/**
 * `agents.created`. Success is broadcast to every client (so agent lists refresh);
 * failures go only to the requester. `requestId` echoes the request envelope id.
 */
export type AgentsCreatedPayload =
  | { ok: true; requestId: string; agent: AgentPayload }
  | {
      ok: false;
      requestId: string;
      reason: 'NAME_REQUIRED' | 'NAME_TOO_LONG' | 'NAME_TAKEN' | 'DESCRIPTION_TOO_LONG'
        | 'INSTRUCTIONS_TOO_LONG' | 'INVALID_AGENT_CONFIG' | 'INVALID_APPROVAL_MODE' | 'PROJECT_NOT_FOUND';
    };

/** `agents.delete` request. */
export interface AgentsDeletePayload {
  agentId: string;
}

/** `agents.deleted`. Success is broadcast; failures go only to the requester. */
export type AgentsDeletedPayload =
  | { ok: true; requestId: string; agentId: string; deletedSessions: number }
  | { ok: false; requestId: string; agentId?: string; reason: 'AGENT_ID_REQUIRED' | 'AGENT_NOT_FOUND' | 'LAST_AGENT' };

// --- Git projects (docs/git-integration-design.md §8, G2/G2.5) -----------------------

export interface ProjectsClonePayload {
  /** HTTPS remote without userinfo, or `github`. */
  url?: string;
  github?: { owner: string; repo: string };
  branch?: string;
  /** `git:<host>`; must match the remote's host. */
  accountRef?: string;
  name?: string;
}

export type GitClonePhase =
  | 'queued' | 'connecting' | 'enumerating' | 'counting' | 'compressing'
  | 'receiving' | 'resolving' | 'checkout' | 'finalizing' | 'done';

/** Broadcast while a clone job runs (throttled). */
export interface GitProgressPayload {
  jobId: string;
  projectId: string;
  name: string;
  state: 'running' | 'done' | 'failed' | 'cancelled';
  phase: GitClonePhase;
  percent: number;
  overallPercent: number;
  receivedBytes: number;
  error?: string;
  /** CLONE_TOO_LARGE | CLONE_AUTH_FAILED | CLONE_NOT_FOUND | CLONE_NETWORK | CLONE_CANCELLED | … */
  errorCode?: string;
}

export interface ProjectsClonedPayload {
  ok: boolean;
  jobId: string;
  projectId: string;
  project?: { id: string; name: string; type: 'git_repo'; workspaceDir: string; createdAt: number };
  defaultBranch?: string | null;
  reason?: string;
  code?: string;
}

export interface ProjectsGitStateRequestPayload {
  projectId: string;
}

export interface SessionWorkPayload {
  sessionId: string;
  agentId: string;
  branch: string;
  baseBranch: string;
  status: 'active' | 'parked';
  live: boolean;
  ahead: number;
  dirty: number;
  lastUsedAt: number;
}

export interface ProjectGitStatePayload {
  projectId: string;
  type: 'git_repo' | 'single_file' | 'notes_only';
  isRepo: boolean;
  localMissing: boolean;
  cloning: boolean;
  remoteUrl: string | null;
  host: string | null;
  accountRef: string | null;
  defaultBranch: string | null;
  status: {
    branch: string | null;
    detached: boolean;
    unborn: boolean;
    upstream: string | null;
    /** vs upstream as of the last fetch (no network). */
    ahead: number | null;
    behind: number | null;
    dirty: { staged: number; modified: number; untracked: number; conflicted: number; total: number };
    truncated: boolean;
  } | null;
  lastFetchAt: number | null;
  sessions: SessionWorkPayload[];
  unmergedSessions: number;
  storageBytes: number | null;
  storagePartial: boolean;
  error?: string;
}

export interface ProjectsDeleteLocalPayload {
  projectId: string;
  confirm: true;
}

export interface GithubReposListPayload {
  query?: string;
}

export interface GithubRepoPayload {
  owner: string;
  name: string;
  fullName: string;
  private: boolean;
  defaultBranch: string | null;
  description: string | null;
  updatedAt: string | null;
}

export interface GithubReposListResultPayload {
  ok: boolean;
  repos?: GithubRepoPayload[];
  accountRef?: string;
  /** NO_GITHUB_ACCOUNT → the app offers URL entry. */
  reason?: string;
}

export interface GitSessionFinishPayload {
  sessionId: string;
  action: 'merge' | 'push' | 'pr' | 'discard';
  projectId?: string;
}

export interface GitSessionFinishResultPayload {
  ok: boolean;
  action: 'merge' | 'push' | 'pr' | 'discard';
  sessionId: string;
  projectId?: string;
  branch?: string;
  mergeKind?: 'fast_forward' | 'merge_commit' | 'nothing_to_merge';
  head?: string;
  commits?: number;
  /** MERGE_CONFLICT | SESSION_UNCOMMITTED_CHANGES | MAIN_CHECKOUT_DIRTY | NOT_IMPLEMENTED | … */
  error?: string;
  conflicts?: string[];
  files?: string[];
}

// ---------------------------------------------------------------------------------------
// Git accounts (G1, docs/git-integration-design.md §3.3, §4, §8). No frame here carries a
// token except git.credentials.persist (runtime → app, unsequenced, never replayed) and
// the existing secrets.set restore (`name: "git:<host>"`).
// ---------------------------------------------------------------------------------------

export type GitAccountKind = 'github_app' | 'pat';
export type GitAccountStatus = 'connected' | 'locked' | 'needs_reconnect';

export interface GitAccountSummaryPayload {
  host: string;
  provider: 'github' | 'generic';
  kind: GitAccountKind;
  login: string;
  displayName?: string;
  /** Commit email (GitHub noreply `<id>+<login>@users.noreply.github.com`). */
  email?: string;
  verified: boolean;
  /** locked: token not restored from the Keystore yet; needs_reconnect: expired/rejected. */
  status: GitAccountStatus;
  expiresAt?: number;
  isDefault: boolean;
}

/** `git.accounts.updated` (reply to `git.accounts.list`, and broadcast on change). */
export interface GitAccountsUpdatedPayload {
  accounts: GitAccountSummaryPayload[];
  githubClientIdConfigured: boolean;
}

/** `git.accounts.addToken` (app → runtime). GitHub when host is omitted. */
export interface GitAccountsAddTokenPayload {
  host?: string;
  /** Required for non-GitHub hosts. */
  username?: string;
  token: string;
  email?: string;
  displayName?: string;
  /** Optional https repository URL on `host`, checked with `git ls-remote`. */
  testUrl?: string;
  requestId?: string;
}

/** `git.accounts.added` (runtime → app). */
export interface GitAccountsAddedPayload {
  requestId?: string;
  host: string;
  ok: boolean;
  login?: string;
  code?: string;
  error?: string;
}

/** `git.accounts.remove` → `git.accounts.removed`. */
export interface GitAccountsRemovePayload {
  host: string;
}

export interface GitAccountsRemovedPayload {
  host: string;
  ok: boolean;
  code?: string;
  error?: string;
}

/** `git.github.device` (runtime → app, reply to `git.github.deviceStart {}`). */
export interface GitGithubDevicePayload {
  flowId: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

export type GitGithubDeviceStatus = 'pending' | 'saving' | 'authorized' | 'expired' | 'denied' | 'cancelled' | 'error';

/** `git.github.deviceStatus` (pushed while polling; also the reply to `git.github.devicePoll {flowId}`). */
export interface GitGithubDeviceStatusPayload {
  flowId: string;
  status: GitGithubDeviceStatus;
  login?: string;
  displayName?: string;
  interval?: number;
  code?: string;
  error?: string;
}

/** `git.github.deviceCancel` / `git.github.devicePoll` (app → runtime). */
export interface GitGithubDeviceRefPayload {
  flowId?: string;
}

/**
 * `git.credentials.persist` (runtime → one app client, unsequenced): write or delete
 * `name` in the Android Keystore, then answer `git.credentials.persisted`.
 */
export interface GitCredentialsPersistPayload {
  requestId: string;
  op: 'save' | 'remove';
  /** `git:<host>` */
  name: string;
  /** JSON credential blob (save only). */
  value?: string;
}

export interface GitCredentialsPersistedPayload {
  requestId: string;
  ok: boolean;
  error?: string;
}

/** `git.credentials.attach {}`: this client persists refreshed tokens (→ `git.credentials.attached`). */
export interface GitCredentialsAttachPayload {}

/** `usage.query` v2 request payload. `{days}` keeps the v1 shape. */
export interface UsageQueryV2Payload {
  queryId?: string;
  range?: 'today' | '7d' | '30d' | '90d' | { from: number; to: number };
  groupBy?: 'day' | 'hour' | 'model' | 'provider' | 'agent' | 'purpose';
  filter?: { agentId?: string; provider?: string; model?: string; projectId?: string; purpose?: string };
}

/** `usage.turns` request payload (activity table source, grouped per turn). */
export interface UsageTurnsQueryPayload {
  queryId?: string;
  range?: { from: number; to: number };
  filter?: { agentId?: string; provider?: string; model?: string; projectId?: string; purpose?: string };
  cursor?: string;
  limit?: number;
}

/** `usage.turns` row. */
export interface UsageTurnSummaryRowPayload {
  goal?: string;
  turnId: string;
  agentId: string;
  agentName: string;
  sessionId: string;
  provider: string;
  model: string;
  requestCount: number;
  tokensIn: number;
  tokensOut: number;
  tokensCached: number;
  costUsd: number;
  freeCount: number;
  estimatedCount: number;
  ok: number;
  stopReason: string | null;
  errorCode: string | null;
  latencyMs: number;
  lastTs: number;
}

/** `usage.turns` result. */
export interface UsageTurnsResultPayload {
  queryId?: string;
  rows: UsageTurnSummaryRowPayload[];
  nextCursor: string | null;
  error?: string;
}

/** `budgets.set` request payload. Limit <= 0 (or null) deletes the row. */
export interface BudgetsSetPayload {
  scope: 'project' | 'agent';
  scopeId: string;
  kind: 'tokens_day' | 'tokens_job' | 'cost_day' | 'wall_clock_ms' | 'tokens_turn';
  limit?: number | null;
}

/** `budgets.set` result. */
export interface BudgetsSetResultPayload {
  ok: boolean;
  removed?: boolean;
  row?: { scope: 'project' | 'agent'; scopeId: string; kind: BudgetsSetPayload['kind']; limitValue: number; updatedAt: number } | null;
  requestId?: string | null;
  reason?: string;
}
