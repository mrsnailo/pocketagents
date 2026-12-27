import { connectionHint } from '../connections/hint.js';
import { logEvent } from '../logger.ts';
import { WebSocketServer, WebSocket } from 'ws';
import { randomUUID } from 'crypto';
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute as isAbsolutePath, join, relative as relativePath } from 'node:path';
import { tmpdir } from 'node:os';
import type { Envelope } from '../../../shared/types/frames.js';
import type { ApprovalManager } from '../approval/index.js';
import type { ScheduleMirrorEntry } from '../scheduler/index.ts';
import { ScheduleManager, type Schedule } from '../scheduler/index.ts';
import { SETUP_SERVER_NAME, isSetupKind } from '../setup/index.ts';
import { skillMaker } from '../setup/skill-text.ts';
import { ScheduleRunStore, isInteractiveOnlyTool, jobDoneMarker, runOutcome, runSummary, scheduledTurnNote, unattendedPolicy, type ScheduleRun, type ScheduleRunTrigger } from '../scheduler/runs.ts';
import { SCHEDULE_TEMPLATES } from '../scheduler/templates.ts';
import type { UsageManager } from '../usage/index.js';
import type { HealthManager } from '../health/index.ts';
import type { SkillManager } from '../skills/index.ts';
import type { SkillInstaller } from '../skills/install.ts';
import type { McpManager } from '../mcp/index.ts';
import { validateServerConfig } from '../mcp/index.ts';
import type { AgentsCreatePayload, McpProbeResultPayload, McpTestResultPayload, SkillsInstalledPayload, SkillsResolvedPayload, SkillsUpdateCheckPayload } from '../../../shared/types/frames.js';
import { createAgent, deleteAgent } from '../agents/manage.ts';
import type { ToolGateway } from '../tools/gateway.ts';
import type { ConfigManager } from '../config/index.ts';
import { MODEL_GROUPS_CONFIG_KEY, defaultModelGroupsConfig, validateModelGroupsConfig, modelGroupsCatalog, applyModelGroupOrder } from '../config/model-groups.js';
import { NotesManager } from '../memory/index.ts';
import type { ToolHost, ToolHostExitInfo } from '../../adapters/toolhost/index.ts';
import type { ToolSettingsManager, ToolSettingsState } from '../tools/index.js';
import { DbToolSettingsManager } from '../tools/index.js';
import type { SteeringManager } from '../steering/index.js';
import { BrowserTunnel, type BrowserAction, type BrowserResult } from '../browser/index.ts';
import { resolveDomains } from '../browser/domains.ts';
import { applyBrowserModeTrigger, browserCardEvent, recordBrowserPage, browserApprovalCopy, browserTaskCloseFrame, closeGoneBrowserTask, isStaleTaskResult, LIVENESS_PROBE_MS, browserSpaceKey, ACT_DEVICE_TIMEOUT_MS } from '../browser/tools.ts';
import { ownerModeTrigger } from '../browser/tasks.ts';
import type { BrowserTaskStore, BrowserTask } from '../browser/tasks.ts';
import type { Db } from '../db/index.js';
import type { Router, RouteTarget } from '../router/index.js';
import { AllCandidatesFailedError, canonicalModelGroup, describeRouteFailure, resolveModelGroup, type ModelGroup } from '../router/index.js';
import { streamChatCompletions, ProviderError, type ChatMessage, type AssistantToolCall, type OpenAIToolDefinition } from '../router/client.ts';
import { resolveApiKey, ProviderKeyMissingError } from '../router/keys.ts';
import {
  TOOL_ARGS_ECHO_CAP, TOOL_OPERATING_CONTRACT, PAUSE_SUMMARY_PROMPT, CONTINUE_NOTE,
  buildToolRequest, parseToolCallArguments, toolResultContent, toolResultSummary,
  READ_RESULT_NAME, READ_RESULT_DESCRIPTION, READ_RESULT_SCHEMA, readResultChunk,
  waitForApprovalDecision, awaitApprovalOutcome, LoopGuards, estimateTokens,
  parseAgentLoopConfig, effectiveTurnTokenBudget, pauseDetail, TurnFaults, openCallResult, OUTPUT_CUTOFF_NOTE, OUTPUT_CUTOFF_LIMIT, MALFORMED_ROUND_LIMIT, sanitizeToolTranscript,
  resolveToolCallName, sanitizeWireName,
  type AgentToolDescriptor, type LoopPauseReason, type LoopStopReason, type SnapshotMeta,
} from '../chat/tool-loop.ts';
import { repairToolArguments, validateToolArguments, unknownToolResult, invalidArgumentsResult } from '../chat/call-repair.ts';
import {
  MANUAL_KEEP_LAST, COMPACTION_TAIL_SHARE, COMPACTION_TAIL_MIN_TOKENS,
  latestCompaction, historyRowsAfter, planSessionCompaction, planAutoCompaction, compactionTriggerTokens,
  sessionSummaryRequest, compactionNote, lastOwnerMessageThrough, saveCompaction,
  historyCompactionMarker, rowToChatMessage, type HistoryRow, type StoredCompaction,
} from '../chat/session-compaction.ts';
import {
  RUNTIME_NOTE_PREFIX, addSessionContext, listSessionContext, interleaveContext, currentEnvironment, sameEnvironment,
  environmentNote, skillsListing, forcedSkillNote, memoryBlock, estimateToolTokens, SKILL_ENTRY_MAX_CHARS,
  type ContextEntry, type ContextKind, type EnvironmentValues,
} from '../chat/context.ts';
import { attachBuiltinSkills } from '../skills/builtin.ts';
import { provisionalTitle, titleRequest, cleanModelTitle } from '../chat/session-title.ts';
import type { ToolCallEvent } from '../mcp/index.ts';
import { ModelCatalog, validateAgentModel } from '../router/models.ts';
import { groupContextWindow } from '../router/context-windows.ts';
import { BraveSearchProvider, TavilySearchProvider } from '../tools/web-search.ts';
import { labelUntrusted, untrustedNonce } from '../tools/untrusted.ts';
import { queryTrace, recordTrace } from '../chat/trace.ts';
import { TurnEngine, lastStoredSeq, storedFramesAfter, takeOrphanTurns, type TurnKind, type TurnSink } from '../chat/turn-engine.ts';

/** R4: the turn's tools without those that need the owner's screen (scheduled runs). */
function withoutInteractiveTools<T extends { tools: OpenAIToolDefinition[]; index: Map<string, AgentToolDescriptor>; deferred: Set<string> }>(loop: T): T {
  // R6: nobody can approve a self-setup change during an unattended run, so those tools are not offered.
  const drop = new Set([...loop.index].filter(([, d]) => isInteractiveOnlyTool(d.tool) || isSelfSetupDescriptor(d)).map(([wire]) => wire));
  if (drop.size === 0) return loop;
  return {
    ...loop,
    tools: loop.tools.filter((t) => !drop.has(t.function.name)),
    index: new Map([...loop.index].filter(([wire]) => !drop.has(wire))),
    deferred: new Set([...loop.deferred].filter((wire) => !drop.has(wire))),
  };
}

/** R6: what the previous run of a job found, for the next run's task message. */
function previousRunNote(run: ScheduleRun): string {
  const when = new Date(run.finishedAt ?? run.startedAt).toISOString().slice(0, 16).replace('T', ' ');
  const what = run.status === 'silent' ? 'nothing new' : run.status === 'failed' ? `failed (${run.summary ?? run.errorCode ?? 'error'})` : (run.summary ?? 'no summary');
  return `[Previous run, ${when} UTC: ${what}]`;
}

/** R6: a tool of the bundled self-setup server. */
function isSelfSetupDescriptor(d: AgentToolDescriptor): boolean {
  return d.serverName === SETUP_SERVER_NAME && d.connected !== true;
}

/** R4: one project's schedules: its database and a manager bound to it. */
interface ScheduleScope {
  projectId: string;
  db: Db;
  manager: ScheduleManager;
}

/** R4: how a headless (scheduled) turn differs from an owner turn. */
interface HeadlessTurn {
  /** System note at the start of the turn (scheduledTurnNote). */
  note: string;
  /** How long a change waits for approval from the notification; 0 = denied without asking. */
  approvalWindowMs: number;
  /** Each change that needed approval, and whether it was denied. */
  onApproval?: (denied: boolean) => void;
}

/** How a turn ended (R4: run history and "Agent replied" notifications). */
export interface TurnResult {
  status: 'completed' | 'failed' | 'stopped' | 'paused';
  /** Everything the agent wrote in the turn. */
  text: string;
  errorCode?: string;
  errorMessage?: string;
}
import { LOADED_TOOLS_FIELD, TOOL_SEARCH_NAME, TOOL_SEARCH_SCHEMA, capConnectedTools, loadedToolKeys, searchTools, toolKey, toolSearchDescription } from '../tools/tool-search.ts';

/** One real search proves a web-search key before it is saved. */
const SEARCH_KEY_TEST_TIMEOUT_MS = 12_000;
/** Extra wait past a browser action's own deadline (device IPC grace is 5 s), so the device's answer wins. */
const BROWSER_RESULT_GRACE_MS = 10_000;
import {
  WRITING_ASSIST_INPUT_CAP, WRITING_ASSIST_MODEL_KEY, WRITING_ASSIST_OUTPUT_CAP, buildWritingAssistMessages,
  isWritingAssistAction, isWritingAssistTone, validateWritingAssistModel, writingAssistRoute, type WritingAssistModel,
} from '../chat/writing-assist.ts';
import type { Approval } from '../approval/index.js';
import { CliAgentAdapter } from '../cli-agent/index.ts';
import { getCliProfile } from '../cli-agent/profiles.ts';
import type { ProjectManager, ProjectEntry, ProjectType } from '../projects/manager.js';
import { findSessionProject } from '../projects/sessions.js';
import { AttachmentError, UPLOAD_DIR, attachmentBlocksOf, attachmentTitle, excludeUploadsFromGit, mirrorAttachments, resolveAttachments, withAttachmentContent, type AttachmentBlock } from '../chat/attachments.js';
import { FILE_CHUNK_BYTES, ProjectFileError, deleteProjectFile, listProjectFiles, listProjectFilesPage, putFileChunk, readContextDocument, readFileChunk, resolveProjectPath } from '../projects/files.js';

/** Characters of a single_file project's document included in every prompt. */
const PROJECT_DOCUMENT_MAX_CHARS = 60_000;
import type { BridgeConnection, BridgeFrameExtension } from './extensions.js';

/** Wait after the first client is ready before resuming orphaned turns (keys arrive first). */
const ORPHAN_RESUME_DELAY_MS = 1_500;

/** Browser tools that may block on an owner decision inside a chat turn (B7 §3.3). */
const OWNER_WAIT_TOOLS = new Set([
  'browser_open', 'browser_act', 'browser_navigate', 'browser_tab',
  // B8: these block while the owner holds the browser (takeover / hand-back).
  'browser_request_takeover', 'browser_snapshot', 'browser_find', 'browser_wait', 'browser_screenshot',
]);

/** Inbox preview is a bounded, single-line text excerpt, never rich content. */
function messagePreview(content: string): string {
  const plain = content
    .replace(/```[^\n]*\n?/g, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]*>/g, '')
    .replace(/^[\s]*[>#]+\s*/gm, '')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(plain).slice(0, 120).join('');
}

/** Frames written with a payload larger than this are spilled to disk. */
const MAX_INLINE_REPLAY_BYTES = 32 * 1024;
/** Once the replay buffer holds this many frames, payloads are spilled too. */
const REPLAY_SPILL_AFTER_ITEMS = 200;
/** Do not bother spilling tiny payloads; the file would cost more than it saves. */
const MIN_SPILL_BYTES = 256;

interface ReplayEntry extends Envelope {
  /** Absolute path to a payload spilled to disk; `payload` is null when set. */
  spillFile?: string;
}

export interface BridgeConfig {
  port: number;
  host: string;
  token: string;
  /** Directory for spilled replay payloads; defaults to `$DATA_DIR/replay_spill`. */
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
  steeringManager?: SteeringManager;
  /** Router for provider selection, circuit breaking, and the fallback chain. */
  router?: Router;
  /** Global database holding the write-only `secrets` table for provider keys. */
  globalDb?: Db;
  /** Project (chat) database used to persist sessions and messages. */
  projectDb?: Db;
  /** Project registry + per-project database factory. */
  projectManager?: ProjectManager;
  /** Project id written on newly created sessions and usage rows. */
  projectId?: string;
  /** Browser task store for persistence. */
  browserTaskStore?: BrowserTaskStore;
  /** Provider `/models` catalog for per-agent model selection (B7 §3.8). */
  modelCatalog?: ModelCatalog;
  /**
   * G2.5: directory a session's tools run in (its git worktree, created lazily when
   * `mutating`). Falls back to the active project's workspace when absent.
   */
  resolveSessionWorkspace?: (input: { projectId: string; sessionId: string; agentId?: string; mutating: boolean }) => Promise<string>;
  /** Add/update a git_repo project's remote (`pa project import` carrying the folder's origin). */
  setProjectRemote?: (projectId: string, name: string, url: string) => Promise<{ remote: string; url: string; host: string | null }>;
  /**
   * Ask the model for a short chat name after the first exchange of a chat that
   * still carries its automatic name. One small extra request per new chat.
   */
  sessionTitles?: boolean;
}

export class Bridge {
  private wss: WebSocketServer | null = null;
  private seq = 0;
  private replayBuffer: ReplayEntry[] = [];
  private maxReplay = 1000;
  private spillDir: string;
  private spilledFiles = new Set<string>();
  private approvalManager?: ApprovalManager;
  private scheduleManager?: ScheduleManager;
  private notesManager?: NotesManager;
  private usageManager?: UsageManager;
  private healthManager?: HealthManager;
  private skillManager?: SkillManager;
  private skillsInstaller?: SkillInstaller;
  private mcpManager?: McpManager;
  private toolGateway?: ToolGateway;
  private configManager?: ConfigManager;
  private toolSettingsManager?: ToolSettingsManager;
  private toolHost?: ToolHost;
  private steeringManager?: SteeringManager;
  private router?: Router;
  private readonly sessionTitles: boolean;
  /** Model naming tries per chat, so a failing model is not asked after every turn. */
  private titleAttempts = new Map<string, number>();
  private globalDb?: Db;
  private projectManager?: ProjectManager;
  private browserTunnel: BrowserTunnel;
  private browserTaskStore?: BrowserTaskStore;
  private modelCatalog: ModelCatalog;
  private projectDb?: Db;
  /** Id of the currently active project; tool execution and session scoping resolve against it. */
  private currentProjectId: string;

  /** Cached rendered `<project_context>` content per active project id. */
  private projectContextCache = new Map<string, string>();

  private clients = new Set<WebSocket>();
  private frameExtensions: BridgeFrameExtension[] = [];
  private connections = new WeakMap<WebSocket, BridgeConnection>();

  private config: BridgeConfig;
  constructor(config: BridgeConfig) {
    this.config = config;
    this.spillDir = config.spillDir
      ?? join(process.env.DATA_DIR ?? join(tmpdir(), 'pocketagents'), 'replay_spill');
    this.approvalManager = config.approvalManager;
    this.scheduleManager = config.scheduleManager;
    this.notesManager = config.notesManager;
    this.usageManager = config.usageManager;
    this.healthManager = config.healthManager;
    this.skillManager = config.skillManager;
    this.skillsInstaller = config.skillsInstaller;
    this.mcpManager = config.mcpManager;
    this.toolGateway = config.toolGateway;
    this.configManager = config.configManager;
    this.toolSettingsManager = config.configManager ? new DbToolSettingsManager(config.configManager) : undefined;
    this.toolHost = config.toolHost;
    this.steeringManager = config.steeringManager;
    this.router = config.router;
    this.sessionTitles = config.sessionTitles === true;
    this.globalDb = config.globalDb;
    this.projectManager = config.projectManager;
    this.projectDb = config.projectDb;
    this.currentProjectId = config.projectId ?? 'default';
    // Open the isolated database for the active project when a project registry
    // is configured; otherwise the explicitly supplied projectDb is used as-is.
    if (this.projectManager && !this.projectDb) {
      this.projectDb = this.projectManager.openProjectDb(this.currentProjectId);
      // Notes live in each project's own database (as after a project switch); the
      // boot-time manager is bound to the legacy store, which the Memory tab and agent
      // memory tools would otherwise disagree on until the first switch.
      if (this.notesManager) this.notesManager = new NotesManager(this.projectDb, this.currentProjectId);
    }
    this.browserTunnel = new BrowserTunnel({ approvalManager: this.approvalManager });
    this.browserTaskStore = config.browserTaskStore;
    this.modelCatalog = config.modelCatalog ?? new ModelCatalog();
  }

  /** Send a cleared browser action to supervisor clients and broadcast its final result. */
  private dispatchBrowserAction(action: BrowserAction): void {
    this.broadcastFrame('browser.action', action);
    this.browserTunnel.awaitResult(action, action.timeoutMs).then((result) => {
      this.broadcastFrame('browser.result', result);
    }).catch((e) => {
      this.broadcastFrame('browser.result', {
        actionId: action.actionId,
        ok: false,
        status: 'error',
        error: e?.message || 'ERROR',
      });
    });
  }

  /**
   * Tool-path entry: send an already-gated action to the supervisor and await its result. The device
   * answers within the action's timeoutMs (plus its IPC grace); waiting a little longer here means its
   * own explicit answer (PAGE_UNRESPONSIVE, NEEDS_BROWSER, TIMEOUT) arrives instead of a bare TIMEOUT.
   */
  public sendBrowserAction(action: BrowserAction): Promise<BrowserResult> {
    const act = { ...action, actionId: action.actionId || randomUUID() };
    return this.dispatchAndAwait(act, (act.timeoutMs ?? 30_000) + BROWSER_RESULT_GRACE_MS);
  }

  /** Dispatch a browser action and await its result. */
  private dispatchAndAwait(action: BrowserAction, timeoutMs: number): Promise<BrowserResult> {
    this.broadcastFrame('browser.action', action);
    return this.browserTunnel.awaitResult(action, timeoutMs);
  }

  private settledBrowserApprovals = new Set<string>();
  /**
   * Browsing the owner approved, by agent + chat + space: a new browser_open for the same sites
   * within the window is approved without asking again (an agent that reopens a closed task, or a
   * follow-up question in the same chat). Only owner decisions start a window; reuse never extends it.
   */
  private browserGrants = new Map<string, { domains: string[]; until: number }>();
  /** Browser asks approved from a grant (not by the owner). */
  private grantApprovedAsks = new Set<string>();
  /** Transient storage for original commit values (not persisted). Keyed by approvalId. */
  private commitOriginalValues = new Map<string, string>();

  /**
   * The runtime ApprovalManager is the single approval authority for browser
   * actions. An approved (or owner-edited) action is dispatched with its
   * approvalId so the supervisor releases it; anything else resolves as failed.
   */
  private async onBrowserApprovalDecided(approval: Approval): Promise<void> {
    if (approval.kind === 'browser_task') {
      const payload = approval.payload as { taskId?: string; goal?: string; domains?: string[]; space?: string; durationMin?: number; url?: string } | undefined;
      if (!payload?.taskId) return;
      if (approval.status === 'pending') return;
      if (this.settledBrowserApprovals.has(approval.approvalId)) return;
      this.settledBrowserApprovals.add(approval.approvalId);

      if (approval.status === 'approved' || approval.status === 'edited') {
        // An owner edit is already merged into approval.payload (taskId preserved).
        const taskPayload = { ...payload };
        const task = this.browserTaskStore?.get(payload.taskId);
        if (!this.grantApprovedAsks.has(approval.approvalId)) this.recordBrowserGrant(approval, task);
        if (approval.status === 'edited') {
          // Edited domains must still pass the domain policy for the task URL.
          const revalidated = taskPayload.url && Array.isArray(taskPayload.domains) ? resolveDomains(taskPayload.url, taskPayload.domains) : null;
          taskPayload.domains = revalidated?.ok ? revalidated.domains : task?.domains ?? [];
          const dm = Number(taskPayload.durationMin);
          taskPayload.durationMin = Number.isFinite(dm) ? Math.min(Math.max(1, dm), 60) : 15;
        }
        if (task && task.status === 'closed') {
          // A late approval (e.g. a persisted ask decided after a restart closed
          // the task) must never resurrect it or open a page nobody drives.
          this.broadcastFrame('browser.task', browserTaskCloseFrame(task));
          return;
        }
        const spaceKey = task?.spaceKey ?? browserSpaceKey(taskPayload.space, payload.taskId, task?.agentId);
        // browser_open returns while the ask is pending; activate the task now so the
        // agent's follow-up browser_* calls are accepted.
        if (task) {
          if (taskPayload.domains) task.domains = taskPayload.domains;
          task.status = 'active';
          task.expiresAt = Date.now() + (taskPayload.durationMin ?? 15) * 60_000;
          this.browserTaskStore?.set(task);
        }
        this.broadcastFrame('browser.task', {
          taskId: payload.taskId,
          op: 'open',
          agentId: task?.agentId ?? null,
          sessionId: task?.sessionId ?? null,
          goal: taskPayload.goal,
          domains: taskPayload.domains ?? [],
          space: (taskPayload.space as 'owner' | 'agent' | 'ephemeral') ?? 'owner',
          spaceKey,
          status: 'active',
          expiresAt: Date.now() + (taskPayload.durationMin ?? 15) * 60_000,
          approvalId: approval.approvalId,
          httpHosts: [],
        });
        this.dispatchBrowserAction({
          actionId: randomUUID(),
          action: 'open',
          taskId: payload.taskId,
          url: taskPayload.url,
          approvalId: approval.approvalId,
          options: { space: taskPayload.space as 'owner' | 'agent' | 'ephemeral' | undefined, spaceKey, domains: taskPayload.domains ?? task?.domains ?? [] },
        });
      } else {
        const task = this.browserTaskStore?.get(payload.taskId);
        if (task) {
          task.status = 'closed';
          this.browserTaskStore?.set(task);
        }
        this.broadcastFrame('browser.task', {
          taskId: payload.taskId,
          op: 'close',
          agentId: null,
          sessionId: null,
          goal: '',
          domains: [],
          space: 'owner',
          spaceKey: null,
          status: 'closed',
          expiresAt: Date.now(),
          approvalId: approval.approvalId,
          httpHosts: [],
        });
        this.broadcastFrame('browser.result', {
          actionId: randomUUID(),
          ok: false,
          status: 'error',
          error: approval.status === 'expired' ? 'APPROVAL_EXPIRED' : 'REJECTED',
        });
      }
      return;
    }

    if (approval.kind === 'browser_scope') {
      const payload = approval.payload as { taskId?: string; url?: string; domain?: string; currentDomains?: string[] } | undefined;
      if (approval.status === 'pending') return;
      // Any decision (approve/reject/expire, incl. expiry on turn abort) releases an in-turn claim.
      const claimed = this.claimedBrowserApprovals.delete(approval.approvalId);
      if (!payload?.taskId) return;
      if (this.settledBrowserApprovals.has(approval.approvalId)) return;
      this.settledBrowserApprovals.add(approval.approvalId);

      if (approval.status === 'approved' || approval.status === 'edited') {
        // An owner edit of the domain is merged into approval.payload.
        const newDomain = payload?.domain;
        if (newDomain) {
          // Update the persistent task store
          const task = this.browserTaskStore?.get(payload.taskId);
          // Reject if task doesn't exist, is closed, or has expired
          if (!task || task.status === 'closed' || (task.expiresAt && Date.now() > task.expiresAt)) {
            return;
          }
          task.domains = [...task.domains, newDomain];
          this.browserTaskStore?.set(task);
          // Broadcast task update using the updated task's domains (not approval-time snapshot)
          this.broadcastFrame('browser.task', {
            taskId: payload.taskId,
            op: 'update',
            agentId: task.agentId,
            sessionId: task.sessionId,
            goal: task.goal,
            domains: task.domains,
            space: task.space,
            spaceKey: task.spaceKey,
            status: 'active',
            expiresAt: task.expiresAt,
            approvalId: approval.approvalId,
            httpHosts: task.httpHosts,
          });
          // Resume the navigation that was blocked, unless an in-turn caller
          // claimed it and navigates itself (B7 §3.3).
          if (payload.url && !claimed) {
            this.dispatchBrowserAction({
              actionId: randomUUID(),
              action: 'navigate',
              taskId: payload.taskId,
              url: payload.url,
              approvalId: task.approvalId,
            });
          }
        }
      }
      return;
    }

    if (approval.kind === 'browser_commit') {
      const outcome = await this.replayBrowserCommit(approval);
      if (outcome) this.settleCommit(approval.approvalId, outcome);
      return;
    }

    const browserActionPayload = approval.payload as Partial<BrowserAction> | undefined;
    if (!browserActionPayload?.actionId || !browserActionPayload.action) return;
    if (approval.status === 'pending') return;
    if (this.settledBrowserApprovals.has(approval.approvalId)) return;
    this.settledBrowserApprovals.add(approval.approvalId);
    if (approval.status === 'approved' || approval.status === 'edited') {
      this.dispatchBrowserAction({ ...(browserActionPayload as BrowserAction), approvalId: approval.approvalId });
      return;
    }
    this.broadcastFrame('browser.result', {
      actionId: browserActionPayload.actionId,
      ok: false,
      status: 'error',
      error: approval.status === 'expired' ? 'APPROVAL_EXPIRED' : 'REJECTED',
    });
  }

  /**
   * Execute the single, revalidated replay of an approved browser_commit and
   * return its outcome (B7 §3.3: an in-turn caller awaits this result).
   * Undefined means the decision was a duplicate/pending and nothing ran.
   */
  private async replayBrowserCommit(approval: Approval): Promise<(BrowserResult & { text?: string }) | undefined> {
    const payload = approval.payload as { taskId?: string; ref?: string; kind?: string; snapshotId?: string; approvedUrl?: string } | undefined;
    if (!payload?.taskId) return undefined;
    if (approval.status === 'pending') return undefined;
    if (this.settledBrowserApprovals.has(approval.approvalId)) return undefined;

    // Check if already consumed (persisted in approval payload)
    const existingPayload = approval.payload as { consumed?: boolean } | undefined;
    if (existingPayload?.consumed) return undefined;

    this.settledBrowserApprovals.add(approval.approvalId);

    if (approval.status === 'approved' || approval.status === 'edited') {
      // Persist consumption before dispatch to survive restarts
      const updatedPayload = { ...approval.payload, consumed: true };
      if (this.globalDb) {
        this.globalDb.run(
          'UPDATE approvals SET payload_json = ? WHERE approval_id = ?',
          JSON.stringify(updatedPayload),
          approval.approvalId,
        );
      }
      approval.payload = updatedPayload;

      // Re-dispatch the original act action with allowCommit=true
      // Use the task's approvalId for native task authorization check,
      // the gateway will validate the browser_commit approval separately
      const task = this.browserTaskStore?.get(payload.taskId);
      if (!task || task.status === 'closed' || (task.expiresAt && Date.now() > task.expiresAt)) {
        return this.commitContextChanged();
      }
      const taskApprovalId = task.approvalId;
      // Require approved context before replay: must have approvedUrl and snapshotId
      if (!payload.approvedUrl || !payload.snapshotId) {
        // Approved context missing (e.g., after restart before new snapshot); cannot safely replay
        return this.commitFailure({
          actionId: randomUUID(),
          ok: false,
          status: 'error',
          error: 'COMMIT_REQUIRES_APPROVAL',
          text: 'Commit approval context lost; please re-request the action.',
        });
      }
      // Verify URL context if provided
      if (payload.approvedUrl && task.lastSnapshot && task.lastSnapshot.url) {
        const approvedUrlOriginPath = new URL(payload.approvedUrl).origin + new URL(payload.approvedUrl).pathname;
        const currentUrlOriginPath = new URL(task.lastSnapshot.url).origin + new URL(task.lastSnapshot.url).pathname;
        if (currentUrlOriginPath !== approvedUrlOriginPath) {
          // Page has navigated since approval; require new approval
          return this.commitContextChanged();
        }
      }
      // Refuse payment actions - per spec §6.2, payment pages must remain refused until owner takeover (B4)
      // Check both elements and frames for payment indicators
      const isPaymentPage = task.lastSnapshot?.elements?.some((el: any) => el.sensitive === 'payment') ?? false;
      const isPaymentHost = task.lastSnapshot?.source ? ['js.stripe.com', 'checkout.stripe.com', 'pay.google.com', 'www.paypal.com', 'adyen.com', 'braintreegateway.com'].some(host => task.lastSnapshot!.source!.includes(host)) : false;
      const isPaymentFrame = task.lastSnapshot?.frames?.some((fr: any) => ['js.stripe.com', 'checkout.stripe.com', 'pay.google.com', 'www.paypal.com', 'adyen.com', 'braintreegateway.com'].some(host => fr.url.includes(host))) ?? false;
      if (isPaymentPage || isPaymentHost || isPaymentFrame) {
        // Per spec §6.2: Before B4, refuse acts with COMMIT_REQUIRES_APPROVAL
        return this.commitFailure({
          actionId: randomUUID(),
          ok: false,
          status: 'error',
          error: 'COMMIT_REQUIRES_APPROVAL',
          text: 'Payment page: the owner must complete this step.',
        });
      }
      // For fill actions, require the original value to be available (transient, not persisted)
      const isFillAction = payload.kind === 'fill';
      if (isFillAction) {
        const originalValue = this.commitOriginalValues.get(approval.approvalId);
        if (!originalValue) {
          // Transient value lost (e.g., after restart); cannot safely replay fill
          return this.commitFailure({
            actionId: randomUUID(),
            ok: false,
            status: 'error',
            error: 'COMMIT_REQUIRES_APPROVAL',
            text: 'Fill approval expired due to restart; please re-request the action.',
          });
        }
      }
      // Revalidate live page context by dispatching a fresh snapshot first
      // This ensures the page hasn't changed since approval was granted
      const snapshotAction: BrowserAction = {
        actionId: randomUUID(),
        action: 'snapshot',
        taskId: payload.taskId,
        options: { mode: 'interactive', maxChars: 1000 },
        timeoutMs: 5000,
      };
      const snapshotResult = await this.dispatchAndAwait(snapshotAction, 5000 + BROWSER_RESULT_GRACE_MS);
      if (!snapshotResult.ok || !snapshotResult.resultJson) {
        return this.commitFailure({
          actionId: randomUUID(),
          ok: false,
          status: 'error',
          error: 'COMMIT_REQUIRES_APPROVAL',
          text: 'Could not revalidate page context; action aborted.',
        });
      }
      const freshSnapshot = snapshotResult.resultJson as { snapshotId?: string; url?: string; elements?: any[]; frames?: any[] };
      // Verify URL context matches (strip query/fragment for comparison)
      const approvedUrlOriginPath = payload.approvedUrl ? new URL(payload.approvedUrl).origin + new URL(payload.approvedUrl).pathname : '';
      const freshUrlOriginPath = freshSnapshot.url ? new URL(freshSnapshot.url).origin + new URL(freshSnapshot.url).pathname : '';
      if (payload.approvedUrl && freshUrlOriginPath !== approvedUrlOriginPath) {
        // Page has navigated since approval; require new approval
        return this.commitContextChanged();
      }
      // Verify the target element still exists with same role/name (stable context)
      if (payload.snapshotId && freshSnapshot.elements) {
        const approvedElement = freshSnapshot.elements.find((el: any) => el.ref === payload.ref);
        if (!approvedElement) {
          // Target element no longer exists; require new approval
          return this.commitContextChanged();
        }
        // Compare element role and name to ensure it's the same element
        const approvedRole = payload.elementRole ?? '';
        const approvedName = payload.elementName ?? '';
        if (approvedRole && approvedElement.role !== approvedRole) {
          // Element role changed; require new approval
          return this.commitContextChanged();
        }
        if (approvedName && approvedElement.name !== approvedName) {
          // Element name changed; require new approval
          return this.commitContextChanged();
        }
      }
      // Check payment context on fresh snapshot
      const freshPaymentPage = freshSnapshot.elements?.some((el: any) => el.sensitive === 'payment') ?? false;
      const freshPaymentFrame = freshSnapshot.frames?.some((fr: any) => ['js.stripe.com', 'checkout.stripe.com', 'pay.google.com', 'www.paypal.com', 'adyen.com', 'braintreegateway.com'].some(host => fr.url.includes(host))) ?? false;
      const freshPaymentHost = freshSnapshot.url ? ['js.stripe.com', 'checkout.stripe.com', 'pay.google.com', 'www.paypal.com', 'adyen.com', 'braintreegateway.com'].some(host => freshSnapshot.url!.includes(host)) : false;
      if (freshPaymentPage || freshPaymentFrame || freshPaymentHost) {
        return this.commitFailure({
          actionId: randomUUID(),
          ok: false,
          status: 'error',
          error: 'COMMIT_REQUIRES_APPROVAL',
          text: 'Payment page: the owner must complete this step.',
        });
      }
      // For fill actions, require the original value to be available
      if (isFillAction) {
        const originalValue = this.commitOriginalValues.get(approval.approvalId);
        if (!originalValue) {
          // Transient value lost (e.g., after restart); cannot safely replay fill
          return this.commitFailure({
            actionId: randomUUID(),
            ok: false,
            status: 'error',
            error: 'COMMIT_REQUIRES_APPROVAL',
            text: 'Fill approval expired due to restart; please re-request the action.',
          });
        }
      }
      const actResult = await this.dispatchAndAwait({
        actionId: randomUUID(),
        action: 'act',
        taskId: payload.taskId,
        ref: payload.ref,
        kind: payload.kind as any,
        // Use the transient original value if available, fallback to redacted value
        value: this.commitOriginalValues.get(approval.approvalId) ?? payload.value,
        options: { allowCommit: true },
        approvalId: taskApprovalId,
        timeoutMs: ACT_DEVICE_TIMEOUT_MS,
      }, ACT_DEVICE_TIMEOUT_MS + BROWSER_RESULT_GRACE_MS);
      // Audit log for commit approval execution (strip query/fragment from URL)
      if (this.globalDb) {
        const auditUrl = payload.approvedUrl ? new URL(payload.approvedUrl).origin + new URL(payload.approvedUrl).pathname : '';
        this.globalDb.run(
          'INSERT INTO audit_log (ts, actor, action, entity_type, entity_id, detail_json) VALUES (?, ?, ?, ?, ?, ?)',
          Date.now(),
          'agent:browser',
          'browser.commit_executed',
          'browser_task',
          payload.taskId,
          JSON.stringify({
            url: auditUrl,
            ref: payload.ref,
            kind: payload.kind,
            decision: actResult.ok ? 'approved' : 'rejected',
            error: actResult.error ?? '',
            status: actResult.status ?? '',
          }),
        );
      }
      // Clean up transient value after use
      this.commitOriginalValues.delete(approval.approvalId);
      return actResult;
    }
    return { actionId: randomUUID(), ok: false, status: 'error', error: approval.status === 'expired' ? 'APPROVAL_EXPIRED' : 'REJECTED' };
  }

  /** Broadcast a commit replay failure to the supervisor and return it to an in-turn waiter. */
  private commitFailure(result: { actionId: string; ok: boolean; status: string; error: string; text?: string }): BrowserResult & { text?: string } {
    this.broadcastFrame('browser.result', result);
    return result as BrowserResult & { text?: string };
  }

  /** The page/element changed since the owner approved; nothing was executed. */
  private commitContextChanged(): BrowserResult & { text?: string } {
    return { actionId: randomUUID(), ok: false, status: 'error', error: 'COMMIT_CONTEXT_CHANGED', text: 'The page changed since approval; request the action again.' };
  }

  /** In-turn waiters and buffered outcomes for commit replays, keyed by approvalId. */
  private commitWaiters = new Map<string, (result: BrowserResult & { text?: string }) => void>();
  private commitOutcomes = new Map<string, BrowserResult & { text?: string }>();

  private settleCommit(approvalId: string, result: BrowserResult & { text?: string }): void {
    const waiter = this.commitWaiters.get(approvalId);
    if (waiter) {
      this.commitWaiters.delete(approvalId);
      waiter(result);
      return;
    }
    this.commitOutcomes.set(approvalId, result);
    setTimeout(() => this.commitOutcomes.delete(approvalId), 120_000).unref?.();
  }

  /** Await the bridge's commit replay outcome for an approved browser_commit (B7 §3.3). */
  public awaitCommitResult(approvalId: string, timeoutMs: number): Promise<BrowserResult & { text?: string }> {
    const buffered = this.commitOutcomes.get(approvalId);
    if (buffered) {
      this.commitOutcomes.delete(approvalId);
      return Promise.resolve(buffered);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.commitWaiters.delete(approvalId);
        resolve({ actionId: approvalId, ok: false, status: 'timeout', error: 'COMMIT_RESULT_TIMEOUT' } as BrowserResult);
      }, timeoutMs);
      timer.unref?.();
      this.commitWaiters.set(approvalId, (result) => { clearTimeout(timer); resolve(result); });
    });
  }

  /** Scope asks whose navigation an in-turn caller resumes itself. */
  private claimedBrowserApprovals = new Set<string>();

  public claimBrowserApproval(approvalId: string): void {
    this.claimedBrowserApprovals.add(approvalId);
  }

  /** Block until the owner decides an approval (edited counts as approved). */
  public awaitApprovalDecision(approvalId: string, signal?: AbortSignal): Promise<'approved' | 'rejected' | 'expired' | 'aborted'> {
    if (!this.approvalManager) return Promise.resolve('rejected');
    return awaitApprovalOutcome(this.approvalManager, approvalId, signal);
  }

  /** Resolve the active project's workspace root for per-run tool execution.
   *  Never calls process.chdir(); the root is resolved per-run from the project
   *  registry and applied as the spawn cwd. */
  /** Id of the active project (tool calls without a known session resolve against it). */
  get activeProjectId(): string {
    return this.currentProjectId;
  }

  resolveActiveWorkspaceRoot(): string {
    if (this.projectManager) {
      try {
        return this.projectManager.resolveWorkspace(this.currentProjectId);
      } catch {
        /* fall through to the process working directory */
      }
    }
    return process.cwd();
  }

/** Switch the active project, reopening its isolated database and loading its
 *  current session. Returns the project and the active session id.
 *  If agentId is provided, picks the latest session for that agent. */
private switchProject(projectId: string, agentId?: string): { project: ProjectEntry; sessionId: string } {
  if (!this.projectManager) throw new Error('PROJECT_MANAGER_NOT_CONFIGURED');
  const project = this.projectManager.getProject(projectId);
  if (!project) throw new Error(`PROJECT_NOT_FOUND: ${projectId}`);
  this.currentProjectId = projectId;
  this.projectDb = this.projectManager.openProjectDb(projectId);
  // Rebind project-scoped managers to the new project's database and id so
  // notes and schedules are written to the selected project.
  if (this.scheduleManager) {
    this.scheduleManager = new ScheduleManager(this.projectDb, projectId);
  }
  if (this.notesManager) {
    this.notesManager = new NotesManager(this.projectDb, projectId);
  }
  // Invalidate the per-project prompt-context cache for the new active project.
  this.projectContextCache.clear();

  // Load (or create) the active session for the project so chat history is
  // available immediately after switching. If agentId is provided, pick the
  // latest session for that agent; otherwise pick the most recent session overall.
  let sessionId: string;
  if (agentId) {
    const sessions = this.projectDb.query<{ id: string }>(
      'SELECT id FROM sessions WHERE project_id = ? AND agent_id = ? ORDER BY last_message_at DESC LIMIT 1',
      projectId,
      agentId,
    );
    sessionId = sessions[0]?.id;
  } else {
    const sessions = this.projectDb.query<{ id: string }>(
      'SELECT id FROM sessions WHERE project_id = ? ORDER BY last_message_at DESC LIMIT 1',
      projectId,
    );
    sessionId = sessions[0]?.id;
  }
  // A project without a conversation gets a fresh id; the session row is
  // created by the first chat.send, never by switching.
  if (!sessionId) sessionId = randomUUID();
  return { project, sessionId };
}

  /** Build the `<project_context>` system message prepended to every LLM prompt
   *  so the provider knows the active project's name, type, workspace root and
   *  access restrictions. Client-controlled values are XML-escaped to prevent
     *  system-prompt escape via attribute breakout. */
  private projectContextMessage(): ChatMessage {
    let project: ProjectEntry | null = null;
    if (this.projectManager) {
      project = this.projectManager.getProject(this.currentProjectId);
    }
    const root = project ? project.workspaceDir : process.cwd();
    const restrictions = project
      ? this.projectRestrictions(project.type)
      : 'No active project; default sandbox restrictions apply.';
    if (!project) {
      // No active project: no context to inject; zero token impact on the prompt.
      return { role: 'system', content: '' };
    }
    const cached = this.projectContextCache.get(project.id);
    if (cached !== undefined) {
      return { role: 'system', content: cached };
    }
    const name = this.xmlEscape(project.name);
    const escapedRoot = this.xmlEscape(root);
    let document = '';
    if (project.type === 'single_file' && project.contextPath) {
      // The bound document is the project's context: include it (capped) in every prompt.
      const doc = readContextDocument(root, project.contextPath, PROJECT_DOCUMENT_MAX_CHARS);
      if (doc) {
        document = `\n<project_document path="${this.xmlEscape(project.contextPath)}"${doc.truncated ? ' truncated="true"' : ''}>\n${this.xmlEscape(doc.text)}\n</project_document>`;
      }
    }
    const content = `<project_context name="${name}" type="${project.type}" root="${escapedRoot}" restrictions="${this.xmlEscape(restrictions)}">\nOperating within project "${name}" (type: ${project.type}). Workspace root: ${escapedRoot}. ${restrictions}${document}\n</project_context>`;
    this.projectContextCache.set(project.id, content);
    return { role: 'system', content: content };
  }

  /**
   * Whole-file transfer in and out of a project workspace (`pa project import|export`).
   * Paths are validated by projects/files.ts; writes are limited to git_repo and
   * single_file projects. Each reply uses the request's type (finish → projects.import.finished,
   * abort → projects.import.aborted).
   */
  private async handleProjectFiles(ws: WebSocket, type: string, p: Record<string, unknown>): Promise<void> {
    const replyType = type === 'projects.import.finish' ? 'projects.import.finished' : type === 'projects.import.abort' ? 'projects.import.aborted' : type;
    const reply = (body: Record<string, unknown>) => ws.send(JSON.stringify(this.makeEnvelope(replyType, body)));
    const fail = (reason: string, message: string) => reply({ ok: false, reason, message, projectId: p.projectId ?? null, path: p.path ?? null });
    if (!this.projectManager) { fail('PROJECT_MANAGER_NOT_CONFIGURED', 'projects are not available'); return; }
    const project = typeof p.projectId === 'string' ? this.projectManager.getProject(p.projectId) : null;
    if (!project) { fail('PROJECT_NOT_FOUND', 'no such project'); return; }
    if (type === 'projects.import.abort') {
      // Undo of an import that was cancelled or failed part-way: the whole project goes.
      if (p.confirm !== true) { fail('CONFIRMATION_REQUIRED', 'removing a project cannot be undone'); return; }
      if (project.id === this.currentProjectId) { fail('PROJECT_ACTIVE', 'switch to another project first'); return; }
      try {
        this.projectManager.removeUnfinishedImport(project.id);
        this.projectContextCache.delete(project.id);
        reply({ ok: true, projectId: project.id });
      } catch (e: any) {
        if (e instanceof ProjectFileError) fail(e.reason, e.message);
        else fail('PROJECT_FILES_FAILED', e?.message ?? String(e));
      }
      return;
    }
    const root = project.workspaceDir;
    // Only generated workspaces under the projects folder: an older project created with a custom
    // workspaceDir could otherwise point the transfer at the app's own data.
    try {
      const rel = relativePath(realpathSync(this.projectManager.workspacesRoot()), realpathSync(root));
      if (rel === '' || rel.startsWith('..') || isAbsolutePath(rel)) { fail('PROJECT_OUTSIDE_WORKSPACES', 'this project\'s folder is not in the projects area'); return; }
    } catch { fail('PROJECT_OUTSIDE_WORKSPACES', 'this project has no folder'); return; }
    const writable = project.type === 'git_repo' || project.type === 'single_file';
    try {
      if (type === 'projects.files.list') {
        const { files, nextCursor, truncated, total } = listProjectFilesPage(root, Number(p.cursor ?? 0));
        reply({ ok: true, projectId: project.id, type: project.type, contextPath: project.contextPath ?? null, files, nextCursor, truncated, total });
      } else if (type === 'projects.files.get') {
        const { data, size, eof } = readFileChunk(root, p.path, Number(p.offset ?? 0), Number(p.length ?? FILE_CHUNK_BYTES));
        reply({ ok: true, projectId: project.id, path: p.path, offset: Number(p.offset ?? 0), size, eof, data: data.toString('base64') });
      } else if (type === 'projects.files.put') {
        if (!writable) { fail('PROJECT_TYPE_RESTRICTED', `${project.type} projects do not hold files`); return; }
        const data = typeof p.data === 'string' ? Buffer.from(p.data, 'base64') : Buffer.alloc(0);
        if (project.type === 'git_repo' && typeof p.path === 'string' && p.path.startsWith(`${UPLOAD_DIR}/`)) excludeUploadsFromGit(root);
        const { size } = putFileChunk(root, p.path, Number(p.offset ?? 0), data);
        if (p.path === project.contextPath) this.projectContextCache.delete(project.id);
        reply({ ok: true, projectId: project.id, path: p.path, size });
      } else if (type === 'projects.files.delete') {
        // Owner action from the phone's file browser (the app confirms first).
        if (!writable) { fail('PROJECT_TYPE_RESTRICTED', `${project.type} projects do not hold files`); return; }
        if (p.confirm !== true) { fail('CONFIRMATION_REQUIRED', 'deleting a file cannot be undone'); return; }
        if (project.type === 'single_file' && p.path === project.contextPath) { fail('CONTEXT_DOCUMENT', 'this file is the project\'s document and cannot be deleted'); return; }
        deleteProjectFile(root, p.path);
        reply({ ok: true, projectId: project.id, path: p.path });
      } else {
        if (!writable) { fail('PROJECT_TYPE_RESTRICTED', `${project.type} projects cannot be imported into`); return; }
        let contextPath: string | undefined;
        if (project.type === 'single_file') {
          resolveProjectPath(root, p.contextPath);
          contextPath = String(p.contextPath);
          if (!listProjectFiles(root).files.some((f) => f.path === contextPath)) { fail('NOT_FOUND', 'the context document was not uploaded'); return; }
        }
        const { commit } = await this.projectManager.finishImport(project.id, { message: typeof p.message === 'string' ? p.message : undefined, contextPath });
        this.projectContextCache.delete(project.id);
        // The source folder's origin (sent without credentials). A remote that cannot be set
        // does not undo the import: the reply says why.
        let remote: Record<string, unknown> = {};
        if (project.type === 'git_repo' && typeof p.remoteUrl === 'string' && p.remoteUrl) {
          if (!this.config.setProjectRemote) {
            remote = { remoteError: 'GIT_NOT_CONFIGURED: remotes are not available' };
          } else {
            try {
              const set = await this.config.setProjectRemote(project.id, 'origin', p.remoteUrl);
              remote = { remote: { name: set.remote, url: set.url, host: set.host } };
            } catch (e) {
              remote = { remoteError: e instanceof Error ? e.message : String(e) };
            }
          }
        }
        reply({ ok: true, projectId: project.id, type: project.type, files: listProjectFiles(root).files.length, ...(commit ? { commit } : {}), ...(contextPath ? { contextPath } : {}), ...remote });
      }
    } catch (e: any) {
      if (e instanceof ProjectFileError) fail(e.reason, e.message);
      else fail('PROJECT_FILES_FAILED', e?.message ?? String(e));
    }
  }

  /** Escape a string for safe interpolation into XML attribute / text content. */
  private xmlEscape(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  private projectRestrictions(type: ProjectType): string {
    switch (type) {
      case 'git_repo':
        return 'Full read/write access to files within the workspace root only; no access outside it.';
      case 'single_file':
        return 'Access limited to the single bound context document; no other filesystem access.';
      case 'notes_only':
        return 'No external filesystem access; scratchpad notes only.';
    }
  }

  start() {
    // Frames of turns are stored with their sequence number: keep numbering after them.
    this.seq = Math.max(this.seq, lastStoredSeq(this.projectDb));
    this.wss = new WebSocketServer({ port: this.config.port, host: this.config.host });
    this.wss.on('listening', () => {
      const addr = this.wss.address();
      logEvent({
        level: 'info',
        ts: Date.now(),
        pid: process.pid,
        msg: 'bridge.listening',
        host: typeof addr === 'object' && addr ? addr.address : this.config.host,
        port: typeof addr === 'object' && addr ? addr.port : this.config.port,
      });
    });
    this.wss.on('error', (err: NodeJS.ErrnoException) => {
      logEvent({
        level: 'error',
        ts: Date.now(),
        pid: process.pid,
        msg: 'bridge.bind.error',
        code: err.code,
        port: this.config.port,
        message: err.message,
      });
    });
    this.wss.on('connection', (ws, req) => {
      this.clients.add(ws);
      ws.on('close', () => { this.clients.delete(ws); this.turns.detach(ws); });
      const token = req.headers['x-token'];
      if (token !== this.config.token) {
        logEvent({
          level: 'warn',
          ts: Date.now(),
          pid: process.pid,
          msg: 'bridge.connection.auth.rejected',
          connectionId: req.socket.remoteAddress,
        });
        this.sendError(ws, 1001, 'Unauthorized', false);
        ws.close(4001, 'unauthorized');
        return;
      }
      logEvent({
        level: 'info',
        ts: Date.now(),
        pid: process.pid,
        msg: 'bridge.connection.accepted',
        connectionId: req.socket.remoteAddress,
      });
      ws.on('message', async (data) => {
        let msg: Envelope;
        try {
          msg = JSON.parse(data.toString()) as Envelope;
        } catch {
          this.sendError(ws, 3000, 'Invalid JSON', false);
          return;
        }
        const validation = this.validateEnvelope(msg);
        if (!validation.valid) {
          this.sendError(ws, 1004, validation.error ?? 'Invalid frame envelope', false);
          return;
        }
        try {
          if (msg.type === 'hello') {
            const p = (msg.payload ?? {}) as { resumeFromSeq?: number; capabilities?: unknown };
            const resumeFromSeq = p.resumeFromSeq ?? 0;
            // Admin Gateway upstreams (one per paired computer) say so in their hello.
            if (Array.isArray(p.capabilities) && p.capabilities.includes('gateway')) this.gatewayClients.add(ws);
            logEvent({
              level: 'info',
              ts: Date.now(),
              pid: process.pid,
              msg: 'bridge.hello.received',
              connectionId: req.socket.remoteAddress,
              resumeFromSeq,
            });
            if (resumeFromSeq > 0) {
              // Frames of turns this process no longer holds in memory (after a restart, or a
              // long gap) come from storage first, then the memory buffer.
              const oldestInMemory = this.replayBuffer[0]?.seq ?? this.seq + 1;
              if (resumeFromSeq + 1 < oldestInMemory) {
                for (const frame of storedFramesAfter(this.projectDb, resumeFromSeq, oldestInMemory)) ws.send(frame);
              }
              for (const entry of this.replayBuffer) {
                if ((entry.seq ?? 0) <= resumeFromSeq || entry.type === 'ready') continue;
                ws.send(JSON.stringify(this.hydrateReplayEntry(entry)));
              }
              // A client that reconnected follows the turns still running (TurnEngine).
              if (!this.gatewayClients.has(ws)) this.turns.attachAll(ws);
            }
            const readySeq = this.seq + 1;
            const ready = this.makeEnvelope('ready', { ok: true, serverSeq: readySeq });
            ws.send(JSON.stringify(ready));
            logEvent({
              level: 'info',
              ts: Date.now(),
              pid: process.pid,
              msg: 'bridge.ready.sent',
              connectionId: req.socket.remoteAddress,
              serverSeq: readySeq,
            });
            this.sendScheduleSync(ws);
            ws.send(JSON.stringify({ v: 1, id: randomUUID(), type: 'turns.activity', ts: Date.now(), payload: this.turnActivityPayload() }));
            if (!this.orphansChecked) {
              // Turns lost by a stopped runtime resume once the app is back (it hands over
              // the provider keys right after `ready`).
              this.orphansChecked = true;
              setTimeout(() => { void this.resumeOrphanTurns(); }, ORPHAN_RESUME_DELAY_MS).unref?.();
            }
            // Broadcast non-closed browser tasks to supervisor on connect
            if (this.browserTaskStore) {
              const tasks = this.browserTaskStore.loadNonClosed();
              for (const task of tasks) {
                ws.send(JSON.stringify(this.makeEnvelope('browser.task', {
                  taskId: task.taskId,
                  op: 'open',
                  agentId: task.agentId,
                  sessionId: task.sessionId,
                  goal: task.goal,
                  domains: task.domains,
                  space: task.space,
                  spaceKey: task.spaceKey,
                  status: task.status,
                  expiresAt: task.expiresAt,
                  approvalId: task.approvalId,
                  httpHosts: task.httpHosts,
                })));
              }
              // Tasks the boot reconciliation closed: tear down any WebView that
              // survived the runtime and drop them from the device registry.
              for (const task of this.bootClosedBrowserTasks) {
                ws.send(JSON.stringify(this.makeEnvelope('browser.action', { actionId: randomUUID(), action: 'close', taskId: task.taskId })));
                ws.send(JSON.stringify(this.makeEnvelope('browser.task', browserTaskCloseFrame(task))));
              }
              // Owner-held tasks are only kept while their WebView still exists.
              void this.reconcileOwnerHeldBrowserTasks();
            }
          } else if (msg.type === 'ping') {
            ws.send(JSON.stringify(this.makeEnvelope('pong', { ts: Date.now() })));
            } else {
              await this.handleMessage(ws, msg);
            }
        } catch (e) {
          this.sendError(ws, 3000, 'Invalid frame', false);
        }
      });
      ws.on('error', (err: Error) => {
        logEvent({
          level: 'error',
          ts: Date.now(),
          pid: process.pid,
          msg: 'bridge.connection.error',
          connectionId: req.socket.remoteAddress,
          message: err.message,
        });
      });
      ws.on('close', (code: number, reason: Buffer) => {
        logEvent({
          level: 'info',
          ts: Date.now(),
          pid: process.pid,
          msg: 'bridge.connection.closed',
          connectionId: req.socket.remoteAddress,
          code,
          reason: reason.toString(),
        });
      });
    });
  }

  private validateEnvelope(raw: any): { valid: boolean; error?: string } {
    if (!raw || typeof raw !== 'object') return { valid: false, error: 'Envelope must be an object' };
    if (raw.v !== 1) return { valid: false, error: 'Invalid envelope protocol version' };
    if (typeof raw.id !== 'string' || !raw.id) return { valid: false, error: 'Missing or invalid envelope id' };
    if (typeof raw.type !== 'string' || !raw.type) return { valid: false, error: 'Missing or invalid envelope type' };
    if (typeof raw.ts !== 'number') return { valid: false, error: 'Missing or invalid envelope timestamp' };
    if (raw.payload === undefined) return { valid: false, error: 'Missing envelope payload' };
    return { valid: true };
  }

  /** Route a frame family to a feature module (see bridge/extensions.ts). Returns its broadcaster. */
  registerFrameExtension(extension: BridgeFrameExtension): (type: string, payload: unknown) => void {
    this.frameExtensions.push(extension);
    return (type, payload) => this.broadcastFrame(type, payload);
  }

  private connectionFor(ws: WebSocket): BridgeConnection {
    let conn = this.connections.get(ws);
    if (!conn) {
      conn = {
        send: (type, payload) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(this.makeEnvelope(type, payload)));
        },
        // Unsequenced like sendError: never enters the replay buffer or its disk spill.
        sendSensitive: (type, payload) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ v: 1, id: randomUUID(), type, ts: Date.now(), payload }));
        },
        onClose: (listener) => {
          ws.once('close', listener);
        },
        isOpen: () => ws.readyState === WebSocket.OPEN,
        isGateway: () => this.gatewayClients.has(ws),
      };
      this.connections.set(ws, conn);
    }
    return conn;
  }

  private async handleMessage(ws: WebSocket, msg: Envelope) {
    for (const extension of this.frameExtensions) {
      if (await extension.handleFrame(this.connectionFor(ws), msg.type, msg.payload)) return;
    }
    if (msg.type === 'approval.decide') {
      const p = msg.payload as any;
      if (this.approvalManager && p?.approvalId && p?.decision) {
        const result = this.approvalManager.decide(p.approvalId, p.decision, {
          eventId: p.eventId ?? msg.id,
          editedPayload: p.editedPayload,
          ...(Array.isArray(p.selection) ? { selection: p.selection } : {}),
        });
        // Broadcast: the supervisor clears the ask's notification and other views (Asks tab)
        // update, whichever client decided.
        this.broadcastFrame('approval.decided', { ...result, approvalId: p.approvalId });
        if (result.kind === 'browser_task' || result.kind === 'browser_action' || result.kind === 'browser_scope' || result.kind === 'browser_commit') this.onBrowserApprovalDecided(result);
        return;
      }
    } else if (msg.type === 'approval.expire') {
      const p = msg.payload as any;
      if (this.approvalManager && p?.approvalId) {
        const result = this.approvalManager.expire(p.approvalId, p.eventId ?? msg.id);
        ws.send(JSON.stringify(this.makeEnvelope('approval.expired', result)));
        if (result.kind === 'browser_task' || result.kind === 'browser_action' || result.kind === 'browser_scope' || result.kind === 'browser_commit') this.onBrowserApprovalDecided(result);
        return;
      }
    } else if (msg.type === 'approvals.list') {
      const pending = this.approvalManager ? this.approvalManager.listPending() : [];
      const approvals = pending.map((approval) => {
        // Resolve durable task ownership. A task ID is never an agent ID.
        const task = approval.taskId ? this.projectDb?.query<{ agent_id: string; input_json: string }>(
          'SELECT agent_id, input_json FROM tasks WHERE id = ?', approval.taskId,
        )[0] : undefined;
        let sessionId: string | undefined;
        if (task) {
          try {
            const input: unknown = JSON.parse(task.input_json);
            if (typeof input === 'object' && input !== null && 'sessionId' in input && typeof input.sessionId === 'string') {
              const session = this.projectDb?.query<{ agent_id: string; project_id: string }>(
                'SELECT agent_id, project_id FROM sessions WHERE id = ?', input.sessionId,
              )[0];
              if (session?.agent_id === task.agent_id && session.project_id === this.currentProjectId) sessionId = input.sessionId;
            }
          } catch { /* Legacy requests can have unknown thread ownership. */ }
        }
        if (!task) {
          // B7 §3.1: browser asks carry their verified chat owner in the payload.
          const owner = this.verifiedPayloadOwner(approval.payload);
          if (owner) return { ...approval, agentId: owner.agentId, sessionId: owner.sessionId, agentName: this.agentDisplayName(owner.agentId) };
        }
        return { ...approval, agentId: task?.agent_id, sessionId, ...(task?.agent_id ? { agentName: this.agentDisplayName(task.agent_id) } : {}) };
      });
      ws.send(JSON.stringify(this.makeEnvelope('approvals.list', { approvals })));
      return;
    } else if (msg.type === 'approvals.recent') {
      const p = msg.payload as any;
      const limit = Math.min(Math.max(1, p?.limit ?? 10), 50);
      const rows = this.globalDb?.query<{
        id: number;
        ts: number;
        actor: string;
        action: string;
        entity_id: string;
        detail_json: string;
      }>(
        "SELECT id, ts, actor, action, entity_id, detail_json FROM audit_log WHERE action = 'approval.decided' ORDER BY ts DESC LIMIT ?",
        limit,
      ) ?? [];
      const decisions = rows.map((r) => {
        let hash = '';
        try {
          const detail = JSON.parse(r.detail_json);
          hash = detail.payloadHash || (detail.editedPayload ? 'hash-' + String(r.id) : '');
        } catch { /* empty */ }
        return {
          id: r.id,
          ts: r.ts,
          actor: r.actor,
          approvalId: r.entity_id,
          payloadHash: hash,
        };
      });
      ws.send(JSON.stringify(this.makeEnvelope('approvals.recent', { decisions })));
      return;
    } else if (msg.type === 'schedule.runs') {
      // R4 run history: one schedule's runs, or the project's latest (Home inbox).
      const p = (msg.payload ?? {}) as { scheduleId?: unknown; limit?: unknown };
      let runs: ScheduleRun[] = [];
      try {
        const limit = typeof p.limit === 'number' ? p.limit : 20;
        if (typeof p.scheduleId === 'string' && p.scheduleId) {
          const scope = this.scheduleScopeOf(p.scheduleId);
          runs = scope ? new ScheduleRunStore(scope.db).list({ scheduleId: p.scheduleId, limit }) : [];
        } else {
          runs = this.scheduleScopes().flatMap((scope) => new ScheduleRunStore(scope.db).list({ limit }))
            .sort((a, b) => b.startedAt - a.startedAt).slice(0, Math.max(1, Math.min(200, limit)));
        }
      } catch { /* a database before R4: no history */ }
      ws.send(JSON.stringify(this.makeEnvelope('schedule.runs', { projectId: this.currentProjectId, scheduleId: typeof p.scheduleId === 'string' ? p.scheduleId : null, runs })));
      return;
    } else if (msg.type === 'schedule.sync') {
      if (this.scheduleManager) {
        this.broadcastScheduleSync();
        return;
      }
    } else if (msg.type === 'browser.tasks.sync') {
      // Supervisor requests all non-closed tasks; reply with one browser.task per task
      if (this.browserTaskStore) {
        const tasks = this.browserTaskStore.loadNonClosed();
        for (const task of tasks) {
          this.broadcastFrame('browser.task', {
            taskId: task.taskId,
            op: 'open',
            agentId: task.agentId,
            sessionId: task.sessionId,
            goal: task.goal,
            domains: task.domains,
            space: task.space,
            spaceKey: task.spaceKey,
            status: task.status,
            expiresAt: task.expiresAt,
            approvalId: task.approvalId,
            httpHosts: task.httpHosts,
          });
        }
      }
      return;
    } else if (msg.type === 'browser.mode') {
      // Runtime handles mode changes; update task store and broadcast
      // B8 §6.2: owner mode requests go through the state machine, never a raw overwrite.
      const payload = msg.payload as { taskId: string; mode: string; reason?: string; note?: string; at: number };
      if (this.browserTaskStore && payload?.taskId) {
        const task = this.browserTaskStore.get(payload.taskId);
        if (task && task.status !== 'closed') {
          const note = typeof payload.note === 'string' ? payload.note.slice(0, 200) : undefined;
          const trigger = ownerModeTrigger(task.mode, payload.mode, payload.reason, note);
          const to = trigger ? applyBrowserModeTrigger(task, this.browserTaskStore, (t, f) => this.broadcastFrame(t, f), trigger) : null;
          if (to === 'CLOSED') this.ownerStoppedTask(task);
          if (to) this.pushBrowserCard(task);
          else ws.send(JSON.stringify(this.makeEnvelope('browser.mode', { taskId: task.taskId, mode: task.mode, rejected: true, at: Date.now() })));
        }
      }
      return;
    } else if (msg.type === 'browser.takeover') {
      // Agent requested takeover; forward to supervisor
      this.broadcastFrame('browser.takeover', msg.payload);
      return;
    } else if (msg.type === 'browser.settings.spaces') {
      // List browser spaces from task store
      if (this.browserTaskStore) {
        const tasks = this.browserTaskStore.loadAll();
        const spacesMap = new Map<string, { name: string; label: string; lastUsed: number; isActive: boolean; isEphemeral: boolean }>();
        for (const task of tasks) {
          // An ephemeral space is deleted on the device when its task closes; nothing left to list or clear.
          if (task.space === 'ephemeral' && task.status === 'closed') continue;
          const key = task.space + ':' + (task.spaceKey ?? '');
          if (!spacesMap.has(key)) {
            let label: string;
            let isEphemeral = false;
            if (task.space === 'owner') {
              label = 'Owner';
            } else if (task.space === 'agent') {
              label = `Agent ${task.spaceKey ?? task.agentId ?? 'unknown'}`;
            } else {
              label = `Ephemeral ${task.taskId.slice(0, 8)}`;
              isEphemeral = true;
            }
            spacesMap.set(key, {
              name: task.space + (task.spaceKey ? ':' + task.spaceKey : ''),
              label,
              lastUsed: task.createdAt,
              isActive: task.status !== 'closed',
              isEphemeral,
            });
          } else {
            const existing = spacesMap.get(key)!;
            if (task.createdAt > existing.lastUsed) {
              spacesMap.set(key, { ...existing, lastUsed: task.createdAt, isActive: task.status !== 'closed' });
            } else if (task.status !== 'closed') {
              spacesMap.set(key, { ...existing, isActive: true });
            }
          }
        }
        // Ensure owner space always exists
        if (!spacesMap.has('owner:')) {
          spacesMap.set('owner:', { name: 'owner', label: 'Owner', lastUsed: 0, isActive: true, isEphemeral: false });
        }
        const spaces = Array.from(spacesMap.values());
        ws.send(JSON.stringify(this.makeEnvelope('browser.settings.spaces', { spaces })));
      } else {
        ws.send(JSON.stringify(this.makeEnvelope('browser.settings.spaces', { spaces: [] })));
      }
      return;
    } else if (msg.type === 'browser.settings.httpHosts') {
      // Get allowed HTTP hosts from config
      if (this.configManager) {
        const value = this.configManager.getConfig('browser.http_hosts');
        let hosts: string[] = [];
        if (value) {
          try {
            hosts = JSON.parse(value);
          } catch {
            hosts = [];
          }
        }
        ws.send(JSON.stringify(this.makeEnvelope('browser.settings.httpHosts', { hosts })));
      } else {
        ws.send(JSON.stringify(this.makeEnvelope('browser.settings.httpHosts', { hosts: [] })));
      }
      return;
    } else if (msg.type === 'browser.settings.cookies') {
      // Forward to supervisor to query CookieManager in BrowserHostService
      this.broadcastFrame('browser.settings.cookies.request', { requestId: msg.id });
      return;
    } else if (msg.type === 'browser.settings.clearSpace') {
      // Forward to supervisor to clear space in BrowserHostService
      const p = msg.payload as { space?: string };
      this.broadcastFrame('browser.settings.clearSpace.request', { requestId: msg.id, space: p?.space });
      return;
    } else if (msg.type === 'browser.settings.clearData') {
      // Forward to supervisor to clear all browser data in BrowserHostService
      this.broadcastFrame('browser.settings.clearData.request', { requestId: msg.id });
      return;
    } else if (msg.type === 'browser.settings.capabilities') {
      // Ask the supervisor to query WebView capabilities inside :browser (bound on demand).
      this.broadcastFrame('browser.settings.capabilities.request', { requestId: msg.id });
      return;
    } else if (msg.type === 'browser.settings.response') {
      // Supervisor relays a :browser settings reply. `ws` is the supervisor's socket, so the
      // reply must go to the Settings clients: broadcast it under the request's frame type.
      const payload = msg.payload as { type?: string; payload?: unknown };
      if (typeof payload?.type === 'string' && payload.type.startsWith('browser.settings.') && payload.payload) {
        this.broadcastFrame(payload.type.replace(/\.response$/, ''), payload.payload);
      }
      return;
    } else if (msg.type === 'browser.settings.cookies.response') {
      this.broadcastFrame('browser.settings.cookies', msg.payload);
      return;
    } else if (msg.type === 'browser.settings.clearSpace.response') {
      this.broadcastFrame('browser.settings.clearSpace', msg.payload);
      return;
    } else if (msg.type === 'browser.settings.clearData.response') {
      this.broadcastFrame('browser.settings.clearData', msg.payload);
      return;
    } else if (msg.type === 'browser.event') {
      // Forward browser events from supervisor to all connected clients (runtime UI, etc.)
      this.broadcastFrame('browser.event', msg.payload);
      // B8: page events keep the task's current url/title and the chat card in sync.
      const ev = msg.payload as { taskId?: string; type?: string; url?: string; title?: string } | undefined;
      if (ev?.type === 'page' && typeof ev.taskId === 'string' && typeof ev.url === 'string' && this.browserTaskStore) {
        const task = this.browserTaskStore.get(ev.taskId);
        if (task && task.status !== 'closed') {
          recordBrowserPage(task, ev.url, typeof ev.title === 'string' ? ev.title : undefined);
          this.browserTaskStore.set(task);
          this.pushBrowserCard(task);
        }
      }
      // A navigation the device refused (outside the approved sites): remembered so the click
      // that caused it can tell the agent instead of reporting an unchanged page.
      if (ev?.type === 'navigation_blocked' && typeof ev.taskId === 'string' && this.browserTaskStore) {
        const task = this.browserTaskStore.get(ev.taskId);
        if (task && task.status !== 'closed') {
          const p = msg.payload as { url?: string; detail?: string; at?: number };
          task.lastBlocked = { url: p.url ?? '', detail: p.detail ?? 'blocked', at: Date.now() };
          this.browserTaskStore.set(task);
        }
      }
      // The renderer died: the task's page is gone, so the task cannot continue.
      if (ev?.type === 'renderer_gone' && typeof ev.taskId === 'string' && this.browserTaskStore) {
        const task = this.browserTaskStore.get(ev.taskId);
        if (task && closeGoneBrowserTask(task, this.browserTaskStore, (t, f) => this.broadcastFrame(t, f), 'stale')) this.pushBrowserCard(task);
      }
      // Write audit log for browser events (exclude sensitive dialog text)
      if (this.globalDb) {
        const payload = msg.payload as { taskId?: string; type?: string; url?: string; detail?: string; at?: number };
        const isDialog = payload?.type === 'dialog';
        const detailJson = JSON.stringify({
          url: payload?.url ?? '',
          detail: isDialog ? '[dialog content redacted]' : (payload?.detail ?? ''),
          timestamp: payload?.at ?? Date.now(),
        });
        this.globalDb.run(
          'INSERT INTO audit_log (ts, actor, action, entity_type, entity_id, detail_json) VALUES (?, ?, ?, ?, ?, ?)',
          Date.now(),
          'agent:browser',
          `browser.${payload?.type ?? 'unknown'}`,
          'browser_task',
          payload?.taskId ?? '',
          detailJson,
        );
      }
      return;
    } else if (msg.type === 'schedule.update') {
      const p = msg.payload as any;
      if (this.scheduleManager) {
        const action: string = p?.action ?? 'update';
        const target = p?.schedule ?? p;
        const id: string | undefined = target?.id ?? p?.id;
        try {
          // R4: a schedule lives in its project's database, whichever project is open.
          // A new schedule goes to the open project's own database (never the legacy start-up store).
          const owner = id ? this.scheduleScopeOf(id)?.manager : undefined;
          const manager = owner ?? this.scheduleScopes().find((scope) => scope.projectId === this.currentProjectId)?.manager ?? this.scheduleManager;
          if (action === 'delete') {
            if (!id) throw new Error('schedule.update delete requires id');
            const deleted = manager.delete(id);
            ws.send(JSON.stringify(this.makeEnvelope('schedule.updated', { id, deleted })));
            this.broadcastScheduleSync();
            return;
          }
          if (action === 'toggle' || action === 'pause' || action === 'resume') {
            if (!id) throw new Error('schedule.update toggle requires id');
            const existing = manager.get(id);
            if (!existing) throw new Error(`Schedule not found: ${id}`);
            const enabled =
              action === 'pause' ? false : action === 'resume' ? true : (p?.enabled ?? !existing.enabled);
            const result = manager.update({ id, enabled });
            ws.send(JSON.stringify(this.makeEnvelope('schedule.updated', result)));
            this.broadcastScheduleSync();
            return;
          }
          if (action === 'run_now') {
            if (!id) throw new Error('schedule.update run_now requires id');
            const result = manager.runNow(id);
            ws.send(JSON.stringify(this.makeEnvelope('schedule.updated', result)));
            this.broadcastScheduleSync();
            ws.send(JSON.stringify(this.makeEnvelope('schedule.dispatched', { count: 1, due: [{ id: result.id, agentId: result.agentId, title: result.title }], trigger: 'manual' })));
            const scope = this.scheduleScopeOf(id);
            if (scope) void this.runSchedules([{ schedule: result, scope }], 'manual');
            return;
          }
          if (!id) throw new Error('schedule.update requires a schedule id');
          const result = manager.upsert({
            id,
            projectId: target.projectId,
            agentId: target.agentId,
            cronExpr: target.cronExpr ?? null,
            runAt: target.runAt ?? null,
            nextRun: target.nextRun,
            enabled: target.enabled ?? true,
            wakePolicy: target.wakePolicy ?? 'wake_and_ask',
            preauthJson: target.preauthJson ?? null,
            // R4 task fields: absent = unchanged on an update.
            ...(target.title !== undefined ? { title: target.title } : {}),
            ...(target.prompt !== undefined ? { prompt: target.prompt } : {}),
            ...(typeof target.notify === 'boolean' ? { notify: target.notify } : {}),
            ...(target.approvalWindowMs !== undefined ? { approvalWindowMs: target.approvalWindowMs } : {}),
            ...(target.template !== undefined ? { template: target.template } : {}),
            // R6 job fields: absent = unchanged on an update.
            ...(target.mode !== undefined ? { mode: target.mode } : {}),
            ...(target.delayMs !== undefined ? { delayMs: target.delayMs } : {}),
            ...(target.notifyPolicy !== undefined ? { notifyPolicy: target.notifyPolicy } : {}),
            ...(target.maxRuns !== undefined ? { maxRuns: target.maxRuns } : {}),
            ...(target.untilAt !== undefined ? { untilAt: target.untilAt } : {}),
            ...(typeof target.agentCanEnd === 'boolean' ? { agentCanEnd: target.agentCanEnd } : {}),
          });
          ws.send(JSON.stringify(this.makeEnvelope('schedule.updated', result)));
          this.broadcastScheduleSync();
          return;
        } catch (e: any) {
          this.sendError(ws, 4001, `schedule.update failed: ${e?.message ?? String(e)}`, false);
          return;
        }
      }
    } else if (msg.type === 'notes.search') {
      if (this.notesManager) {
        const p = msg.payload as any;
        const notes = this.notesForProject(p?.projectId);
        const mode = p?.mode ?? 'fts';
        const limit = p?.limit ?? 20;
        const runSearch = async () => {
          if (mode === 'semantic') {
            const results = await notes.semanticSearch(p?.query ?? '', {
              limit,
              threshold: p?.threshold,
            });
            ws.send(JSON.stringify(this.makeEnvelope('notes.results', { results, mode, projectId: p?.projectId ?? this.currentProjectId, clientSeq: p?.clientSeq })));
          } else if (mode === 'hybrid') {
            const results = await notes.hybridSearch(p?.query ?? '', {
              limit,
              threshold: p?.threshold,
            });
            ws.send(JSON.stringify(this.makeEnvelope('notes.results', { results, mode, projectId: p?.projectId ?? this.currentProjectId, clientSeq: p?.clientSeq })));
          } else {
            const results = notes.searchNotes(p?.query ?? '', { limit });
            ws.send(JSON.stringify(this.makeEnvelope('notes.results', { results, projectId: p?.projectId ?? this.currentProjectId, clientSeq: p?.clientSeq })));
          }
        };
        void runSearch().catch((e) => this.sendError(ws, 3000, 'Search failed', false));
        return;
      }
    } else if (msg.type === 'notes.upsert') {
      if (this.notesManager) {
        const p = msg.payload as any;
        const notes = this.notesForProject(p?.projectId);
        const result = notes.upsertNote({
          id: p?.id,
          projectId: p?.projectId,
          title: p?.title ?? '',
          body: p?.body ?? p?.content ?? '',
          tags: p?.tags,
          source: p?.source,
          validUntil: p?.validUntil ?? null,
        });
        ws.send(JSON.stringify(this.makeEnvelope('notes.upserted', result)));
        return;
      }
    } else if (msg.type === 'notes.supersede') {
      if (this.notesManager) {
        const p = msg.payload as any;
        const notes = this.notesForProject(p?.projectId);
        const result = notes.supersedeNote(p?.oldId ?? p?.originalId, {
          title: p?.title,
          body: p?.body ?? p?.content,
          tags: p?.tags,
        });
        ws.send(JSON.stringify(this.makeEnvelope('notes.superseded', { ...result, originalId: p?.oldId ?? p?.originalId })));
        return;
      }
    } else if (msg.type === 'notes.delete') {
      if (this.notesManager) {
        const p = msg.payload as any;
        const notes = this.notesForProject(p?.projectId);
        const deleted = typeof p?.id === 'string' ? notes.deleteNote(p.id) : false;
        ws.send(JSON.stringify(this.makeEnvelope('notes.deleted', { id: p?.id, deleted, projectId: p?.projectId ?? this.currentProjectId })));
        return;
      }
    } else if (msg.type === 'usage.filters') {
      ws.send(JSON.stringify(this.makeEnvelope('usage.filters', this.usageManager?.filterOptions() ?? {})));
      return;
    } else if (msg.type === 'usage.query') {
      if (this.usageManager) {
        const p = msg.payload as any;
        // Backward compat: if payload has `days`, use v1 summary
        if (typeof p?.days === 'number') {
          const summary = this.usageManager.getSummary({ days: p.days });
          const budgetStatus = this.usageManager.getBudgetStatus();
          ws.send(JSON.stringify(this.makeEnvelope('usage.summary', { summary, budgetStatus })));
        } else {
          // v2 API with range, groupBy, filter
          const summaryV2 = this.usageManager.getSummaryV2({
            range: p?.range,
            groupBy: p?.groupBy,
            filter: p?.filter,
          });
          ws.send(JSON.stringify(this.makeEnvelope('usage.summary', { summary: summaryV2, queryId: p?.queryId })));
        }
        return;
      }
    } else if (msg.type === 'usage.events') {
      if (this.usageManager) {
        const p = msg.payload as any;
        const result = this.usageManager.queryEvents({
          filter: p?.filter,
          range: p?.range,
          cursor: p?.cursor,
          limit: p?.limit,
        });
        ws.send(JSON.stringify(this.makeEnvelope('usage.events', result)));
        return;
      }
    } else if (msg.type === 'usage.turn') {
      if (this.usageManager) {
        const p = msg.payload as any;
        const turnId = typeof p?.turnId === 'string' ? p.turnId : '';
        if (turnId) {
          const result = this.usageManager.queryTurn(turnId);
          const first = result.rows[0];
          const goal = first?.project_id === this.currentProjectId ? this.projectDb?.query<{goal: string}>(
            "SELECT substr(content, 1, 200) AS goal FROM messages WHERE id = ? AND session_id = ? AND role = 'user'", turnId, first.session_id,
          )[0]?.goal : undefined;
          ws.send(JSON.stringify(this.makeEnvelope('usage.turn', { ...result, turnId, goal, queryId: p?.queryId })));
        }
        return;
      }
    } else if (msg.type === 'usage.turns') {
      if (this.usageManager) {
        const p = msg.payload as any;
        try {
          const result = this.usageManager.queryTurns({
            filter: p?.filter,
            range: p?.range,
            cursor: p?.cursor,
            limit: p?.limit,
          });
          ws.send(JSON.stringify(this.makeEnvelope('usage.turns', { ...result, rows: result.rows.map(row => ({ ...row,
            goal: p?.filter?.projectId === this.currentProjectId ? this.projectDb?.query<{goal: string}>(
              "SELECT substr(content, 1, 200) AS goal FROM messages WHERE id = ? AND session_id = ? AND role = 'user'", row.turnId, row.sessionId,
            )[0]?.goal : undefined,
          })), queryId: p?.queryId })));
        } catch (error: any) {
          ws.send(JSON.stringify(this.makeEnvelope('usage.turns', { queryId: p?.queryId, error: String(error?.code ?? error?.message ?? 'USAGE_TURNS_FAILED'), rows: [], nextCursor: null })));
        }
        return;
      }
    } else if (msg.type === 'budgets.list') {
      if (this.usageManager) {
        const p = msg.payload as any;
        try {
          const rows = this.usageManager.listBudgets(
            p?.scope === 'agent' || p?.scope === 'project' ? p.scope : undefined,
            p?.scopeId !== undefined ? String(p.scopeId) : undefined,
          );
          ws.send(JSON.stringify(this.makeEnvelope('budgets.list', { rows })));
        } catch (error: any) {
          ws.send(JSON.stringify(this.makeEnvelope('budgets.list', { rows: [], error: String(error?.code ?? error?.message ?? 'BUDGETS_FAILED') })));
        }
        return;
      }
    } else if (msg.type === 'budgets.set') {
      if (this.usageManager) {
        const p = msg.payload as any;
        if (!p || (p?.scope !== 'agent' && p?.scope !== 'project')) {
          ws.send(JSON.stringify(this.makeEnvelope('budgets.set', { ok: false, reason: 'BUDGET_SCOPE_INVALID' })));
          return;
        }
        try {
          const result = this.usageManager.setBudget({
            scope: p.scope,
            scopeId: String(p.scopeId ?? ''),
            kind: String(p.kind ?? ''),
            limit: p.limit === undefined || p.limit === null ? null : Number(p.limit),
          });
          ws.send(JSON.stringify(this.makeEnvelope('budgets.set', { ok: true, requestId: (msg as any)?.requestId ?? null, ...result })));
        } catch (error: any) {
          ws.send(JSON.stringify(this.makeEnvelope('budgets.set', { ok: false, reason: String(error?.code ?? error?.message ?? 'BUDGET_SET_FAILED') })));
        }
        return;
      }
      ws.send(JSON.stringify(this.makeEnvelope('budgets.set', { ok: false, reason: 'USAGE_MANAGER_UNAVAILABLE' })));
    } else if (msg.type === 'health.query') {
      if (this.healthManager) {
        ws.send(JSON.stringify(this.makeEnvelope('health.status', this.healthManager.status())));
        return;
      }
    } else if (msg.type === 'skills.list') {
      if (this.skillManager) {
        // R6: a skill an agent made names its maker.
        const skills = this.skillManager.listSkillCatalog().map((k) => this.withMaker(k));
        ws.send(JSON.stringify(this.makeEnvelope('skills.list', { skills })));
        return;
      }
    } else if (msg.type === 'skills.import') {
      if (this.skillManager) {
        const p = msg.payload as any;
        const r = this.skillManager.importSkill({ name: p?.name, description: p?.description, source: p?.source, sourceRef: p?.sourceRef, content: p?.content, testInput: p?.testInput });
        ws.send(JSON.stringify(this.makeEnvelope('skills.imported', { skillId: r.skillId, version: r.version, enabled: r.enabled })));
        return;
      }
    } else if (msg.type === 'skills.attach') {
      if (this.skillManager) {
        const p = msg.payload as any;
        this.skillManager.attachSkill(p?.agentId, p?.skillId);
        ws.send(JSON.stringify(this.makeEnvelope('skills.attached', { ok: true })));
        return;
      }
    } else if (msg.type === 'skills.detach') {
      if (this.skillManager) {
        const p = msg.payload as any;
        this.skillManager.detachSkill(p?.agentId, p?.skillId);
        ws.send(JSON.stringify(this.makeEnvelope('skills.detached', { ok: true })));
        return;
      }
    } else if (msg.type === 'skills.get') {
      if (this.skillManager) {
        const p = msg.payload as any;
        const detail = this.skillManager.getSkill(p?.skillId, p?.version !== undefined ? { version: p.version } : undefined);
        // versions/agentIds are additive for Settings › Skill detail.
        const versions = detail ? this.skillManager.listVersions(detail.id) : [];
        const agentIds = detail ? this.skillManager.listSkillAgentIds(detail.id) : [];
        ws.send(JSON.stringify(this.makeEnvelope('skills.detail', { skill: detail ? this.withMaker(detail) : detail, versions, agentIds })));
        return;
      }
    } else if (msg.type === 'skills.resolve') {
      if (this.skillsInstaller) {
        const p = msg.payload as { url?: string; content?: string } | undefined;
        try {
          const resolved = await this.skillsInstaller.resolve({ url: p?.url, content: p?.content });
          const installedNames = new Set(this.skillManager?.listSkills().map((s) => s.name) ?? []);
          const payload: SkillsResolvedPayload = {
            source: resolved.source,
            ref: resolved.ref,
            sha: resolved.sha,
            items: resolved.items.map((i) => ({ ...i, installed: i.name !== '' && installedNames.has(i.name) })),
          };
          ws.send(JSON.stringify(this.makeEnvelope('skills.resolved', payload)));
        } catch (e) {
          const code = e instanceof Error ? e.message : String(e);
          ws.send(JSON.stringify(this.makeEnvelope('skills.resolved', { source: 'github', ref: '', items: [], error: code } as SkillsResolvedPayload)));
        }
        return;
      }
      ws.send(JSON.stringify(this.makeEnvelope('skills.resolved', { source: 'github', ref: '', items: [], error: 'SKILL_RESOLVER_UNAVAILABLE' } as SkillsResolvedPayload)));
      return;
    } else if (msg.type === 'skills.install') {
      if (this.skillsInstaller) {
        const p = msg.payload as any;
        try {
          const installed = this.skillsInstaller.installFromDescriptor({
            source: p?.source,
            ref: p?.ref,
            sha: p?.sha,
            names: Array.isArray(p?.names) ? p.names : [],
            agentIds: Array.isArray(p?.agentIds) ? p.agentIds : [],
          });
          const payload: SkillsInstalledPayload = { ok: true, installed };
          ws.send(JSON.stringify(this.makeEnvelope('skills.installed', payload)));
        } catch (e) {
          const code = e instanceof Error ? e.message : String(e);
          ws.send(JSON.stringify(this.makeEnvelope('skills.installed', { ok: false, error: code } as SkillsInstalledPayload)));
        }
        return;
      }
      ws.send(JSON.stringify(this.makeEnvelope('skills.installed', { ok: false, error: 'SKILL_INSTALLER_UNAVAILABLE' } as SkillsInstalledPayload)));
      return;
    } else if (msg.type === 'skills.setEnabled') {
      if (this.skillsInstaller) {
        const p = msg.payload as any;
        try {
          this.skillsInstaller.setEnabled(p?.skillId, p?.enabled === true);
          ws.send(JSON.stringify(this.makeEnvelope('skills.enabled_changed', { skillId: p?.skillId, ok: true })));
        } catch (e) {
          ws.send(JSON.stringify(this.makeEnvelope('skills.enabled_changed', { skillId: p?.skillId, ok: false, error: e instanceof Error ? e.message : String(e) })));
        }
        return;
      }
    } else if (msg.type === 'skills.checkUpdate') {
      if (this.skillsInstaller) {
        const p = msg.payload as any;
        try {
          const r = await this.skillsInstaller.checkUpdate(p?.skillId);
          const payload: SkillsUpdateCheckPayload = { skillId: p?.skillId, ok: true, ...r };
          ws.send(JSON.stringify(this.makeEnvelope('skills.update_check', payload)));
        } catch (e) {
          const payload: SkillsUpdateCheckPayload = { skillId: p?.skillId, ok: false, error: e instanceof Error ? e.message : String(e) };
          ws.send(JSON.stringify(this.makeEnvelope('skills.update_check', payload)));
        }
        return;
      }
    } else if (msg.type === 'skills.delete') {
      if (this.skillsInstaller) {
        const p = msg.payload as any;
        try {
          this.skillsInstaller.deleteSkill(p?.skillId);
          ws.send(JSON.stringify(this.makeEnvelope('skills.deleted', { skillId: p?.skillId, ok: true })));
        } catch (e) {
          ws.send(JSON.stringify(this.makeEnvelope('skills.deleted', { skillId: p?.skillId, ok: false, error: e instanceof Error ? e.message : String(e) })));
        }
        return;
      }
    } else if (msg.type === 'mcp.test') {
      if (this.mcpManager) {
        const p = msg.payload as { url?: string; transport?: 'auto' | 'streamable_http' | 'sse'; token?: string; timeoutMs?: number } | undefined;
        const r = await this.mcpManager.testServer(
          { url: p?.url, transport: p?.transport, token: p?.token, timeoutMs: p?.timeoutMs },
        );
        // Never echo token material back (G8a.5).
        const payload: McpTestResultPayload = { ok: r.ok, transport: r.transport, tools: r.tools?.map((t) => ({ name: t.name, description: t.description, risk: t.risk })), error: r.error };
        ws.send(JSON.stringify(this.makeEnvelope('mcp.test_result', payload)));
        return;
      }
    } else if (msg.type === 'mcp.probe') {
      // Settings › MCP: check a saved server with its stored token (never echoed).
      if (this.mcpManager) {
        const p = msg.payload as { serverId?: string } | undefined;
        const serverId = typeof p?.serverId === 'string' ? p.serverId : '';
        const r = serverId ? await this.mcpManager.probeServer(serverId) : { ok: false, error: 'INVALID_INPUT' };
        const payload: McpProbeResultPayload = { serverId, ok: r.ok, transport: r.transport, tools: r.tools?.map((t) => ({ name: t.name, description: t.description, risk: t.risk })), error: r.error };
        ws.send(JSON.stringify(this.makeEnvelope('mcp.probe_result', payload)));
        return;
      }
    } else if (msg.type === 'mcp.attach') {
      if (this.mcpManager) {
        const p = msg.payload as { agentId?: string; serverId?: string; tools?: string[]; toolIds?: string[] } | undefined;
        if (typeof p?.agentId === 'string' && typeof p?.serverId === 'string') {
          // `toolIds` is accepted as an alias when `tools` is absent (Android sends both).
          this.mcpManager.attachServerForAgent(p.agentId, p.serverId, p.tools ?? p.toolIds);
          ws.send(JSON.stringify(this.makeEnvelope('mcp.attached', { ok: true, agentId: p.agentId, serverId: p.serverId })));
        } else {
          ws.send(JSON.stringify(this.makeEnvelope('mcp.attached', { ok: false, error: 'INVALID_INPUT' })));
        }
        return;
      }
    } else if (msg.type === 'mcp.detach') {
      if (this.mcpManager) {
        const p = msg.payload as { agentId?: string; serverId?: string } | undefined;
        if (typeof p?.agentId === 'string' && typeof p?.serverId === 'string') {
          this.mcpManager.detachServerForAgent(p.agentId, p.serverId);
          ws.send(JSON.stringify(this.makeEnvelope('mcp.detached', { ok: true, agentId: p.agentId, serverId: p.serverId })));
        } else {
          ws.send(JSON.stringify(this.makeEnvelope('mcp.detached', { ok: false, error: 'INVALID_INPUT' })));
        }
        return;
      }
    } else if (msg.type === 'mcp.listForAgent') {
      if (this.mcpManager) {
        const p = msg.payload as { agentId?: string } | undefined;
        if (typeof p?.agentId === 'string') {
          const servers = this.mcpManager.listAgentMcp(p.agentId);
          ws.send(JSON.stringify(this.makeEnvelope('mcp.listForAgent_result', { agentId: p.agentId, servers })));
        } else {
          ws.send(JSON.stringify(this.makeEnvelope('mcp.listForAgent_result', { agentId: p?.agentId, servers: [], error: 'INVALID_INPUT' })));
        }
        return;
      }
    } else if (msg.type === 'agents.list') {
      const rows = this.globalDb
        ?.query<{
          id: string;
          name: string;
          description: string;
          instructions: string;
          config_json: string;
          approval_mode: string;
          enabled: number;
          created_at: number;
          updated_at: number;
        }>('SELECT id, name, description, instructions, config_json, approval_mode, enabled, created_at, updated_at FROM agents ORDER BY name') ?? [];
      ws.send(
        JSON.stringify(
          this.makeEnvelope('agents.list', {
            agents: rows.map((r) => ({
              id: r.id,
              name: r.name,
              description: r.description,
              instructions: r.instructions,
              configJson: r.config_json,
              approvalMode: r.approval_mode,
              enabled: r.enabled === 1,
              createdAt: r.created_at,
              updatedAt: r.updated_at,
            })),
          }),
        ),
      );
      return;
    } else if (msg.type === 'agents.get') {
      const p = msg.payload as any;
      const rows = this.globalDb
        ?.query<{
          id: string;
          name: string;
          description: string;
          instructions: string;
          config_json: string;
          approval_mode: string;
          enabled: number;
          created_at: number;
          updated_at: number;
        }>('SELECT id, name, description, instructions, config_json, approval_mode, enabled, created_at, updated_at FROM agents WHERE id = ?', p?.agentId) ?? [];
      ws.send(
        JSON.stringify(
          this.makeEnvelope('agents.detail', {
            agent: rows.length > 0
              ? {
                  id: rows[0].id,
                  name: rows[0].name,
                  description: rows[0].description,
                  instructions: rows[0].instructions,
                  configJson: rows[0].config_json,
                  approvalMode: rows[0].approval_mode,
                  enabled: rows[0].enabled === 1,
                  createdAt: rows[0].created_at,
                  updatedAt: rows[0].updated_at,
                }
              : null,
          }),
        ),
      );
      return;
    } else if (msg.type === 'agents.update') {
      const p = msg.payload as any;
      if (!p?.agentId) {
        ws.send(JSON.stringify(this.makeEnvelope('agents.updated', { ok: false, reason: 'agentId is required' })));
        return;
      }
      const sets: string[] = [];
      const params: any[] = [];
      if (typeof p.name === 'string') { sets.push('name = ?'); params.push(p.name); }
      if (typeof p.instructions === 'string') { sets.push('instructions = ?'); params.push(p.instructions); }
      if (typeof p.description === 'string') {
        if (p.description.length > 300) {
          ws.send(JSON.stringify(this.makeEnvelope('agents.updated', { ok: false, reason: 'DESCRIPTION_TOO_LONG' })));
          return;
        }
        sets.push('description = ?'); params.push(p.description.trim());
      }
      if (!this.globalDb?.query<{ id: string }>('SELECT id FROM agents WHERE id = ?', p.agentId)[0]) {
        ws.send(JSON.stringify(this.makeEnvelope('agents.updated', { ok: false, reason: 'AGENT_NOT_FOUND' })));
        return;
      }
      if (typeof p.configJson === 'string') {
        try {
          const config: unknown = JSON.parse(p.configJson);
          if (typeof config !== 'object' || config === null || Array.isArray(config)) throw new Error();
          if ('modelGroup' in config) {
            const group = canonicalModelGroup(config.modelGroup);
            if (!group) throw new Error();
            config.modelGroup = group;
          }
          // B7 §3.8: optional pinned provider model beside the group.
          if ('model' in config) (config as Record<string, unknown>).model = validateAgentModel(config.model);
          if ('model' in p) (config as Record<string, unknown>).model = validateAgentModel(p.model);
          sets.push('config_json = ?'); params.push(JSON.stringify(config));
        } catch {
          ws.send(JSON.stringify(this.makeEnvelope('agents.updated', { ok: false, reason: 'INVALID_AGENT_CONFIG' })));
          return;
        }
      }
      if (typeof p.configJson !== 'string' && 'model' in p) {
        // Top-level `model` alone: merge into the stored config, preserving unrelated fields.
        try {
          const stored = this.globalDb.query<{ config_json: string }>('SELECT config_json FROM agents WHERE id = ?', p.agentId)[0]?.config_json;
          let config: Record<string, unknown> = {};
          try {
            const parsed: unknown = JSON.parse(stored || '{}');
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) config = parsed as Record<string, unknown>;
          } catch { /* malformed legacy config_json is replaced by a valid object */ }
          config.model = validateAgentModel(p.model);
          sets.push('config_json = ?'); params.push(JSON.stringify(config));
        } catch {
          ws.send(JSON.stringify(this.makeEnvelope('agents.updated', { ok: false, reason: 'INVALID_AGENT_CONFIG' })));
          return;
        }
      }
      if (typeof p.approvalMode === 'string') {
        if (!['ask_first', 'accept_edits', 'plan_only'].includes(p.approvalMode)) {
          ws.send(JSON.stringify(this.makeEnvelope('agents.updated', { ok: false, reason: 'INVALID_APPROVAL_MODE' })));
          return;
        }
        sets.push('approval_mode = ?'); params.push(p.approvalMode);
      }
      if (typeof p.enabled === 'boolean') { sets.push('enabled = ?'); params.push(p.enabled ? 1 : 0); }
      if (sets.length > 0) {
        sets.push('updated_at = ?');
        params.push(Date.now());
        params.push(p.agentId);
        this.globalDb.run(`UPDATE agents SET ${sets.join(', ')} WHERE id = ?`, ...params);
      }
      ws.send(JSON.stringify(this.makeEnvelope('agents.updated', { ok: true })));
      return;
    } else if (msg.type === 'agents.create') {
      if (!this.globalDb) {
        ws.send(JSON.stringify(this.makeEnvelope('agents.created', { ok: false, requestId: msg.id, reason: 'PROJECT_NOT_FOUND' })));
        return;
      }
      const result = createAgent(this.globalDb, this.currentProjectId, (msg.payload ?? {}) as AgentsCreatePayload);
      if (!result.ok) {
        ws.send(JSON.stringify(this.makeEnvelope('agents.created', { ok: false, requestId: msg.id, reason: result.reason })));
        return;
      }
      logEvent({ level: 'info', msg: 'agents.created', agentId: result.agent.id });
      // Broadcast so every client (chat inbox, agent settings) refreshes its list.
      this.broadcastFrame('agents.created', { ok: true, requestId: msg.id, agent: result.agent });
      return;
    } else if (msg.type === 'agents.delete') {
      const agentId = (msg.payload as { agentId?: unknown } | undefined)?.agentId;
      if (!this.globalDb) {
        ws.send(JSON.stringify(this.makeEnvelope('agents.deleted', { ok: false, requestId: msg.id, reason: 'AGENT_NOT_FOUND' })));
        return;
      }
      const projectDbs: Db[] = this.projectDb ? [this.projectDb] : [];
      if (this.projectManager) {
        for (const project of this.projectManager.listProjects()) projectDbs.push(this.projectManager.openProjectDb(project.id));
      }
      const id = typeof agentId === 'string' ? agentId : '';
      // Stop the agent's in-flight turns before their sessions disappear.
      if (id && this.globalDb.query<{ id: string }>('SELECT id FROM agents WHERE id = ?', id)[0]) {
        this.turns.cancelAgent(id);
      }
      const result = deleteAgent(this.globalDb, id, projectDbs);
      if (!result.ok) {
        ws.send(JSON.stringify(this.makeEnvelope('agents.deleted', {
          ok: false, requestId: msg.id, ...(id ? { agentId: id } : {}), reason: result.reason,
        })));
        return;
      }
      logEvent({ level: 'info', msg: 'agents.deleted', agentId: id, deletedSessions: result.deletedSessions });
      this.broadcastFrame('agents.deleted', { ok: true, requestId: msg.id, agentId: id, deletedSessions: result.deletedSessions });
      this.broadcastScheduleSync();
      return;
    } else if (msg.type === 'chat.cancel') {
      // Abort the in-flight turn for a session; same semantics as disconnect.
      const p = (msg.payload ?? {}) as { agentId?: unknown; sessionId?: unknown };
      const matches = typeof p.sessionId === 'string'
        && this.turns.cancel(p.sessionId, typeof p.agentId === 'string' ? p.agentId : undefined);
      ws.send(JSON.stringify(this.makeEnvelope('chat.cancelled', {
        sessionId: typeof p.sessionId === 'string' ? p.sessionId : undefined,
        ok: matches,
        ...(matches ? {} : { reason: 'NO_ACTIVE_TURN' }),
      })));
      return;
    } else if (msg.type === 'models.list') {
      // B7 §3.8: provider model catalog for the per-agent model picker.
      const p = (msg.payload ?? {}) as { provider?: unknown };
      const filter = typeof p.provider === 'string' && p.provider ? p.provider : undefined;
      const providers = await this.modelCatalog.list((provider) => {
        try {
          return this.mcpManager?.getSecret(`${provider}_api_key`) ?? resolveApiKey(provider, this.globalDb);
        } catch {
          return undefined;
        }
      }, filter);
      ws.send(JSON.stringify(this.makeEnvelope('models.list', { providers })));
      return;
    } else if (msg.type === 'skills.listForAgent') {
      const p = msg.payload as any;
      if (this.skillManager && p?.agentId) {
        const skills = this.skillManager.listAgentSkills(p.agentId);
        ws.send(JSON.stringify(this.makeEnvelope('skills.listForAgent', { agentId: p.agentId, skills })));
        return;
      }
    } else if (msg.type === 'mcp.list') {
      if (this.mcpManager) {
        const p = msg.payload as any;
        const servers = this.mcpManager.listServers(p?.enabledOnly ? { enabledOnly: true } : undefined);
        ws.send(JSON.stringify(this.makeEnvelope('mcp.servers', { servers })));
        return;
      }
    } else if (msg.type === 'mcp.upsert') {
      if (this.mcpManager) {
        const p = msg.payload as any;
        const invalid = validateServerConfig({ name: p?.name, kind: p?.kind, transport: p?.transport, url: p?.url, auth: p?.auth });
        if (invalid) {
          ws.send(JSON.stringify(this.makeEnvelope('mcp.server_upserted', { ok: false, error: invalid })));
          return;
        }
        const r = this.mcpManager.upsertServer({
          id: p?.id,
          name: p?.name,
          kind: p?.kind ?? 'remote',
          transport: p?.transport,
          url: p?.url,
          command: p?.command,
          args: p?.args,
          envJson: p?.envJson,
          enabled: p?.enabled,
          auth: p?.auth,
          allowedTools: p?.allowedTools,
        });
        ws.send(JSON.stringify(this.makeEnvelope('mcp.server_upserted', { ok: true, serverId: r.serverId, kind: r.kind, transport: r.transport })));
        return;
      }
    } else if (msg.type === 'mcp.token') {
      // Store/rotate a server auth token. The value is write-only: it is
      // encrypted at rest and never returned over the bridge (G8a.5).
      if (this.mcpManager) {
        const p = msg.payload as { serverId?: string; token?: string } | undefined;
        if (typeof p?.serverId === 'string' && typeof p?.token === 'string' && p.token.length > 0) {
          this.mcpManager.setServerToken(p.serverId, p.token);
          ws.send(JSON.stringify(this.makeEnvelope('mcp.token_set', { ok: true, serverId: p.serverId, hasToken: true })));
        } else {
          ws.send(JSON.stringify(this.makeEnvelope('mcp.token_set', { ok: false, error: 'INVALID_INPUT' })));
        }
        return;
      }
    } else if (msg.type === 'mcp.delete') {
      if (this.mcpManager) {
        const p = msg.payload as any;
        this.mcpManager.deleteServer(p?.serverId);
        ws.send(JSON.stringify(this.makeEnvelope('mcp.deleted', { ok: true })));
        return;
      }
    } else if (msg.type === 'mcp.call_tool') {
      if (this.healthManager?.isPaused()) {
        ws.send(JSON.stringify(this.makeEnvelope('mcp.tool_result', {
          serverId: (msg.payload as any)?.serverId,
          tool: (msg.payload as any)?.tool,
          ok: false,
          error: 'EXECUTION_PAUSED',
        })));
        return;
      }
      if (!this.toolGateway) {
        // AGENTS.md: fail closed. Direct execution without a ToolGateway bypasses
        // tool enablement, cost limits, and approval gating.
        ws.send(JSON.stringify(this.makeEnvelope('mcp.tool_result', {
          serverId: (msg.payload as any)?.serverId,
          tool: (msg.payload as any)?.tool,
          ok: false,
          error: 'TOOL_GATEWAY_UNAVAILABLE',
        })));
        return;
      }
      // Converged onto ToolGateway: registration-authoritative classification,
      // cost/cap enforcement, and immutable audit rows. Direct system call
      // (actor 'system') carries no approvalId, so side-effecting tools are
      // rejected closed unless pre-authorized.
      const p = msg.payload as any;
      const result = await this.toolGateway.callTool(undefined, p?.serverId, p?.tool, p?.args ?? {}, {
        costUsd: p?.costUsd,
        purpose: p?.purpose,
      });
      ws.send(JSON.stringify(this.makeEnvelope('mcp.tool_result', { serverId: p?.serverId, tool: p?.tool, ...result })));
      return;
    } else if (msg.type === 'tool_search') {
      if (this.toolGateway) {
        const p = msg.payload as any;
        const result = await this.toolGateway.searchTools(p?.agentId, p?.query);
        ws.send(JSON.stringify(this.makeEnvelope('tool.results', { agentId: p?.agentId, ...result })));
        return;
      }
    } else if (msg.type === 'tool_call') {
      if (this.healthManager?.isPaused()) {
        ws.send(JSON.stringify(this.makeEnvelope('tool.result', {
          serverId: (msg.payload as any)?.serverId,
          tool: (msg.payload as any)?.tool,
          ok: false,
          error: 'EXECUTION_PAUSED',
        })));
        return;
      }
      if (this.toolGateway) {
        const p = msg.payload as any;
        const result = await this.toolGateway.callTool(p?.agentId, p?.serverId, p?.tool, p?.args ?? {}, {
          costUsd: p?.costUsd,
          purpose: p?.purpose,
          approvalId: p?.approvalId,
        });
        ws.send(JSON.stringify(this.makeEnvelope('tool.result', { ...result })));
        return;
      }
    } else if (msg.type === 'secrets.set') {
      const owned = this.frameExtensions.map(ext => ext.setSecret?.((msg.payload as any)?.name, (msg.payload as any)?.value) ?? null).find(r => r !== null);
      if (owned) {
        ws.send(JSON.stringify(this.makeEnvelope('secrets.set', { ok: owned.ok, name: (msg.payload as any)?.name, ...(owned.error ? { error: owned.error } : {}) })));
        return;
      }
      if (this.mcpManager) {
        const p = msg.payload as any;
        this.mcpManager.setSecret(p?.name, p?.value);
        if (typeof p?.name === 'string' && p.name.endsWith('_api_key')) {
          this.router?.resetProviderHealth(p.name.slice(0, -'_api_key'.length));
        }
        ws.send(JSON.stringify(this.makeEnvelope('secrets.set', { ok: true, name: p?.name })));
        return;
      }
    } else if (msg.type === 'keys.status') {
      const names: Record<string, string> = {
        gemini: 'gemini_api_key',
        groq: 'groq_api_key',
        openrouter: 'openrouter_api_key',
        nvidia: 'nvidia_api_key',
        opencode: 'opencode_api_key',
        kilo: 'kilo_api_key',
      };
      // Migration status reveals names only; old provider ciphertext is never loaded.
      const legacyNames = new Set((this.globalDb?.query<{ name: string }>(
        `SELECT name FROM secrets WHERE name IN (${Object.values(names).map(() => '?').join(',')})`,
        ...Object.values(names),
      ) ?? []).map(row => row.name));
      const providers = Object.entries(names).map(([provider, name]) => {
        let configured = this.mcpManager ? this.mcpManager.hasSecret(name) : false;
        if (!configured) { try { configured = Boolean(resolveApiKey(provider, this.globalDb)); } catch { /* not configured */ } }
        return {
          provider,
          configured,
          needsMigration: !configured && legacyNames.has(name),
          model: null,
          defaultModel: resolveModelGroup('@fast').candidates.find(candidate => candidate.provider === provider)?.model ?? null,
        };
      });
      ws.send(JSON.stringify(this.makeEnvelope('keys.status', { providers })));
      return;
    } else if (msg.type === 'keys.test') {
      const KEY_TEST_TIMEOUT_MS = 25_000;
      const p = msg.payload as any;
      const provider: string = typeof p?.provider === 'string' ? p.provider : '';
      // Credentials are validated against the app's catalog, never caller model IDs.
      const model = resolveModelGroup('@fast').candidates.find(candidate => candidate.provider === provider)?.model;
      let apiKey: string | undefined = typeof p?.apiKey === 'string' && p.apiKey.trim().length > 0 ? p.apiKey.trim() : undefined;
      try {
        if (!model) throw new Error(`Unsupported provider: ${provider || '(none)'}`);
        if (typeof p?.model === 'string' && p.model.trim()) throw new Error('MODEL_CATALOG_MANAGED');
        if (p?.save === true && !apiKey) throw new Error('API key is required');
        if (!apiKey) apiKey = resolveApiKey(provider, this.globalDb);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), KEY_TEST_TIMEOUT_MS);
        try {
          const stream = streamChatCompletions(
            provider,
            model,
            [{ role: 'user', content: 'ping' }],
            apiKey,
            { maxTokens: 256, signal: controller.signal },
          );
          // A rejected key fails with an HTTP error before any event. A reply the provider
          // finished counts as a working key even without visible text: thinking models
          // (Gemini flash) can spend the whole small budget on hidden reasoning and stop with
          // finish_reason "length". A bare [DONE] with no choice at all is not a reply.
          let accepted = false;
          for await (const event of stream) {
            if ((event.type === 'text' && event.delta.trim()) || (event.type === 'complete' && !!event.finishReason)) { accepted = true; break; }
          }
          if (!accepted) throw new Error('Provider returned no content');
        } finally {
          clearTimeout(timer);
          controller.abort();
        }
        if (p?.save === true) {
          if (!this.mcpManager || !apiKey) throw new Error('Credential storage unavailable');
          this.mcpManager.setSecret(`${provider}_api_key`, apiKey);
          this.router?.resetProviderHealth(provider);
        }
        ws.send(JSON.stringify(this.makeEnvelope('keys.tested', { provider, ok: true, saved: p?.save === true })));

      } catch (e: any) {
        const message = e instanceof ProviderKeyMissingError
          ? 'No API key configured'
          : keyTestFailureMessage(e, KEY_TEST_TIMEOUT_MS);
        ws.send(JSON.stringify(this.makeEnvelope('keys.tested', { provider, ok: false, error: message })));
      }
      return;
    } else if (msg.type === 'config.get') {
      if (this.configManager) {
        const p = msg.payload as any;
        let value = this.configManager.getConfig(p?.key);
        if (p?.key === MODEL_GROUPS_CONFIG_KEY) {
          const config = value ? validateModelGroupsConfig(JSON.parse(value)) : defaultModelGroupsConfig();
          value = JSON.stringify(config);
          ws.send(JSON.stringify(this.makeEnvelope('config.value', { key: p.key, value, revision: this.configManager.getRevision(p.key), catalog: modelGroupsCatalog(config) })));
        } else {
          ws.send(JSON.stringify(this.makeEnvelope('config.value', { key: p?.key, value })));
        }
        return;
      }
    } else if (msg.type === 'config.set') {
      if (this.configManager) {
        const p = msg.payload as any;
        try {
          const revision = this.configManager.setConfig(p?.key, p?.value_json, p?.changed_by ?? 'cli', p?.expectedRevision);
          ws.send(JSON.stringify(this.makeEnvelope('config.set', { key: p?.key, ok: true, revision })));
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Configuration update failed';
          ws.send(JSON.stringify(this.makeEnvelope('config.set', { key: p?.key, ok: false,
            error: { code: message.split(':')[0], message }, currentRevision: this.configManager.getRevision(p?.key) })));
        }
        return;
      }
    } else if (msg.type === 'config.history') {
      if (this.configManager) {
        const p = msg.payload as any;
        const history = this.configManager.getHistory(p?.entity_type, p?.entity_id);
        ws.send(JSON.stringify(this.makeEnvelope('config.history', { entity_type: p?.entity_type, entity_id: p?.entity_id, history })));
        return;
      }
    } else if (msg.type === 'config.rollback') {
      if (this.configManager) {
        const p = msg.payload as any;
        const restored = this.configManager.rollbackConfig(p?.entity_type, p?.entity_id, p?.revision, p?.changed_by ?? 'cli');
        ws.send(JSON.stringify(this.makeEnvelope('config.rolled_back', { entity_type: p?.entity_type, entity_id: p?.entity_id, revision: restored.revision, snapshot_json: restored.snapshot_json })));
        return;
      }
    } else if (msg.type === 'tools.settings.list') {
      if (this.toolSettingsManager) {
        const settings = this.toolSettingsManager.listSettings();
        ws.send(JSON.stringify(this.makeEnvelope('tools.settings.list', { tools: settings })));
        return;
      }
    } else if (msg.type === 'tools.settings.update') {
      if (this.toolSettingsManager) {
        const p = msg.payload as any;
        const toolId = typeof p?.toolId === 'string' ? p.toolId : '';
        const patch = p?.patch ?? {};
        const expectedRevision = typeof p?.expectedRevision === 'number' ? p.expectedRevision : 0;
        try {
          const updated = this.toolSettingsManager.updateSetting(toolId, patch, expectedRevision);
          ws.send(JSON.stringify(this.makeEnvelope('tools.settings.updated', { ok: true, tool: updated })));
        } catch (e: any) {
          ws.send(JSON.stringify(this.makeEnvelope('tools.settings.updated', { ok: false, error: e?.message ?? String(e) })));
        }
        return;
      }
    } else if (msg.type === 'projects.list') {
      const rows = this.projectManager
        ? this.projectManager.listProjects()
        : [];
      ws.send(
        JSON.stringify(
          this.makeEnvelope('projects.list', {
            projects: rows.map((r) => ({
              id: r.id,
              name: r.name,
              type: r.type,
              workspaceDir: r.workspaceDir,
              createdAt: r.createdAt,
            })),
          }),
        ),
      );
      return;
    } else if (msg.type === 'projects.create') {
      if (!this.projectManager) {
        ws.send(JSON.stringify(this.makeEnvelope('projects.created', { ok: false, reason: 'PROJECT_MANAGER_NOT_CONFIGURED' })));
        return;
      }
      const p = msg.payload as { name?: string; type?: ProjectType; workspaceDir?: string; contextPath?: string; initialCommit?: boolean };
      if (!p?.name || typeof p.name !== 'string') {
        ws.send(JSON.stringify(this.makeEnvelope('projects.created', { ok: false, reason: 'name is required' })));
        return;
      }
      const type: ProjectType = p.type && ['git_repo', 'single_file', 'notes_only'].includes(p.type) ? p.type : 'git_repo';
      try {
        // git_repo projects get `git init` (via the git runner) right after creation.
        const project = await this.projectManager.createProjectWithRepository({ name: p.name, type, workspaceDir: p.workspaceDir, contextPath: p.contextPath, initialCommit: p.initialCommit === true });
        ws.send(
          JSON.stringify(
            this.makeEnvelope('projects.created', {
              ok: true,
              project: { id: project.id, name: project.name, type: project.type, workspaceDir: project.workspaceDir, createdAt: project.createdAt },
              ...(project.repoError ? { repoError: project.repoError } : {}),
            }),
          ),
        );
      } catch (e: any) {
        ws.send(JSON.stringify(this.makeEnvelope('projects.created', { ok: false, reason: e?.message ?? String(e) })));
      }
      return;
    } else if (msg.type === 'projects.files.put' || msg.type === 'projects.files.get' || msg.type === 'projects.files.list' || msg.type === 'projects.files.delete' || msg.type === 'projects.import.finish' || msg.type === 'projects.import.abort') {
      await this.handleProjectFiles(ws, msg.type, (msg.payload ?? {}) as Record<string, unknown>);
      return;
    } else if (msg.type === 'projects.switch') {
      if (!this.projectManager) {
        ws.send(JSON.stringify(this.makeEnvelope('projects.switched', { ok: false, reason: 'PROJECT_MANAGER_NOT_CONFIGURED' })));
        return;
      }
      const p = msg.payload as { projectId?: string };
      try {
        const { project, sessionId } = this.switchProject(p?.projectId ?? '');
        ws.send(
          JSON.stringify(
            this.makeEnvelope('projects.switched', {
              ok: true,
              project: { id: project.id, name: project.name, type: project.type, workspaceDir: project.workspaceDir, createdAt: project.createdAt },
              sessionId,
            }),
          ),
        );
        // Rehydrate the active session's history for the UI.
        const rows = this.projectDb
          ?.query<{ id: string; role: string; content: string; blocks_json: string; ts: number }>(
            'SELECT id, role, content, blocks_json, ts FROM messages WHERE session_id = ? ORDER BY seq',
            sessionId,
          ) ?? [];
        ws.send(
          JSON.stringify(
            this.makeEnvelope('chat.history', {
              sessionId,
              messages: rows.map((r) => ({ id: r.id, role: r.role, content: r.content, blocksJson: r.blocks_json, ts: r.ts })),
            }),
          ),
        );
      } catch (e: any) {
        ws.send(JSON.stringify(this.makeEnvelope('projects.switched', { ok: false, reason: e?.message ?? String(e) })));
      }
      return;
    return;
    } else if (msg.type === 'sessions.list') {
      if (!this.projectManager) {
        ws.send(JSON.stringify(this.makeEnvelope('sessions.listed', { ok: false, reason: 'PROJECT_MANAGER_NOT_CONFIGURED' })));
        return;
      }
      const p = msg.payload as { projectId?: string; agentId?: string; limit?: number; archived?: boolean };
      const projectId = p?.projectId ?? this.currentProjectId;
      if (!projectId) {
        ws.send(JSON.stringify(this.makeEnvelope('sessions.listed', { ok: false, reason: 'NO_ACTIVE_PROJECT' })));
        return;
      }
      // Listing another project's inbox must not change the active chat database.
      if (!this.projectManager.getProject(projectId)) {
        ws.send(JSON.stringify(this.makeEnvelope('sessions.listed', { ok: false, reason: 'PROJECT_NOT_FOUND' })));
        return;
      }
      const listDb = this.projectManager.openProjectDb(projectId);
      const limit = typeof p?.limit === 'number' && Number.isFinite(p.limit)
        ? Math.max(1, Math.min(Math.floor(p.limit), 100)) : 50;
      // `archived: true` lists only archived chats (the phone's "Show archived").
      let sql = `SELECT s.id, s.agent_id, s.title, s.started_at, s.archived_at,
        COALESCE((SELECT ts FROM messages WHERE session_id = s.id ORDER BY seq DESC LIMIT 1), s.last_message_at, 0) AS last_message_at,
        COALESCE((SELECT substr(content, 1, 4096) FROM messages WHERE session_id = s.id
          AND role IN ('user', 'assistant') AND trim(content) <> '' ORDER BY seq DESC LIMIT 1), '') AS last_message,
        (SELECT COUNT(*) FROM messages WHERE session_id = s.id AND role IN ('user', 'assistant')) AS message_count
        FROM sessions s WHERE s.project_id = ? AND s.archived_at IS ${p?.archived === true ? 'NOT NULL' : 'NULL'}`;
      // The preview is the latest conversational text; tool/system rows (e.g. a
      // cancelled tool result `{"error":"CANCELLED"}`) never become the inbox line.
      const params: (string | number)[] = [projectId];
      if (p?.agentId) {
        sql += ' AND s.agent_id = ?';
        params.push(p.agentId);
      }
      sql += ' ORDER BY last_message_at DESC, s.started_at DESC, s.id LIMIT ?';
      params.push(limit);
      const sessions = listDb.query<{
        id: string; agent_id: string; title: string | null; started_at: number; archived_at: number | null;
        last_message_at: number; last_message: string; message_count: number;
      }>(sql, ...params).map(({ last_message, message_count, archived_at, ...session }) => ({
        ...session,
        agentId: session.agent_id,
        startedAt: session.started_at,
        lastMessageAt: session.last_message_at,
        lastMessage: messagePreview(last_message),
        messageCount: Number(message_count) || 0,
        archivedAt: archived_at ?? null,
      }));
      ws.send(JSON.stringify(this.makeEnvelope('sessions.listed', { ok: true, projectId, sessions, ...(p?.archived === true ? { archived: true } : {}) })));
      return;
    } else if (msg.type === 'sessions.switch') {
      if (!this.projectManager) {
        ws.send(JSON.stringify(this.makeEnvelope('sessions.switched', { ok: false, reason: 'PROJECT_MANAGER_NOT_CONFIGURED' })));
        return;
      }
      const p = msg.payload as { sessionId: string; agentId?: string };
      if (!p?.sessionId) {
        ws.send(JSON.stringify(this.makeEnvelope('sessions.switched', { ok: false, reason: 'SESSION_ID_REQUIRED' })));
        return;
      }
      // Verify session belongs to current project.
      const session = this.projectDb?.query<{ id: string; project_id: string; agent_id: string }>(
        'SELECT id, project_id, agent_id FROM sessions WHERE id = ?',
        p.sessionId,
      )?.[0];
      if (!session || session.project_id !== this.currentProjectId || (p.agentId && session.agent_id !== p.agentId)) {
        ws.send(JSON.stringify(this.makeEnvelope('sessions.switched', { ok: false, reason: 'SESSION_NOT_FOUND' })));
        return;
      }
      // Switch to the session and rehydrate history.
      ws.send(JSON.stringify(this.makeEnvelope('sessions.switched', { ok: true, sessionId: p.sessionId, agentId: session.agent_id, projectId: session.project_id })));
      // Rehydrate history for the switched session.
      const rows = this.projectDb
        ?.query<{ id: string; role: string; content: string; blocks_json: string; ts: number }>(
          'SELECT id, role, content, blocks_json, ts FROM messages WHERE session_id = ? ORDER BY seq',
          p.sessionId,
        ) ?? [];
      ws.send(
        JSON.stringify(
          this.makeEnvelope('chat.history', {
            sessionId: p.sessionId,
            messages: rows.map((r) => ({ id: r.id, role: r.role, content: r.content, blocksJson: r.blocks_json, ts: r.ts })),
          }),
        ),
      );
      return;
    } else if (msg.type === 'sessions.create') {
      if (!this.projectManager) {
        ws.send(JSON.stringify(this.makeEnvelope('sessions.created', { ok: false, reason: 'PROJECT_MANAGER_NOT_CONFIGURED' })));
        return;
      }
      const p = msg.payload as { projectId?: string; agentId?: string; title?: string };
      // New conversations stay in the current project unless explicitly targeted.
      const projectId = p?.projectId ?? this.currentProjectId;
      if (!projectId || !this.projectManager.getProject(projectId)) {
        ws.send(JSON.stringify(this.makeEnvelope('sessions.created', { ok: false, reason: 'PROJECT_NOT_FOUND' })));
        return;
      }
      // Open the project DB (create if needed).
      this.projectDb = this.projectManager.openProjectDb(projectId);
      this.currentProjectId = projectId;
      // Rebind project-scoped managers.
      if (this.scheduleManager) {
        this.scheduleManager = new ScheduleManager(this.projectDb, projectId);
      }
      if (this.notesManager) {
        this.notesManager = new NotesManager(this.projectDb, projectId);
      }
      this.projectContextCache.clear();

      const agentId = p?.agentId ?? this.defaultAgentId();
      const sessionId = randomUUID();
      const now = Date.now();
      this.projectDb.run(
        'INSERT INTO sessions (id, project_id, agent_id, title, started_at, last_message_at, title_source) VALUES (?, ?, ?, ?, ?, ?, ?)',
        sessionId,
        projectId,
        agentId,
        p?.title ?? '',
        now,
        now,
        typeof p?.title === 'string' && p.title.trim() ? 'manual' : null,
      );
      ws.send(JSON.stringify(this.makeEnvelope('sessions.created', { ok: true, sessionId, projectId, agentId })));
      return;
    } else if (msg.type === 'toolhost.exec') {
      if (this.healthManager?.isPaused()) {
        ws.send(JSON.stringify(this.makeEnvelope('toolhost.output', {
          started: false,
          error: 'EXECUTION_PAUSED',
        })));
        return;
      }
      if (this.toolHost) {
        const p = msg.payload as any;
        const workspaceRoot = this.resolveActiveWorkspaceRoot();
        // Enforce project-type restrictions at the execution boundary, not just
        // in prompt text. notes_only and single_file projects cannot run
        // arbitrary filesystem commands.
        const project = this.projectManager?.getProject(this.currentProjectId);
        if (project?.type === 'notes_only') {
          ws.send(JSON.stringify(this.makeEnvelope('toolhost.output', {
            started: false,
            error: 'PROJECT_TYPE_RESTRICTED: notes_only projects cannot execute tools',
          })));
          return;
        }
        if (project?.type === 'single_file' && !project.workspaceDir) {
          ws.send(JSON.stringify(this.makeEnvelope('toolhost.output', {
            started: false,
            error: 'PROJECT_TYPE_RESTRICTED: single_file project has no bound document',
          })));
          return;
        }
        const stream = await this.toolHost.exec({
          command: p?.command,
          args: p?.args ?? [],
          cwd: p?.cwd ?? workspaceRoot,
          workspaceRoot,
          env: p?.env,
          timeoutMs: p?.timeoutMs,
          maxOutputBytes: p?.maxOutputBytes,
        });
        ws.send(JSON.stringify(this.makeEnvelope('toolhost.output', { streamId: stream.streamId, started: true })));
        return;
      }
    } else if (msg.type === 'toolhost.output') {
      if (this.toolHost) {
        const p = msg.payload as any;
        const streamId = p?.streamId;
        // Collect buffered output so far by consuming the generator once.
        const chunks: string[] = [];
        let exitInfo: ToolHostExitInfo | null = null;
        const gen = this.toolHost.output(streamId);
        let result = await gen.next();
        while (!result.done) {
          const ev = result.value;
          if (ev.type === 'stdout' || ev.type === 'stderr') chunks.push(ev.data);
          if (ev.type === 'exit') {
            try { exitInfo = JSON.parse(ev.data) as ToolHostExitInfo; } catch { /* ignore */ }
          }
          result = await gen.next();
        }
        ws.send(JSON.stringify(this.makeEnvelope('toolhost.output', {
          streamId,
          chunks,
          output: chunks.join(''),
          exit: exitInfo,
        })));
        return;
      }
    } else if (msg.type === 'toolhost.cancel') {
      if (this.toolHost) {
        const p = msg.payload as any;
        const killed = await this.toolHost.cancel(p?.streamId);
        ws.send(JSON.stringify(this.makeEnvelope('toolhost.cancelled', { streamId: p?.streamId, killed })));
        return;
      }
    } else if (msg.type === 'browser.action') {
      const p = msg.payload as any;
      // B8: the owner's Stop (BrowserActivity strip) closes the task through the state machine.
      if (p?.action === 'close' && typeof p?.taskId === 'string' && this.browserTaskStore) {
        const task = this.browserTaskStore.get(p.taskId);
        if (task && task.status !== 'closed') {
          applyBrowserModeTrigger(task, this.browserTaskStore, (t, f) => this.broadcastFrame(t, f), { type: 'close', reason: 'owner_stop' });
          if (task.status !== 'closed') { task.status = 'closed'; this.browserTaskStore.set(task); }
          this.ownerStoppedTask(task);
          this.pushBrowserCard(task);
        }
        this.dispatchBrowserAction({ actionId: p.actionId ?? randomUUID(), action: 'close', taskId: p.taskId });
        return;
      }
      const action: BrowserAction = {
        actionId: p?.actionId ?? randomUUID(),
        action: p?.action,
        url: p?.url,
        selector: p?.selector,
        value: p?.value,
        needsApproval: p?.needsApproval,
        visible: p?.visible ?? false,
        timeoutMs: p?.timeoutMs,
      };
      const check = this.browserTunnel.requestAction(action);
      if (check.requiresApproval) {
        // Surface the owner ask (Asks tab, notification) like every other approval.
        const approval = check.approvalId ? this.approvalManager?.get(check.approvalId) : undefined;
        if (approval) this.emitApprovalRequest(approval);
        ws.send(JSON.stringify(this.makeEnvelope('browser.result', {
          actionId: action.actionId,
          ok: false,
          status: 'waiting_browser',
          error: 'APPROVAL_REQUIRED',
        })));
        return;
      }
      // Acknowledge receipt to caller with waiting_browser
      ws.send(JSON.stringify(this.makeEnvelope('browser.result', {
        actionId: action.actionId,
        ok: false,
        status: 'waiting_browser',
        error: 'WAITING_BROWSER',
      })));
      this.dispatchBrowserAction(action);
      return;
    } else if (msg.type === 'browser.result') {
      const p = msg.payload as BrowserResult;
      this.browserTunnel.deliverResult(p);
      this.broadcastFrame('browser.result', p);
      return;
    } else if (msg.type === 'chat.steer') {
      const p = msg.payload as any;
      if (this.steeringManager && p?.runId && typeof p?.instruction === 'string') {
        const result = this.steeringManager.steer(p.runId, p.instruction);
        ws.send(JSON.stringify(this.makeEnvelope('chat.steered', { runId: p.runId, ...result })));
      } else {
        ws.send(JSON.stringify(this.makeEnvelope('chat.steered', { runId: p?.runId, queued: false, reason: 'INVALID_INPUT' })));
      }
      return;
    } else if (msg.type === 'skills.rollback') {
      const p = msg.payload as any;
      if (this.skillManager && typeof p?.skillId === 'string' && typeof p?.version === 'number') {
        const result = this.skillManager.rollbackSkill(p.skillId, p.version);
        ws.send(JSON.stringify(this.makeEnvelope('skills.rolled_back', { skillId: p.skillId, ...result })));
      } else {
        ws.send(JSON.stringify(this.makeEnvelope('skills.rolled_back', { skillId: p?.skillId, ok: false, reason: 'INVALID_INPUT' })));
      }
      return;
    } else if (msg.type === 'health.pause_all') {
      if (this.healthManager) {
        const p = msg.payload as any;
        const next = typeof p?.paused === 'boolean' ? p.paused : !this.healthManager.isPaused();
        this.healthManager.setPaused(next);
        const envelope = this.makeEnvelope('health.paused', { isPaused: next });
        this.broadcast(JSON.stringify(envelope));
        return;
      }
    } else if (msg.type === 'schedule.dispatch_due') {
      if (this.scheduleManager) {
        const now = Date.now();
        // Due schedules move to their next time first, so a second dispatch never runs them twice.
        // Nothing due: no run, no model call.
        // R4: every project's schedules, not only the open project's.
        const due = this.scheduleScopes().flatMap((scope) => scope.manager.advanceDueSchedules(now).map((schedule) => ({ schedule, scope })));
        this.sendScheduleSync(ws);
        ws.send(JSON.stringify(this.makeEnvelope('schedule.dispatched', { count: due.length, due: due.map(({ schedule: s }) => ({ id: s.id, agentId: s.agentId, title: s.title, projectId: s.projectId })) })));
        if (due.length > 0) void this.runSchedules(due, 'alarm');
        return;
      }
    } else if (msg.type === 'chat.send') {
      try {
        await this.handleChatSend(ws, msg.payload as any);
      } catch (e) {
        this.sendError(ws, 5000, `chat.send failed: ${e?.message ?? String(e)}`, false);
      }
      return;
    } else if (msg.type === 'trace.query') {
      // R2: model and tool I/O of a chat's turns, oldest first (read scope, `pa session trace`).
      const p = (msg.payload ?? {}) as { sessionId?: unknown; turnId?: unknown; limit?: unknown; queryId?: unknown };
      const sessionId = typeof p.sessionId === 'string' ? p.sessionId : '';
      const rows = queryTrace(this.projectDb, sessionId, {
        ...(typeof p.turnId === 'string' && p.turnId ? { turnId: p.turnId } : {}),
        ...(typeof p.limit === 'number' ? { limit: p.limit } : {}),
      });
      ws.send(JSON.stringify(this.makeEnvelope('trace.result', {
        ok: Boolean(sessionId), sessionId, rows, ...(sessionId ? {} : { error: 'SESSION_ID_REQUIRED' }), ...(p.queryId !== undefined ? { queryId: p.queryId } : {}),
      })));
      return;
    } else if (msg.type === 'chat.resync') {
      this.handleChatResync(ws, msg.payload as any);
      return;
    } else if (msg.type === 'chat.compact') {
      await this.handleChatCompact(ws, msg.payload as any);
      return;
    } else if (msg.type === 'writing_assist') {
      void this.handleWritingAssist(ws, msg.payload as any).catch(() => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(this.makeEnvelope('assist.done', { requestId: (msg.payload as any)?.requestId ?? null, status: 'failed', error: { code: 'FAILED', message: 'Writing assist failed. Your text was not changed.' } })));
      });
      return;
    } else if (msg.type === 'writing_assist.cancel') {
      this.cancelWritingAssist(msg.payload as any);
      return;
    } else if (msg.type === 'search_key.test') {
      void this.handleSearchKeyTest(ws, msg.payload as any).catch(() => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(this.makeEnvelope('search_key.tested', { provider: (msg.payload as any)?.provider ?? null, ok: false, error: { code: 'TEST_FAILED', message: 'The test search failed. The key was not saved.' } })));
      });
      return;
    } else if (msg.type === 'search_key.status') {
      ws.send(JSON.stringify(this.makeEnvelope('search_key.status', this.searchKeyStatus())));
      return;
    } else if (msg.type === 'search_key.remove') {
      const provider = (msg.payload as any)?.provider;
      if ((provider === 'brave' || provider === 'tavily') && this.mcpManager) this.mcpManager.deleteSecret(`${provider}_api_key`);
      ws.send(JSON.stringify(this.makeEnvelope('search_key.status', this.searchKeyStatus())));
      return;
    }
    this.sendError(ws, 4004, `Unknown type: ${msg.type}`, false, true);
  }

  /* ------------------------------------------------------------------ */
  /* Chat protocol (api-docs.md §1.3)                                   */
  /* ------------------------------------------------------------------ */

  /**
   * Handle `chat.send`: validate, persist the user message, stream assistant
   * deltas back as `chat.delta`, commit usage and terminate with `chat.done`.
   */
  private async handleChatSend(ws: WebSocket, payload: any): Promise<void> {
    const { agentId, sessionId, route } = payload;
    // B7 §3.4: `continue: true` resumes a paused turn in the same session with
    // full history and fresh guard counters; empty content injects a short note.
    const isContinue = payload?.continue === true;
    // `retry: true` answers the chat's last owner message again: the previous answer is
    // replaced and the message is not stored a second time (its stored text is used).
    const isRetry = !isContinue && payload?.retry === true;
    let content: unknown = payload?.content;
    if (typeof agentId !== 'string' || !agentId) {
      this.sendError(ws, 1004, 'chat.send: agentId is required', false);
      return;
    }
    // A message may be only attachments (R1b): the text can then be empty.
    const hasAttachments = !isContinue && !isRetry && Array.isArray(payload?.attachments) && payload.attachments.length > 0;
    if ((isContinue || isRetry) && (content === undefined || content === null || (typeof content === 'string' && content.trim().length === 0))) {
      content = '';
    } else if (hasAttachments && (content === undefined || content === null || content === '')) {
      content = '';
    } else if (typeof content !== 'string' || content.length === 0) {
      this.sendError(ws, 1004, 'chat.send: content is required', false);
      return;
    }
    if ((isContinue || isRetry) && (typeof sessionId !== 'string' || !sessionId)) {
      this.sendError(ws, 1004, `chat.send: ${isRetry ? 'retry' : 'continue'} requires sessionId`, false);
      return;
    }
    let text = content as string;
    const injectContinueNote = isContinue && text === '';

    // Snapshot the project context for the lifetime of this request so a
    // concurrent projects.switch cannot repoint writes to a different project.
    const requestProjectId = this.currentProjectId;
    const requestProjectDb = this.projectDb;
    if (route?.kind === 'model_group' && !canonicalModelGroup(route.group)) {
      this.sendError(ws, 1004, 'chat.send: unknown model group', false);
      return;
    }
    const configuredAgent = this.globalDb?.query<{ enabled: number }>('SELECT enabled FROM agents WHERE id = ?', agentId)[0];
    if (configuredAgent?.enabled === 0) {
      this.sendError(ws, 1004, 'chat.send: agent is disabled', false);
      return;
    }

    // A session belongs to exactly one project. A client that addresses another
    // project, or a session stored in another project, is told so; the turn is
    // never forked into the active project.
    if (typeof payload?.projectId === 'string' && payload.projectId && payload.projectId !== requestProjectId) {
      this.rejectChatTurn(ws, sessionId, 'PROJECT_NOT_ACTIVE', 'This chat belongs to another project than the one the node has open. Switch project and retry.', { projectId: requestProjectId });
      return;
    }
    if (typeof sessionId === 'string' && sessionId) {
      const local = requestProjectDb?.query<{ id: string }>('SELECT id FROM sessions WHERE id = ?', sessionId)[0];
      const owner = local ? null : findSessionProject(this.projectManager, sessionId, requestProjectId);
      if (owner) {
        this.rejectChatTurn(ws, sessionId, 'SESSION_IN_OTHER_PROJECT', 'This chat belongs to another project. Switch to that project or start a new chat.', { projectId: owner.projectId });
        return;
      }
    }

    // One owner send = one turn. The client generates `clientMessageId` once per
    // send; a repeat (double tap, resend after reconnect) is answered from the
    // stored message instead of starting a second turn.
    const clientMessageId = typeof payload?.clientMessageId === 'string' && payload.clientMessageId.length > 0 && payload.clientMessageId.length <= 128
      ? payload.clientMessageId : null;
    if (clientMessageId && !isContinue && typeof sessionId === 'string' && sessionId) {
      const existing = requestProjectDb?.query<{ id: string }>(
        'SELECT id FROM messages WHERE session_id = ? AND client_message_id = ?', sessionId, clientMessageId,
      )[0];
      if (existing) {
        logEvent({ level: 'info', msg: 'chat.send.duplicate', sessionId, clientMessageId });
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(this.makeEnvelope('chat.done', {
            sessionId, messageId: existing.id, clientMessageId, status: 'duplicate',
            active: this.turns.isActive(sessionId),
            usage: { promptTokens: 0, completionTokens: 0, costUsd: 0 },
          })));
        }
        return;
      }
    }

    // One turn per chat at a time. A second turn in the same chat would read a history the
    // first is still writing and both would act on the same branch and browser tab. Nothing is
    // stored, so the owner's text stays theirs to send again.
    if (typeof sessionId === 'string' && sessionId && this.turns.isActive(sessionId)) {
      logEvent({ level: 'info', msg: 'chat.send.turn_in_progress', sessionId });
      this.rejectChatTurn(ws, sessionId, 'TURN_IN_PROGRESS', 'This chat is still working on your previous message. Wait for it to finish, or stop it, then send again.', { active: true });
      return;
    }

    // Attached files are checked before anything is stored, so a bad path leaves the
    // owner's text and chips in the composer to fix and send again.
    const attachmentRoot = hasAttachments ? this.projectManager?.getProject(requestProjectId)?.workspaceDir ?? null : null;
    let attachments: AttachmentBlock[] = [];
    if (hasAttachments) {
      try {
        attachments = resolveAttachments(attachmentRoot, payload.attachments);
      } catch (e) {
        if (!(e instanceof AttachmentError)) throw e;
        this.rejectChatTurn(ws, sessionId, e.reason, e.message, e.path ? { path: e.path } : {});
        return;
      }
    }

    let resolvedSession = sessionId;
    const ensureSession = (id: string) => {
      requestProjectDb?.run(
        'INSERT INTO sessions (id, project_id, agent_id, title, started_at, last_message_at, title_source) VALUES (?, ?, ?, ?, ?, ?, ?)',
        id,
        requestProjectId,
        agentId,
        provisionalTitle(text) || attachmentTitle(attachments) || text.slice(0, 60),
        Date.now(),
        Date.now(),
        'auto',
      );
      ws.send(JSON.stringify(this.makeEnvelope('chat.created', { sessionId: id })));
    };
    if (typeof resolvedSession === 'string' && resolvedSession.length > 0) {
      const rows = requestProjectDb
        ?.query<{ id: string; agent_id: string; project_id: string }>('SELECT id, agent_id, project_id FROM sessions WHERE id = ?', resolvedSession) ?? [];
      if (rows.length > 0 && (rows[0].agent_id !== agentId || rows[0].project_id !== requestProjectId)) {
        this.sendError(ws, 1004, 'chat.send: session does not belong to this agent and project', false);
        return;
      }
      if (rows.length === 0) {
        if (isContinue || isRetry) {
          this.sendError(ws, 1004, `chat.send: ${isRetry ? 'retry' : 'continue'} requires an existing session`, false);
          return;
        }
        ensureSession(resolvedSession);
      }
    } else {
      resolvedSession = randomUUID();
      ensureSession(resolvedSession);
    }

    const now = Date.now();
    const seqRow = requestProjectDb
      ?.query<{ max: number }>('SELECT COALESCE(MAX(seq), 0) AS max FROM messages WHERE session_id = ?', resolvedSession)?.[0];
    const nextSeq = (seqRow?.max ?? 0) + 1;
    let userMessageId: string = randomUUID();
    let retryRoot: string | null = null;
    if (isRetry) {
      const last = requestProjectDb?.query<{ id: string; seq: number; content: string; blocks_json: string }>(
        "SELECT id, seq, content, blocks_json FROM messages WHERE session_id = ? AND role = 'user' ORDER BY seq DESC LIMIT 1", resolvedSession,
      )[0];
      if (!last) {
        this.rejectChatTurn(ws, resolvedSession, 'NOTHING_TO_RETRY', 'This chat has no message to answer again.', {});
        return;
      }
      // The previous answer (and its tool rounds) goes; the owner's message stays as it was.
      requestProjectDb?.transaction(() => {
        requestProjectDb!.run('DELETE FROM messages WHERE session_id = ? AND seq > ?', resolvedSession, last.seq);
        requestProjectDb!.run('DELETE FROM session_context WHERE session_id = ? AND after_seq > ?', resolvedSession, last.seq);
      });
      userMessageId = last.id;
      text = last.content;
      let blocks: unknown[] = [];
      try { const parsed = JSON.parse(last.blocks_json || '[]'); if (Array.isArray(parsed)) blocks = parsed; } catch { /* no attachments */ }
      attachments = attachmentBlocksOf(blocks);
      if (attachments.length > 0) retryRoot = this.projectManager?.getProject(requestProjectId)?.workspaceDir ?? null;
    }
    const attachmentRootForTurn = attachmentRoot ?? retryRoot;
    // A bare Continue is not an owner message: nothing is persisted and the
    // model receives a short injected note instead. A retry reuses the stored message.
    if (!injectContinueNote && !isRetry) {
      requestProjectDb?.run(
        'INSERT INTO messages (id, session_id, role, content, blocks_json, tokens, ts, seq, client_message_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        userMessageId,
        resolvedSession,
        'user',
        text,
        JSON.stringify(attachments),
        0,
        now,
        nextSeq,
        clientMessageId,
      );
      // A chat opened empty ("New chat") takes its name from the first message.
      const named = provisionalTitle(text) || attachmentTitle(attachments);
      if (nextSeq === 1 && named) {
        const renamed = requestProjectDb?.run(
          "UPDATE sessions SET title = ?, title_source = 'auto' WHERE id = ? AND (title IS NULL OR trim(title) = '') AND title_source IS NULL",
          named, resolvedSession,
        );
        if (renamed && Number(renamed.changes) > 0) {
          this.broadcastFrame('sessions.changed', { projectId: requestProjectId, sessionIds: [resolvedSession], change: 'renamed' });
        }
      }
    }

    requestProjectDb?.run('UPDATE sessions SET last_message_at = ? WHERE id = ?', now, resolvedSession);

    // TurnEngine (R2): the turn outlives this socket. Its frames are stored, then sent to the
    // sender and to any socket that reattaches; chat.cancel stops it.
    const turn = this.turns.begin({
      sessionId: resolvedSession, agentId, db: requestProjectDb, origin: ws,
      request: { agentId, ...(route ? { route } : {}), ...(typeof payload?.skill === 'string' ? { skill: payload.skill } : {}) },
    });
    const controller = turn.controller;
    this.turnApprovals.set(resolvedSession, new Set());
    let result: TurnResult | void = undefined;
    try {
      if (attachments.length > 0 && attachmentRootForTurn && this.config.resolveSessionWorkspace) {
        // The chat's worktree holds tracked files only: put the attached ones it lacks there too.
        try {
          const sessionDir = await this.config.resolveSessionWorkspace({ projectId: requestProjectId, sessionId: resolvedSession, agentId, mutating: false });
          if (sessionDir) mirrorAttachments(attachmentRootForTurn, sessionDir, attachments);
        } catch {
          // The message still names the files; small text files are already in it.
        }
      }
      result = await this.streamAssistantResponse(turn.sink, resolvedSession, userMessageId, injectContinueNote ? CONTINUE_NOTE : withAttachmentContent(attachmentRootForTurn, text, attachments), agentId, route, requestProjectId, requestProjectDb, controller.signal, injectContinueNote,
        typeof payload?.skill === 'string' ? payload.skill : undefined);
    } finally {
      if (this.turns.turnIdOf(resolvedSession) === turn.turnId) this.turnApprovals.delete(resolvedSession);
      this.turns.finish(resolvedSession, turn.turnId, controller.signal.aborted ? 'stopped' : 'completed');
    }
    // R4: the supervisor tells the owner when the app is not showing this chat.
    if (result && result.status !== 'stopped') {
      this.announceTurnFinished({ sessionId: resolvedSession, agentId, projectId: requestProjectId, kind: 'chat', result, notify: true });
    }
    if (this.sessionTitles && route?.kind !== 'cli_agent') {
      void this.nameSession({ db: requestProjectDb, projectId: requestProjectId, sessionId: resolvedSession, agentId, group: this.chatModelGroup(agentId, route) });
    }
  }

  /**
   * Replace a chat's automatic name with a short one written by the model, once
   * the chat has a first answer. Best effort: a chat the owner renamed is left
   * alone, and any failure keeps the name it already has.
   */
  private async nameSession(input: { db: Db | undefined; projectId: string; sessionId: string; agentId: string; group: ModelGroup }): Promise<void> {
    const { db, sessionId } = input;
    if (!this.router || !db) return;
    let provider = '';
    let model = '';
    let text = '';
    let done = false;
    let usage: { promptTokens: number; completionTokens: number; cachedTokens?: number; reasoningTokens?: number; costUsd?: number } | undefined;
    try {
      if (db.query<{ title_source: string | null }>('SELECT title_source FROM sessions WHERE id = ?', sessionId)[0]?.title_source !== 'auto') return;
      const first = (role: string) => db.query<{ content: string }>(
        "SELECT content FROM messages WHERE session_id = ? AND role = ? AND trim(content) <> '' ORDER BY seq LIMIT 1", sessionId, role,
      )[0]?.content;
      const asked = first('user');
      const answered = first('assistant');
      if (!asked || !answered) return;
      const attempts = this.titleAttempts.get(sessionId) ?? 0;
      if (attempts >= 2) return;
      this.titleAttempts.set(sessionId, attempts + 1);
      const request = titleRequest(asked, answered);
      const started = Date.now();
      try {
        for await (const event of this.router.streamWithFallback(input.group, request, {
          signal: AbortSignal.timeout(30_000),
          resolveApiKey: (p) => this.mcpManager?.getSecret(`${p}_api_key`) ?? resolveApiKey(p, this.globalDb),
          onCandidateUsed: (candidate) => { provider = candidate.provider; model = candidate.model; },
        })) {
          if (event.type === 'text') { if (text.length < 400) text += event.delta; }
          else if (event.type === 'complete') { done = true; if (event.usage) usage = event.usage; }
        }
      } finally {
        if (provider && this.usageManager) {
          this.usageManager.recordEvent({
            ts: Date.now(), projectId: input.projectId, agentId: input.agentId, sessionId, turnId: `title-${sessionId}`,
            round: 0, routeKind: 'api_provider', provider, model, purpose: 'summary',
            tokensIn: usage?.promptTokens ?? estimateTokens(request), tokensOut: usage?.completionTokens ?? Math.ceil(text.length / 4),
            tokensCached: usage?.cachedTokens ?? 0, tokensReasoning: usage?.reasoningTokens ?? 0,
            estimated: usage ? 0 : 1, costUsdMicros: Math.round((usage?.costUsd ?? 0) * 1_000_000),
            free: (usage?.costUsd ?? 0) === 0 && (provider === 'opencode' || provider === 'kilo' || model.includes(':free')) ? 1 : 0,
            latencyMs: Date.now() - started, ok: done ? 1 : 0, stopReason: done ? 'completed' : 'error',
          });
        }
      }
      const title = done ? cleanModelTitle(text) : null;
      if (!title) return;
      const renamed = db.run("UPDATE sessions SET title = ?, title_source = 'model' WHERE id = ? AND title_source = 'auto'", title, sessionId);
      if (Number(renamed.changes) > 0) {
        this.titleAttempts.delete(sessionId);
        this.broadcastFrame('sessions.changed', { projectId: input.projectId, sessionIds: [sessionId], change: 'renamed' });
      }
    } catch (error) {
      logEvent({ level: 'info', msg: 'sessions.title.skipped', sessionId, error: error instanceof Error ? error.name : 'unknown' });
    }
  }

  /**
   * Fold the older part of a session's stored history into one saved summary
   * (plus any earlier summary). Returns null when nothing can be summarised or
   * the model returned no text; raw messages are never changed.
   */
  private async compactSession(input: {
    db: Db | undefined; sessionId: string; agentId: string; group: ModelGroup; projectId: string; turnId: string;
    previous: StoredCompaction | null; trigger: 'auto' | 'manual'; signal?: AbortSignal;
    plan: { covered: HistoryRow[]; coversThroughSeq: number; firstKept: HistoryRow | null; prunedThroughSeq?: number };
    /** Position of the request in the turn's usage ledger. */
    round?: number;
    /** Tokens of the summary request, for the turn's budget. */
    onRequest?: (promptTokens: number, completionTokens: number) => void;
  }): Promise<StoredCompaction | null> {
    if (!this.router || !input.db) return null;
    const plan = input.plan;
    const request = sessionSummaryRequest(input.previous?.summary ?? null, plan.covered.map((r) => rowToChatMessage(r)));
    let text = '';
    let done = false;
    let provider = '';
    let model = '';
    let usage: { promptTokens: number; completionTokens: number; cachedTokens?: number; reasoningTokens?: number; costUsd?: number } | undefined;
    const started = Date.now();
    try {
      for await (const event of this.router.streamWithFallback(input.group, request, {
        signal: input.signal,
        resolveApiKey: (p) => this.mcpManager?.getSecret(`${p}_api_key`) ?? resolveApiKey(p, this.globalDb),
        onCandidateUsed: (candidate) => { provider = candidate.provider; model = candidate.model; },
      })) {
        if (event.type === 'text') text += event.delta;
        else if (event.type === 'complete') { done = true; if (event.usage) usage = event.usage; }
      }
    } finally {
      if (provider && this.usageManager) {
        this.usageManager.recordEvent({
          ts: Date.now(), projectId: input.projectId, agentId: input.agentId, sessionId: input.sessionId, turnId: input.turnId,
          round: input.round ?? 0, routeKind: 'api_provider', provider, model, purpose: 'compaction',
          tokensIn: usage?.promptTokens ?? estimateTokens(request), tokensOut: usage?.completionTokens ?? Math.ceil(text.length / 4),
          tokensCached: usage?.cachedTokens ?? 0, tokensReasoning: usage?.reasoningTokens ?? 0,
          estimated: usage ? 0 : 1, costUsdMicros: Math.round((usage?.costUsd ?? 0) * 1_000_000),
          free: (usage?.costUsd ?? 0) === 0 && (provider === 'opencode' || provider === 'kilo' || model.includes(':free')) ? 1 : 0,
          latencyMs: Date.now() - started, ok: done ? 1 : 0,
          stopReason: done ? 'completed' : input.signal?.aborted ? 'stopped' : 'error',
        });
      }
      if (provider) input.onRequest?.(usage?.promptTokens ?? estimateTokens(request), usage?.completionTokens ?? Math.ceil(text.length / 4));
    }
    const summary = text.trim();
    if (!done || !summary) return null;
    // The rewritten transcript no longer matches the last provider-reported prompt size.
    this.sessionPromptUsage.delete(input.sessionId);
    return saveCompaction(input.db, {
      sessionId: input.sessionId,
      summary,
      coversThroughSeq: plan.coversThroughSeq,
      firstKeptMessageId: plan.firstKept?.id ?? null,
      summarizedMessages: (input.previous?.summarizedMessages ?? 0) + plan.covered.length,
      trigger: input.trigger,
      prunedThroughSeq: Math.max(plan.prunedThroughSeq ?? 0, input.previous?.prunedThroughSeq ?? 0),
    });
  }

  /**
   * Handle `chat.compact {agentId, sessionId}`: the owner asks to summarise the
   * conversation now. Replies `chat.compacted {ok, sessionId, ...}`; on success
   * the client re-reads history to show where the summary applies.
   */
  private async handleChatCompact(ws: WebSocket, payload: any): Promise<void> {
    const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : '';
    const agentId = typeof payload?.agentId === 'string' ? payload.agentId : '';
    const reply = (body: Record<string, unknown>) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(this.makeEnvelope('chat.compacted', { sessionId, ...body })));
    };
    if (!sessionId || !agentId) { reply({ ok: false, reason: 'INVALID_INPUT', message: 'agentId and sessionId are required.' }); return; }
    const db = this.projectDb;
    const projectId = this.currentProjectId;
    const session = db?.query<{ agent_id: string; project_id: string }>('SELECT agent_id, project_id FROM sessions WHERE id = ?', sessionId)[0];
    if (!session) {
      const owner = findSessionProject(this.projectManager, sessionId, projectId);
      reply(owner
        ? { ok: false, reason: 'SESSION_IN_OTHER_PROJECT', projectIdOfSession: owner.projectId, message: 'This chat belongs to another project.' }
        : { ok: false, reason: 'SESSION_NOT_FOUND', message: 'There is no saved conversation to compact yet.' });
      return;
    }
    if (session.agent_id !== agentId || session.project_id !== projectId) {
      reply({ ok: false, reason: 'SESSION_NOT_FOUND', message: 'This chat does not belong to that agent.' });
      return;
    }
    if (this.turns.isActive(sessionId)) { reply({ ok: false, reason: 'TURN_IN_PROGRESS', message: 'Wait for the reply to finish, then compact.' }); return; }
    if (!this.router) { reply({ ok: false, reason: 'MODEL_UNAVAILABLE', message: 'No model route is available to write the summary.' }); return; }
    const previous = latestCompaction(db, sessionId);
    const rows = historyRowsAfter(db, sessionId, previous?.coversThroughSeq ?? 0);
    const plan = planSessionCompaction(rows, MANUAL_KEEP_LAST);
    if (!plan) {
      reply({ ok: false, reason: 'NOTHING_TO_COMPACT', message: 'Nothing older than the latest turn to summarize.' });
      return;
    }
    const controller = new AbortController();
    const cancel = () => controller.abort();
    ws.once('close', cancel);
    try {
      const saved = await this.compactSession({
        db, sessionId, agentId, group: this.chatModelGroup(agentId), projectId, turnId: `compact-${randomUUID()}`,
        previous, plan, trigger: 'manual', signal: controller.signal,
      });
      if (!saved) { reply({ ok: false, reason: 'SUMMARY_FAILED', message: 'The model returned no summary. Try again.' }); return; }
      reply({ ok: true, compaction: historyCompactionMarker(saved) });
    } catch (error) {
      reply({ ok: false, reason: 'SUMMARY_FAILED', message: error instanceof Error && error.name === 'TimeoutError' ? 'The model timed out. Try again.' : 'No model could write the summary. Check providers and retry.' });
    } finally {
      ws.off('close', cancel);
    }
  }

  /** End a `chat.send` that never started a turn: nothing is persisted, the client keeps its draft. */
  private rejectChatTurn(ws: WebSocket, sessionId: unknown, code: string, message: string, extra: Record<string, unknown> = {}): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(this.makeEnvelope('chat.done', {
      ...(typeof sessionId === 'string' && sessionId ? { sessionId } : {}),
      status: 'failed',
      // The owning project rides inside `error`: a top-level projectId would
      // make clients treat the frame as another project's thread.
      error: { code, message, ...extra },
      usage: { promptTokens: 0, completionTokens: 0, costUsd: 0 },
    })));
  }

  /**
   * Stream the assistant response back as `chat.delta` frames, then persist the
   * assistant message, commit a `chat` usage row and emit `chat.done`.
   *
   * Route selection follows the model-group architecture (OmniRoute port,
   * PRD §20.1): each agent streams through a prioritized candidate chain —
   * opencode gateway -> kilo gateway -> gemini -> nvidia — defined by the
   * `@fast` / `@reasoning` presets in `router/model-groups.ts`. Selection
   * order: an explicit `route` on `chat.send` (`model_group` or pinned
   * `api_provider`), then the agent's `config_json.modelGroup`, then
   * `@fast`. Models come only from the canonical catalog; persisted model_groups
   * configuration controls provider order. Circuit breakers are tracked per
   * provider+model and a candidate only fails over before it has emitted
   * content. Exhausted provider routes fail explicitly; only a bridge without
   * a configured Router (the local test harness) uses the echo generator.
   */
  private async streamAssistantResponse(
    ws: TurnSink,
    sessionId: string,
    userMessageId: string,
    content: string,
    agentId: string,
    route?: RouteTarget,
    requestProjectId?: string,
    requestProjectDb?: Db,
    signal?: AbortSignal,
    /** True when `content` is the injected Continue note, not an owner message. */
    injectedNote = false,
    /** Skill the owner forced for this message (`chat.send {skill}`); `/skill <name>` in the text does the same. */
    forcedSkill?: string,
    /** R4: a scheduled run with nobody watching. */
    headless?: HeadlessTurn,
  ): Promise<TurnResult | void> {
    const assistantMessageId = randomUUID();
    const now = Date.now();

    const activeProjectId = requestProjectId ?? this.currentProjectId;
    const activeProjectDb = requestProjectDb ?? this.projectDb;

    if (route?.kind === 'cli_agent' && this.toolHost && this.globalDb) {
      if (this.healthManager?.isPaused()) {
        ws.send(
          JSON.stringify(
            this.makeEnvelope('chat.delta', {
              sessionId,
              messageId: assistantMessageId,
              blockId: randomUUID(),
              blockType: 'code',
              delta: '[cli_agent error] EXECUTION_PAUSED: global pause is active',
              done: true,
            }),
          ),
        );
        ws.send(
          JSON.stringify(
            this.makeEnvelope('chat.done', {
              sessionId,
              messageId: assistantMessageId,
              status: 'failed',
              usage: { promptTokens: 0, completionTokens: 0, costUsd: 0 },
            }),
          ),
        );
        return;
      }
      await this.streamViaCliAgent(ws, sessionId, userMessageId, content, agentId, route, activeProjectId, activeProjectDb);
      return;
    }
    const instructions = this.globalDb?.query<{ instructions: string }>(
      'SELECT instructions FROM agents WHERE id = ?', agentId,
    )[0]?.instructions;
    // R2: the transcript of every model request is read from storage (message rows plus the
    // runtime's own stored messages), so one request is a prefix of the next until a
    // compaction rewrites it. `extraRows` and `extraEntries` stand in for storage when the
    // bridge has no project database, and hold an owner message the caller did not store.
    const extraRows: HistoryRow[] = [];
    const extraEntries: ContextEntry[] = [];
    const maxSeq = (): number => {
      const stored = Number(activeProjectDb?.query<{ max: number }>('SELECT COALESCE(MAX(seq), 0) AS max FROM messages WHERE session_id = ?', sessionId)[0]?.max ?? 0);
      return extraRows.reduce((m, r) => Math.max(m, r.seq), stored);
    };
    const storedUser = injectedNote
      ? undefined
      : activeProjectDb?.query<{ seq: number; content: string }>('SELECT seq, content FROM messages WHERE id = ? AND session_id = ?', userMessageId, sessionId)[0];
    const storedUserSeq = storedUser?.seq;
    if (!injectedNote && storedUserSeq === undefined) {
      extraRows.push({ id: userMessageId, seq: maxSeq() + 0.5, role: 'user', content, blocksJson: '[]' });
    }
    /** Position just before this turn's owner message (the end of the transcript for a bare Continue). */
    const turnStartSeq = injectedNote ? maxSeq() : Math.ceil(storedUserSeq ?? extraRows[0].seq) - 1;
    const transcriptRows = (afterSeq: number): HistoryRow[] => {
      const stored = historyRowsAfter(activeProjectDb, sessionId, afterSeq);
      if (extraRows.length === 0) return stored;
      return [...stored, ...extraRows.filter((r) => r.seq > afterSeq)].sort((a, b) => a.seq - b.seq);
    };
    const contextEntries = (): ContextEntry[] => [...listSessionContext(activeProjectDb, sessionId), ...extraEntries];
    /** Store one runtime message for the model; without a position it follows the latest row. */
    const addContext = (kind: ContextKind, text: string, meta?: Record<string, unknown>, afterSeq?: number): void => {
      const at = afterSeq ?? maxSeq();
      if (activeProjectDb) {
        try {
          addSessionContext(activeProjectDb, { sessionId, kind, content: text, meta, afterSeq: at });
          return;
        } catch { /* a database without the table: kept for this turn only */ }
      }
      extraEntries.push({ id: 1_000_000_000 + extraEntries.length, afterSeq: at, kind, content: text, meta: meta ?? null });
    };
    if (storedUser && content !== storedUser.content && !contextEntries().some((e) => e.kind === 'attachment' && e.afterSeq === storedUser.seq)) {
      // The model's copy of the message carries the content of small attached files (R1b),
      // which the stored row does not hold: it is stored once and follows the owner's
      // message in every later request. Files that are only listed are already named by the row.
      const extra = content.startsWith(storedUser.content) ? content.slice(storedUser.content.length).trim() : content;
      if (/(^|\n)Attached file /.test(extra)) addContext('attachment', extra, undefined, storedUser.seq);
    }
    /** Fixed start of every request of this turn (system messages). */
    let headMessages: ChatMessage[] = [
      this.projectContextMessage(),
      ...(instructions ? [{ role: 'system' as const, content: instructions }] : []),
    ];
    // Replayed tool calls must use valid wire names (set once the turn's tools are known).
    let mapToolCallName = (name: string): string => name;
    /** The request as storage has it now: head, saved summary, transcript after the summary. */
    const assemble = (): ChatMessage[] => {
      const saved = latestCompaction(activeProjectDb, sessionId);
      const covers = saved?.coversThroughSeq ?? 0;
      const pruned = saved?.prunedThroughSeq ?? 0;
      // Orphaned tool calls/results are repaired so older broken sessions stay valid.
      const body = sanitizeToolTranscript(interleaveContext(
        transcriptRows(covers), contextEntries(), covers,
        (r) => rowToChatMessage(r, undefined, r.role === 'tool' && r.seq <= pruned),
      )).filter((m) => m.role !== 'user' || m.content.trim() !== '').map((m) => (m.role === 'assistant' && m.toolCalls?.length
        ? { ...m, toolCalls: m.toolCalls.map((t) => ({ ...t, name: mapToolCallName(t.name) })) }
        : m));
      return [
        ...headMessages,
        ...(saved ? [compactionNote(saved.summary, lastOwnerMessageThrough(activeProjectDb, sessionId, covers))] : []),
        ...body,
      ];
    };
    let messages: ChatMessage[] = assemble();

    const sendDelta = (delta: string, done: boolean): void => {
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.send(
        JSON.stringify(
          this.makeEnvelope('chat.delta', {
            sessionId,
            messageId: assistantMessageId,
            blockId: randomUUID(),
            blockType: 'markdown',
            delta,
            done,
          }),
        ),
      );
    };

    const sendChatStatus = (status: 'idle' | 'tool_running' | 'waiting_approval' | 'waiting_owner' | 'tool_done', toolId?: string): void => {
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify(this.makeEnvelope('chat.status', {
        sessionId,
        status,
        ...(toolId ? { toolId } : {}),
      })));
    };

    /** Tool-activity block frame; the Android chat renders this as a tool chip. */
    const sendToolDelta = (payload: Record<string, unknown>): void => {
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.send(
        JSON.stringify(
          this.makeEnvelope('chat.delta', {
            sessionId,
            messageId: assistantMessageId,
            blockId: randomUUID(),
            blockType: 'tool_call',
            delta: JSON.stringify(payload),
            done: false,
          }),
        ),
      );
    };

    /** Persist one turn row with the next session seq; blocks_json is additive history. */
    const insertTurnMessage = (role: string, content: string, blocksJson: string): string => {
      const id = randomUUID();
      if (!activeProjectDb) {
        extraRows.push({ id, seq: Math.floor(maxSeq()) + 1, role, content, blocksJson });
        return id;
      }
      const seqRow = activeProjectDb
        ?.query<{ max: number }>('SELECT COALESCE(MAX(seq), 0) AS max FROM messages WHERE session_id = ?', sessionId)?.[0];
      activeProjectDb?.run(
        'INSERT INTO messages (id, session_id, role, content, blocks_json, tokens, ts, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        id,
        sessionId,
        role,
        content,
        blocksJson,
        content.length,
        Date.now(),
        (seqRow?.max ?? 0) + 1,
      );
      return id;
    };

    /** B7 §3.7: browser card block; a stable blockId per task lets the client update one card in place. */
    const sendBrowserDelta = (card: Record<string, unknown>): void => {
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.send(
        JSON.stringify(
          this.makeEnvelope('chat.delta', {
            sessionId,
            messageId: assistantMessageId,
            blockId: `browser-${String(card.taskId)}`,
            blockType: 'browser',
            delta: JSON.stringify(card),
            done: false,
          }),
        ),
      );
    };

    let full = '';
    let completed = false;
    let usedProvider = 'local';
    let usedModel = 'echo';
    let streamFailed = false;
    let streamError: { code: string; message: string } | undefined;
    let stopReason: LoopStopReason = 'completed';
    let recordedRequests = 0;
    /** Provider-reported totals over every request of the turn; `requests` counts the ones that reported. */
    const turnUsage = { promptTokens: 0, completionTokens: 0, costUsd: 0, requests: 0 };
    let pauseReason: LoopPauseReason | null = null;
    /** Last assistant row persisted in this turn; browser cards attach to it. */
    let lastAssistantRowId: string | undefined;
    const browserCards = new Map<string, { taskId: string; domain: string; url: string; title: string; status: string; mode: string; pages: number; reason?: string; message?: string }>();
    const openedBrowserTasks: Array<{ taskId: string; serverId: string }> = [];
    let currentCallId: string | undefined;

    /** In-turn event sink threaded to tool handlers (B7 §3.1/§3.3/§3.7). */
    const notify = (event: ToolCallEvent): void => {
      if (event.type === 'approval_wait') {
        sendChatStatus(event.state === 'waiting' ? 'waiting_approval' : 'tool_running', currentCallId);
        return;
      }
      if (event.type === 'owner_wait') {
        // B8 §6.3: owner time in the browser; never counted by the guards.
        sendChatStatus(event.state === 'waiting' ? 'waiting_owner' : 'tool_running', currentCallId);
        return;
      }
      const prev = browserCards.get(event.taskId);
      const card = {
        taskId: event.taskId,
        domain: event.domain || prev?.domain || '',
        url: event.url ?? prev?.url ?? '',
        title: event.title ?? prev?.title ?? '',
        status: event.status,
        mode: event.mode,
        pages: event.pages ?? prev?.pages ?? 0,
        ...(event.reason ? { reason: event.reason } : {}),
        ...(event.message ? { message: event.message } : {}),
      };
      browserCards.set(event.taskId, card);
      sendBrowserDelta(card);
    };

    // B8: owner-side browser changes (mode, page) reach this turn's card.
    this.turnNotifiers.set(sessionId, notify);

    /** `browser` field of a tool delta for browser tools (B7 §3.7). */
    const browserInfo = (tool: string, args: Record<string, unknown>, result?: unknown): Record<string, unknown> | undefined => {
      if (!tool.startsWith('browser_')) return undefined;
      const resultTaskId = result && typeof result === 'object' ? (result as { taskId?: unknown }).taskId : undefined;
      const taskId = typeof args.taskId === 'string' ? args.taskId : typeof resultTaskId === 'string' ? resultTaskId : undefined;
      if (!taskId) return undefined;
      const task = this.browserTaskStore?.get(taskId);
      const card = browserCards.get(taskId);
      const url = card?.url || task?.lastSnapshot?.url || '';
      const title = card?.title || task?.lastSnapshot?.title || '';
      return {
        taskId,
        domain: task?.domains[0] ?? card?.domain ?? '',
        ...(url ? { url } : {}),
        ...(title ? { title } : {}),
      };
    };

    if (this.router) {
      const group = this.chatModelGroup(agentId, route);
      const loopConfig = parseAgentLoopConfig(this.agentConfig(agentId), this.turnContextWindow(group));
      const resolvedTools = await this.resolveChatTools(agentId);
      // R4: a scheduled turn never gets tools that need the owner's screen.
      const toolLoop = headless ? withoutInteractiveTools(resolvedTools) : resolvedTools;
      // DR2 skip semantics: an agent without granted tools runs the identical
      // tool-free stream as before (no `tools` body parameter is ever sent).
      let toolsActive = toolLoop.tools.length > 0;
      // R2: connected-server tools loaded by `tool_search` earlier in this session stay loaded.
      const loadedKeys = loadedToolKeys(toolLoop.deferred.size > 0
        ? (activeProjectDb?.query<{ blocks_json: string }>(
          `SELECT blocks_json FROM messages WHERE session_id = ? AND role = 'tool' AND blocks_json LIKE ?`, sessionId, `%"${LOADED_TOOLS_FIELD}"%`,
        ) ?? []).map((r) => r.blocks_json)
        : []);
      /** Full text of results cut in this turn, when there is no project database to hold them. */
      const cutResults = new Map<string, { content: string; source: string | null }>();
      let hasCutResults = false;
      try {
        hasCutResults = (activeProjectDb?.query<{ n: number }>('SELECT COUNT(*) AS n FROM session_tool_results WHERE session_id = ?', sessionId)[0]?.n ?? 0) > 0;
      } catch { /* a database without the table: nothing was cut before */ }
      const isOffered = (wire: string): boolean => {
        const d = toolLoop.index.get(wire);
        if (d?.serverId === LOOP_SERVER_ID && d.tool === READ_RESULT_NAME) return hasCutResults;
        if (!toolLoop.deferred.has(wire)) return true;
        return d !== undefined && loadedKeys.has(toolKey(d));
      };
      /** Keep the whole text of a cut result for `read_result`. */
      const storeCutResult = (callId: string, tool: string, content: string, source: string | null): void => {
        hasCutResults = true;
        cutResults.set(callId, { content, source });
        try {
          activeProjectDb?.run(
            'INSERT OR REPLACE INTO session_tool_results (call_id, session_id, tool, content, source, created_at) VALUES (?, ?, ?, ?, ?, ?)',
            callId, sessionId, tool, content, source, Date.now(),
          );
        } catch (error) {
          logEvent({ level: 'warn', msg: 'chat.tool_result.store_failed', sessionId, callId, error: error instanceof Error ? error.message : String(error) });
        }
      };
      const loadCutResult = (callId: string): { content: string; source: string | null } | undefined => {
        const inTurn = cutResults.get(callId);
        if (inTurn) return inTurn;
        try {
          return activeProjectDb?.query<{ content: string; source: string | null }>(
            'SELECT content, source FROM session_tool_results WHERE session_id = ? AND call_id = ?', sessionId, callId,
          )[0];
        } catch { return undefined; }
      };
      /** Definitions sent with a request: built-ins, loop tools and the loaded connected tools. */
      const offeredTools = (): OpenAIToolDefinition[] => toolLoop.tools.filter((t) => isOffered(t.function.name));
      // Replayed tool calls must use valid wire names: map legacy
      // `<serverId>.<tool>` names to current ones, else sanitize them.
      mapToolCallName = (name) => resolveToolCallName(toolLoop.index, name)?.wireName ?? sanitizeWireName(name);
      // U2: an explicit per-turn budget row (budgets.tokens_turn, scope agent)
      // takes precedence over the agent's config default. Guard construction
      // stays fail-closed on the config value when no row exists.
      const budgetTurnRows = this.globalDb?.query<{ limit_value: number }>(
        `SELECT limit_value FROM budgets WHERE kind = 'tokens_turn' AND scope = 'agent' AND scope_id = ? LIMIT 1`,
        agentId,
      );
      const turnTokenBudget = effectiveTurnTokenBudget(loopConfig.tokenBudget, budgetTurnRows);
      const guards = new LoopGuards(turnTokenBudget, loopConfig.maxSteps);
      /** R6: sources of untrusted output seen in this turn (also stored on the tool rows). */
      const turnUntrusted = new Set<string>();
      const faults = new TurnFaults();

      // Head (R2): persona, operating contract (§3.5.3), the `<skills>` listing and the
      // session's frozen `<memory>` block. It changes only when the owner changes the agent.
      const listing = toolLoop.skills.length > 0 ? skillsListing(toolLoop.skills, loopConfig.contextWindowTokens).text : '';
      let memory = '';
      if ([...toolLoop.index.values()].some((d) => d.tool === 'memory_search')) {
        const frozen = contextEntries().find((e) => e.kind === 'memory');
        if (frozen) {
          memory = frozen.content;
        } else {
          // Taken once per session, stored even when empty: later saves never move the prefix.
          try { memory = memoryBlock(this.notesForProject(activeProjectId).listNotes()); } catch { memory = ''; }
          addContext('memory', memory, undefined, 0);
        }
      }
      // R3: names the owner's apps this agent has no tools for (Settings › Connections).
      const connections = connectionHint(toolLoop.index.values());
      const buildHead = (withSkills: boolean): ChatMessage[] => [
        this.projectContextMessage(),
        ...(instructions ? [{ role: 'system' as const, content: instructions }] : []),
        ...(toolLoop.tools.length > 0 ? [{ role: 'system' as const, content: TOOL_OPERATING_CONTRACT }] : []),
        ...(headless ? [{ role: 'system' as const, content: headless.note }] : []),
        ...(connections ? [{ role: 'system' as const, content: connections }] : []),
        ...(withSkills && listing ? [{ role: 'system' as const, content: listing }] : []),
        ...(memory ? [{ role: 'system' as const, content: memory }] : []),
      ];
      headMessages = buildHead(toolsActive);

      // Environment block: stored once, and again only when a value changes or a compaction
      // removed the block from what the model sees.
      const serving = this.servingCandidate(group);
      const ensureEnvironment = (afterSeq: number): void => {
        const env: EnvironmentValues = currentEnvironment({ model: serving ? `${serving.provider}/${serving.model}` : group.id });
        const covers = latestCompaction(activeProjectDb, sessionId)?.coversThroughSeq ?? 0;
        const visible = contextEntries()
          .filter((e) => e.kind === 'env' && e.afterSeq >= covers)
          .sort((a, b) => a.afterSeq - b.afterSeq || a.id - b.id)
          .at(-1);
        if (visible && sameEnvironment(env, visible.meta as Partial<EnvironmentValues> | null)) return;
        addContext('env', environmentNote(env, visible !== undefined), { ...env }, afterSeq);
      };
      ensureEnvironment(turnStartSeq);
      if (injectedNote) {
        // A bare Continue is not an owner message: the model receives a stored note instead.
        addContext('note', content);
      } else {
        const forced = (forcedSkill ?? content.match(/^\s*\/skill\s+(\S+)/)?.[1] ?? '').replace(/["<>\s]/g, '').slice(0, 80);
        if (forced && this.skillManager) {
          const enabled = this.skillManager.listSkills({ enabledOnly: true });
          const hit = enabled.find((k) => k.name.toLowerCase() === forced.toLowerCase());
          const body = hit ? this.skillManager.loadSkillBody(hit.id) : null;
          logEvent({ level: 'info', msg: 'chat.skill.forced', sessionId, skill: forced, found: Boolean(hit && body) });
          addContext(
            'skill',
            hit && body
              ? forcedSkillNote(hit.name, skillBodyText(body))
              : `${RUNTIME_NOTE_PREFIX} The owner asked for the skill "${forced}", but no enabled skill has that name. Enabled skills: ${enabled.map((k) => k.name).sort().join(', ') || 'none'}. Tell the owner; do not guess what the skill would have said.`,
            { name: forced },
            turnStartSeq,
          );
        }
      }

      // Compaction (R2): one saved summary per session, written when the prompt reaches
      // `window − max(15%, 16k)`. The size is the provider's last reported prompt plus an
      // estimate of what was appended since; without a report it is all estimate.
      const triggerTokens = compactionTriggerTokens(loopConfig.contextWindowTokens);
      // The kept tail: a fifth of the window, never more than half of the trigger.
      const tailBudget = Math.min(
        Math.max(COMPACTION_TAIL_MIN_TOKENS, Math.floor(loopConfig.contextWindowTokens * COMPACTION_TAIL_SHARE)),
        Math.floor(triggerTokens / 2),
      );
      const usedTokens = (request: ChatMessage[]): number => {
        const known = this.sessionPromptUsage.get(sessionId);
        return known && known.messageCount <= request.length
          ? known.promptTokens + estimateTokens(request.slice(known.messageCount))
          : estimateTokens(request) + estimateToolTokens(toolsActive ? offeredTools() : undefined);
      };
      /** Set when a compaction did not help or its request failed: not tried again at the threshold this turn. */
      let compactionSpent = false;
      let overflowRetried = false;
      let requestIndex = 0;
      /** `nothing`: no older rows to fold yet. `failed`: the summary request gave no summary. */
      const compactNow = async (reason: 'threshold' | 'overflow'): Promise<'saved' | 'nothing' | 'failed'> => {
        if (!activeProjectDb || signal?.aborted) return 'failed';
        const previous = latestCompaction(activeProjectDb, sessionId);
        // The provider's real limit is below the window the runtime assumed: keep a quarter of
        // what was sent instead of the usual tail.
        const keep = reason === 'overflow' ? Math.min(tailBudget, Math.floor(estimateTokens(messages) / 4)) : tailBudget;
        const plan = planAutoCompaction(historyRowsAfter(activeProjectDb, sessionId, previous?.coversThroughSeq ?? 0), keep);
        if (!plan) return 'nothing';
        try {
          const saved = await this.compactSession({
            db: activeProjectDb, sessionId, agentId, group, projectId: activeProjectId ?? '', turnId: userMessageId,
            previous, plan, trigger: 'auto', signal, round: requestIndex++,
            onRequest: (promptTokens, completionTokens) => guards.recordRequest(promptTokens, completionTokens, false),
          });
          if (!saved) return 'failed';
          logEvent({ level: 'info', msg: 'chat.compaction.saved', sessionId, reason, coversThroughSeq: saved.coversThroughSeq, summarizedMessages: plan.covered.length, prunedThroughSeq: saved.prunedThroughSeq });
          ensureEnvironment(saved.coversThroughSeq);
          return 'saved';
        } catch (error) {
          // Best effort: the request is sent as it is; a provider overflow gets one more attempt.
          logEvent({ level: 'warn', msg: 'chat.compaction.failed', sessionId, reason, error: error instanceof Error ? error.message : String(error) });
          return 'failed';
        }
      };
      let round = 0;
      // DR5: continuation model requests pin the candidate that produced the
      // tool call instead of restarting selection from the group head.
      let pinned: { provider: string; model: string } | undefined;
      let roundFull = '';

      /** Messages of the last traced request: the next trace row stores only what follows them. */
      let tracedCount = -1;
      /** One provider request; streamed text reaches the owner only when `emit`. */
      const streamOnce = async (reqMessages: ChatMessage[], withTools: boolean, emit: boolean, countsTowardCeiling = true, purpose: 'chat' | 'summary' | 'compaction' = 'chat') => {
        const requestStarted = Date.now();
        let requestProvider = usedProvider;
        let requestModel = usedModel;
        let selected = false;
        let text = '';
        let done = false;
        let calls: AssistantToolCall[] = [];
        let finishReason: string | null = null;
        let usage: { promptTokens: number; completionTokens: number; cachedTokens?: number; reasoningTokens?: number; costUsd?: number } | undefined;
        let failure: string | null = null;
        try {
          for await (const event of this.router!.streamWithFallback(group, reqMessages, {
            signal,
            resolveApiKey: provider => this.mcpManager?.getSecret(`${provider}_api_key`) ?? resolveApiKey(provider, this.globalDb),
            onCandidateUsed: (candidate) => {
              requestProvider = candidate.provider;
              requestModel = candidate.model;
              selected = true;
              if (!emit) return;
              usedProvider = candidate.provider;
              usedModel = candidate.model;
            },
            pinCandidate: pinned,
            tools: withTools ? offeredTools() : undefined,
          })) {
            if (event.type === 'text') {
              text += event.delta;
              if (emit) {
                roundFull += event.delta;
                full += event.delta;
                sendDelta(event.delta, false);
              }
            } else if (event.type === 'complete') {
              done = true;
              calls = event.toolCalls;
              finishReason = event.finishReason ?? null;
              if (event.usage) usage = event.usage;
            }
          }
        } catch (error) {
          failure = error instanceof Error ? error.message : String(error);
          throw error;
        } finally {
          // Trace (R2): what this request added to the transcript, and what came back.
          const lastUser = reqMessages.map((m) => m.role).lastIndexOf('user');
          const from = tracedCount >= 0 && tracedCount <= reqMessages.length ? tracedCount : Math.max(0, lastUser);
          tracedCount = reqMessages.length;
          recordTrace(activeProjectDb, {
            sessionId, turnId: userMessageId, round, kind: 'model',
            name: selected ? `${requestProvider}/${requestModel}` : group.id,
            callId: null,
            input: { purpose, messageCount: reqMessages.length, from, appended: reqMessages.slice(from), tools: withTools ? offeredTools().map((t) => t.function.name) : [] },
            output: { text, toolCalls: calls, finishReason },
            tokensIn: usage?.promptTokens ?? 0, tokensOut: usage?.completionTokens ?? 0, tokensCached: usage?.cachedTokens ?? 0,
            latencyMs: Date.now() - requestStarted, ok: done, error: done ? null : failure ?? (signal?.aborted ? 'cancelled' : 'incomplete'),
          });
          const callChars = calls.reduce((n, c) => n + c.name.length + c.arguments.length, 0);
          guards.recordRequest(estimateTokens(reqMessages), Math.ceil((text.length + callChars) / 4), countsTowardCeiling);
          if (done && usage && usage.promptTokens > 0 && purpose !== 'compaction') {
            if (this.sessionPromptUsage.size > 500) this.sessionPromptUsage.delete(this.sessionPromptUsage.keys().next().value!);
            this.sessionPromptUsage.set(sessionId, { promptTokens: usage.promptTokens, messageCount: reqMessages.length });
          }
          if (usage) {
            turnUsage.promptTokens += usage.promptTokens;
            turnUsage.completionTokens += usage.completionTokens;
            turnUsage.costUsd += usage.costUsd ?? 0;
            turnUsage.requests++;
          }
          // One ledger row per actual request, including final answers, summaries,
          // compaction and interrupted streams. Never add a second turn estimate.
          if (selected && this.usageManager) {
            this.usageManager.recordEvent({
              ts: Date.now(), projectId: activeProjectId ?? '', agentId, sessionId, turnId: userMessageId,
              round: requestIndex++, routeKind: 'api_provider', provider: requestProvider, model: requestModel,
              purpose: purpose === 'chat' && calls.length > 0 ? 'tool_round' : purpose,
              tokensIn: usage?.promptTokens ?? estimateTokens(reqMessages),
              tokensOut: usage?.completionTokens ?? Math.ceil((text.length + callChars) / 4),
              tokensCached: usage?.cachedTokens ?? 0, tokensReasoning: usage?.reasoningTokens ?? 0,
              estimated: usage ? 0 : 1, costUsdMicros: Math.round((usage?.costUsd ?? 0) * 1_000_000),
              free: (usage?.costUsd ?? 0) === 0 && (requestProvider === 'opencode' || requestProvider === 'kilo' || requestModel.includes(':free')) ? 1 : 0,
              latencyMs: Date.now() - requestStarted, ok: done ? 1 : 0,
              stopReason: done ? 'completed' : signal?.aborted ? 'stopped' : 'error',
            });
            recordedRequests++;
          }
        }
        return { text, done, calls, usage, finishReason };
      };

      toolLoop: while (true) {
        const guard = guards.beforeRequest();
        if (guard) { pauseReason = guard; break; }
        messages = assemble();
        if (!compactionSpent && usedTokens(messages) >= triggerTokens) {
          const outcome = await compactNow('threshold');
          if (outcome === 'saved') messages = assemble();
          // Still over (the head or the kept tail alone fills the window), or no summary: once per turn.
          if (outcome === 'failed' || (outcome === 'saved' && usedTokens(messages) >= triggerTokens)) compactionSpent = true;
        }
        if (signal?.aborted) {
          completed = true;
          streamFailed = true;
          streamError = { code: 'CHAT_CANCELLED', message: 'Response cancelled. Retry when connected.' };
          break;
        }
        round++;
        roundFull = '';
        let roundCompleted = false;
        let roundToolCalls: AssistantToolCall[] = [];
        let roundCutOff = false;
        try {
          const result = await streamOnce(messages, toolsActive, true);
          roundCompleted = result.done;
          roundToolCalls = result.calls;
          roundCutOff = result.finishReason === 'length' && result.calls.length > 0;
          if (!roundCompleted) {
            // streamWithFallback throws on non-completion; reaching here means a
            // clean return without a terminal event. Fail explicitly — never
            // echo the user's message as an assistant answer.
            completed = true;
            streamFailed = true;
            streamError = full
              ? { code: 'STREAM_INTERRUPTED', message: 'Response interrupted. Partial text was kept. Retry to continue.' }
              : { code: 'MODEL_UNAVAILABLE', message: 'No model route is available. Check provider settings and retry.' };
            if (roundFull) lastAssistantRowId = insertTurnMessage('assistant', roundFull, '[]');
            break;
          }
        } catch (error) {
          const timedOut = error instanceof Error && error.name === 'TimeoutError';
          const aborted = signal?.aborted || timedOut;
          // The provider refused the request as too long for the model: compact once and send
          // it again. Checked before the tool-free retry, which answers the same status codes.
          if (!aborted && !roundFull && !overflowRetried && contextOverflowed(error)) {
            overflowRetried = true;
            logEvent({ level: 'warn', msg: 'chat.context_overflow', sessionId, round });
            if (await compactNow('overflow') === 'saved') { round--; continue; }
          }
          // First tool-bearing request was refused as a request (HTTP 400/404/422) before
          // streaming anything: retry once tool-free, so providers without function calling
          // stay usable. A rate limit, timeout or outage is not a reason to drop the tools:
          // the turn would continue with a model that believes it has none.
          if (round === 1 && toolsActive && !aborted && !roundFull && requestWasRejected(error)) {
            toolsActive = false;
            headMessages = buildHead(false);
            continue;
          }
          if (!(aborted || error instanceof AllCandidatesFailedError || error instanceof ProviderError || error instanceof ProviderKeyMissingError)) {
            throw error;
          }
          completed = true;
          streamFailed = true;
          streamError = timedOut
            ? { code: 'MODEL_TIMEOUT', message: full ? 'Model request timed out. Partial text was kept. Retry to continue.' : 'Model request timed out. Retry to continue.' }
            : signal?.aborted
            ? { code: 'CHAT_CANCELLED', message: 'Response cancelled. Retry when connected.' }
            : full ? { code: 'STREAM_INTERRUPTED', message: 'Response interrupted. Partial text was kept. Retry to continue.' }
            : { code: 'MODEL_UNAVAILABLE', message: modelUnavailableMessage(error) };
          // Partial output is preserved verbatim; an interrupted round never
          // carries un-validated tool calls into the transcript.
          if (roundFull) lastAssistantRowId = insertTurnMessage('assistant', roundFull, '[]');
          break;
        }

        if (roundCutOff) {
          // The response hit the output limit while calling tools: the calls are incomplete or
          // may be, so none runs. The prose is kept; the model is told to send the call again.
          logEvent({ level: 'warn', msg: 'chat.loop.output_cutoff', sessionId, round, calls: roundToolCalls.length, cutoffs: faults.cutoffs + 1 });
          if (roundFull) {
            lastAssistantRowId = insertTurnMessage('assistant', roundFull, '[]');
          }
          if (faults.recordCutoff()) {
            completed = true;
            streamFailed = true;
            streamError = {
              code: 'OUTPUT_LIMIT',
              message: `The model's reply was cut off at its output limit ${OUTPUT_CUTOFF_LIMIT} times in a row before a tool call was complete. Ask for smaller steps, or switch to a model with a larger output limit.`,
            };
            break;
          }
          addContext('note', OUTPUT_CUTOFF_NOTE);
          if (usedProvider !== 'local') pinned = { provider: usedProvider, model: usedModel };
          continue;
        }

        // Persist the assistant round row: a tool-bearing round persists even
        // with empty prose so the transcript anatomy stays complete.
        const roundToolCallBlocks = roundToolCalls.map((b) => ({ type: 'tool_call' as const, callId: b.callId, name: b.name, arguments: b.arguments }));
        if (roundToolCallBlocks.length === 0) {
          // §3.4: a response without tool calls ends the turn (`completed`).
          if (roundFull) lastAssistantRowId = insertTurnMessage('assistant', roundFull, '[]');
          completed = true;
          break;
        }
        lastAssistantRowId = insertTurnMessage('assistant', roundFull, JSON.stringify(roundToolCallBlocks));

        if (usedProvider !== 'local') pinned = { provider: usedProvider, model: usedModel };

        // Execute each tool call and feed exactly one tool result back per call.
        const answered = new Set<string>();
        /** The one result of a call: stored, and read back into the next request. */
        const pushToolResult = (callId: string, content: string, block: Record<string, unknown>): void => {
          answered.add(callId);
          insertTurnMessage('tool', content, JSON.stringify([{ type: 'tool_result', callId, ...block }]));
          const requested = roundToolCalls.find((c) => c.callId === callId);
          recordTrace(activeProjectDb, {
            sessionId, turnId: userMessageId, round, kind: 'tool', name: String(block.toolName ?? requested?.name ?? ''), callId,
            input: { name: requested?.name ?? null, arguments: requested?.arguments ?? null },
            output: { content, preview: block.preview ?? null },
            tokensIn: 0, tokensOut: 0, tokensCached: 0,
            latencyMs: typeof block.durationMs === 'number' ? block.durationMs : 0, ok: block.ok === true,
            error: block.ok === true ? null : String(block.preview ?? 'error'),
          });
        };
        let malformedCalls = 0;
        let lastFault = '';
        try {
        for (const call of roundToolCalls) {
          currentCallId = call.callId;
          if (pauseReason) {
            // A guard paused the turn mid-round: remaining calls get a
            // structured result (never executed) so the transcript stays valid.
            const pausedName = resolveToolCallName(toolLoop.index, call.name)?.descriptor.tool ?? call.name;
            pushToolResult(call.callId, JSON.stringify({ error: 'TURN_PAUSED', message: 'The turn was paused before this call ran. It did not run.' }), { toolName: pausedName, ok: false, durationMs: 0, preview: 'TURN_PAUSED' });
            sendToolDelta({ callId: call.callId, name: pausedName, status: 'error', result: 'Turn paused' });
            continue;
          }
          sendChatStatus('tool_running', call.callId);
          // Lenient name resolution: models often call the bare or prefixed name.
          const resolvedCall = resolveToolCallName(toolLoop.index, call.name);
          const descriptor = resolvedCall?.descriptor;
          if (!descriptor) {
            // Name the fault, echo the call and list the tools that exist so the model can correct it.
            malformedCalls++;
            lastFault = `unknown tool "${call.name.slice(0, 60)}"`;
            pushToolResult(call.callId, unknownToolResult(call.name, call.arguments, [...toolLoop.index.keys()].filter(isOffered)), { toolName: call.name, ok: false, durationMs: 0, preview: 'UNKNOWN_TOOL' });
            sendToolDelta({ callId: call.callId, name: call.name, status: 'error', result: 'Tool not available' });
            continue;
          }
          const serverName = toolLoop.serverNames.get(descriptor.serverId);
          if (!isOffered(resolvedCall.wireName)) {
            // A connected-server tool the model has not loaded: it has not seen the schema.
            malformedCalls++;
            lastFault = `${resolvedCall.wireName} not loaded`;
            pushToolResult(call.callId, JSON.stringify(descriptor.serverId === LOOP_SERVER_ID
              ? { error: 'RESULT_NOT_FOUND', message: 'No tool result of this chat was cut, so there is nothing more to read.' }
              : {
                error: 'TOOL_NOT_LOADED',
                message: `${resolvedCall.wireName} belongs to a connected server and is not loaded. Call ${TOOL_SEARCH_NAME} with what you need; matching tools become callable from your next reply.`,
              }), { toolName: descriptor.tool, ok: false, durationMs: 0, preview: 'TOOL_NOT_LOADED' });
            sendToolDelta({ callId: call.callId, name: descriptor.tool, ...(serverName ? { serverName } : {}), status: 'error', result: 'Tool not loaded' });
            continue;
          }
          const repaired = repairToolArguments(call.arguments, descriptor.inputSchema);
          const repairs = repaired.ok ? [...repaired.repairs] : [];
          if (resolvedCall && resolvedCall.wireName !== call.name.trim()) repairs.unshift(`name: "${call.name.slice(0, 80)}" read as "${resolvedCall.wireName}"`);
          if (repairs.length > 0) {
            // Every lossless repair is logged (names of the repaired fields, never their values).
            logEvent({ level: 'info', msg: 'chat.tool_call.repaired', sessionId, tool: descriptor.tool, callId: call.callId, repairs });
          }
          const argumentFault = repaired.ok ? validateToolArguments(repaired.args, descriptor.inputSchema) : repaired.fault;
          if (!repaired.ok || argumentFault) {
            const fault = argumentFault ?? 'arguments are invalid';
            malformedCalls++;
            lastFault = `${descriptor.tool}: ${fault}`;
            pushToolResult(call.callId, invalidArgumentsResult(descriptor.tool, fault, call.arguments, descriptor.inputSchema), { toolName: descriptor.tool, ok: false, durationMs: 0, preview: `INVALID_ARGUMENTS: ${fault}`.slice(0, 60) });
            sendToolDelta({ callId: call.callId, name: descriptor.tool, ...(serverName ? { serverName } : {}), status: 'error', result: `INVALID_ARGUMENTS: ${fault}`.slice(0, 60) });
            continue;
          }
          const parsedArgs = { args: repaired.args };
          if (descriptor.serverId === LOOP_SERVER_ID) {
            // The loop's own read-only tools: no gateway, no approval.
            sendToolDelta({ callId: call.callId, name: descriptor.tool, status: 'running' });
            let read: { ok: boolean; content: string; preview: string };
            if (descriptor.tool === TOOL_SEARCH_NAME) {
              const catalog = [...toolLoop.index].filter(([wire]) => toolLoop.deferred.has(wire));
              const wireOf = new Map(catalog.map(([wire, d]) => [toolKey(d), wire]));
              const hits = searchTools(catalog.map(([, d]) => d), String(parsedArgs.args.query ?? ''));
              for (const h of hits) loadedKeys.add(toolKey(h));
              read = {
                ok: true,
                preview: `${hits.length} tools`,
                content: JSON.stringify(hits.length > 0
                  ? {
                    loaded: hits.map((h) => ({ name: wireOf.get(toolKey(h)), server: h.serverName ?? h.serverId, description: (h.description ?? '').slice(0, 200) })),
                    message: 'These tools are callable from your next reply and stay loaded for this chat.',
                  }
                  : { loaded: [], message: 'No connected tool matches. Try other words, or the server name.' }),
              };
              pushToolResult(call.callId, read.content, { toolName: descriptor.tool, ok: true, durationMs: 0, preview: read.preview, [LOADED_TOOLS_FIELD]: hits.map(toolKey) });
            } else if (descriptor.tool === READ_RESULT_NAME) {
              const wanted = String(parsedArgs.args.callId ?? '').trim();
              const stored = wanted ? loadCutResult(wanted) : undefined;
              const offset = typeof parsedArgs.args.offset === 'number' ? parsedArgs.args.offset : 0;
              if (!stored) {
                read = { ok: false, preview: 'RESULT_NOT_FOUND', content: JSON.stringify({ error: 'RESULT_NOT_FOUND', message: `No cut result has the callId "${wanted.slice(0, 80)}" in this chat. Use the callId from the cut notice.` }) };
              } else {
                const chunk = readResultChunk(stored.content, wanted, offset);
                read = { ok: true, preview: `from ${Math.max(0, Math.floor(offset))}`, content: stored.source ? labelUntrusted(chunk, stored.source, untrustedNonce()) : chunk };
              }
              pushToolResult(call.callId, read.content, { toolName: descriptor.tool, ok: read.ok, durationMs: 0, preview: read.preview });
            } else {
              read = this.readSkill(agentId, parsedArgs.args.name);
              pushToolResult(call.callId, read.content, { toolName: descriptor.tool, ok: read.ok, durationMs: 0, preview: read.preview });
            }
            sendToolDelta({ callId: call.callId, name: descriptor.tool, status: read.ok ? 'done' : 'error', durationMs: 0, arguments: parsedArgs.args, result: read.preview, detail: read.content.slice(0, 2_000) });
            sendChatStatus('tool_done', call.callId);
            pauseReason = guards.recordStep({ tool: descriptor.tool, args: JSON.stringify(parsedArgs.args), result: read.content, ok: read.ok });
            continue;
          }
          const runningBrowser = browserInfo(descriptor.tool, parsedArgs.args);
          sendToolDelta({
            callId: call.callId,
            name: descriptor.tool,
            ...(serverName ? { serverName } : {}),
            status: 'running',
            ...(runningBrowser ? { browser: runningBrowser } : {}),
          });
          const startedAt = Date.now();
          const isSideEffect = this.toolGateway?.toolRegistration(descriptor.serverId, descriptor.tool)?.sideEffecting ?? true;
          const callOpts = {
            signal,
            purpose: 'chat' as const,
            sessionId,
            notify,
            // Only calls that can block on the owner (open; commit/scope asks
            // raised by act/navigate) get the long deadline; the approval expiry
            // and the turn's abort signal bound that wait.
            ...(OWNER_WAIT_TOOLS.has(descriptor.tool) ? { timeoutMs: 35 * 60_000 } : {}),
          };
          // §3.2: a decided task-scoped approval covers this call (M47).
          const scopedApprovalId = isSideEffect
            ? this.toolGateway?.scopedApprovalFor(descriptor.serverId, descriptor.tool, parsedArgs.args, { agentId, sessionId }) ?? null
            : null;
          // G3: kind-scoped tools (git push/merge/PR/sync) build their own ask, or refuse
          // a call that cannot succeed before the owner is bothered.
          const preparedAsk = isSideEffect && !scopedApprovalId && this.approvalManager
            ? await this.toolGateway?.prepareApproval(descriptor.serverId, descriptor.tool, parsedArgs.args, {
              agentId, sessionId, agentName: this.agentDisplayName(agentId), signal,
              // R6: a self-setup ask warns when external content is already in this chat.
              ...(isSetupKind(this.toolGateway?.toolRegistration(descriptor.serverId, descriptor.tool)?.approvalKind)
                ? { untrustedSources: this.untrustedSourcesIn(activeProjectDb, sessionId, turnUntrusted) }
                : {}),
            }) ?? null
            : null;
          let mcpResult;
          if (isSideEffect && !this.approvalManager) {
            // Fail closed: no approval authority means no side-effecting execution.
            mcpResult = { ok: false, status: 'error' as const, error: 'APPROVAL_UNAVAILABLE' };
          } else if (preparedAsk && 'error' in preparedAsk) {
            mcpResult = { ok: false, status: 'error' as const, error: preparedAsk.error };
          } else if (isSideEffect && scopedApprovalId) {
            mcpResult = await this.toolGateway!.callTool(agentId, descriptor.serverId, descriptor.tool, parsedArgs.args, {
              ...callOpts,
              approvalId: scopedApprovalId,
            });
          } else if (isSideEffect && headless && preparedAsk && isSetupKind(preparedAsk.kind)) {
            // R6: self-setup is never approved from a notification; an unattended run cannot change setup.
            headless.onApproval?.(true);
            mcpResult = { ok: false, status: 'error' as const, error: 'UNATTENDED_DENIED' };
          } else if (isSideEffect && headless?.approvalWindowMs === 0) {
            // R4 unattended run, "always deny": the change is refused without asking anyone.
            headless.onApproval?.(true);
            mcpResult = { ok: false, status: 'error' as const, error: 'UNATTENDED_DENIED' };
          } else if (isSideEffect) {
            // DR4-lite (M1): request the owner decision; the approval record's
            // own expiry bounds the wait. Denied/expired calls never execute.
            // R4: in a scheduled run the ask reaches the owner as a notification and expires
            // after the schedule's window: nobody answering means denied.
            sendChatStatus('waiting_approval', call.callId);
            const argsEcho = call.arguments.slice(0, TOOL_ARGS_ECHO_CAP);
            const approval = this.requestApproval({
              ...(headless ? { expiresAt: Date.now() + headless.approvalWindowMs } : {}),
              // The approval manager keys records by caller-supplied id; the
              // owner's decision must come back to this exact call.
              approvalId: randomUUID(),
              ...(preparedAsk
                ? { kind: preparedAsk.kind, toolName: preparedAsk.toolName, summary: preparedAsk.summary, payload: preparedAsk.payload, ...(preparedAsk.policy ? { policy: preparedAsk.policy } : {}) }
                : { kind: 'tool_call', toolName: descriptor.tool, summary: `Run ${descriptor.tool}`, payload: { arguments: argsEcho, tool: descriptor.tool } }),
              agentId,
              sessionId,
              notify: true,
            });
            const decision = await waitForApprovalDecision(this.approvalManager!, approval.approvalId, approval.expiresAt, signal);
            headless?.onApproval?.(decision !== 'approved' || signal?.aborted === true);
            if (decision === 'expired') {
              // Tell every client (the supervisor clears the notification, Asks drops the card).
              const expired = this.approvalManager?.get(approval.approvalId);
              if (expired) this.broadcastFrame('approval.expired', expired);
            }
            if (decision !== 'approved' || signal?.aborted) {
              mcpResult = { ok: false, status: 'error' as const, error: decision === 'expired' ? 'APPROVAL_EXPIRED' : 'APPROVAL_DENIED' };
            } else {
              sendChatStatus('tool_running', call.callId);
              mcpResult = await this.toolGateway!.callTool(agentId, descriptor.serverId, descriptor.tool, parsedArgs.args, {
                ...callOpts,
                approvalId: approval.approvalId,
              });
            }
          } else {
            mcpResult = await this.toolGateway!.callTool(agentId, descriptor.serverId, descriptor.tool, parsedArgs.args, callOpts);
          }
          // Cancellation reaches tool execution: the turn ends as `stopped`
          // (never the echo fallback), and every requested call in this round
          // gets a structured result so the persisted transcript stays valid.
          if (signal?.aborted) {
            // The `finally` below records a CANCELLED result for this and every later call.
            completed = true;
            streamFailed = true;
            streamError = { code: 'CHAT_CANCELLED', message: 'Response cancelled. Retry when connected.' };
            break toolLoop;
          }
          const durationMs = Date.now() - startedAt;
          const resultBody = (mcpResult as { result?: unknown }).result;
          // Browser handlers report failures inside a successful MCP envelope.
          const handlerOk = !(resultBody && typeof resultBody === 'object' && (resultBody as { ok?: unknown }).ok === false);
          // Owner takeover is owner time, not agent failure or lack of progress.
          const ownerHolds = Boolean(resultBody && typeof resultBody === 'object'
            && ((resultBody as { status?: unknown }).status === 'waiting_owner' || (resultBody as { error?: unknown }).error === 'TAKEOVER_ACTIVE'));
          const shaped = toolResultContent(mcpResult, { callId: call.callId, tool: descriptor.tool });
          const stepOk = shaped.ok && handlerOk;
          if (descriptor.tool === 'browser_open') {
            const openedId = resultBody && typeof resultBody === 'object' ? (resultBody as { taskId?: unknown }).taskId : undefined;
            if (typeof openedId === 'string') openedBrowserTasks.push({ taskId: openedId, serverId: descriptor.serverId });
          }
          const snapshot = stepOk ? this.snapshotMetaOf(descriptor.tool, resultBody) : undefined;
          // R2: external output reaches the model labelled with the call's nonce; browser
          // results carry the label around their page text already.
          const trust = (mcpResult as { untrusted?: { source: string; nonce: string } }).untrusted;
          const labelled = trust && trust.source !== 'browser';
          let modelContent = labelled ? labelUntrusted(shaped.content, trust.source, trust.nonce) : shaped.content;
          if (shaped.full !== undefined && shaped.cut) {
            // Cut when produced (R2): the whole text is kept for `read_result`; the notice stays
            // outside the untrusted label.
            storeCutResult(call.callId, descriptor.tool, shaped.full, trust?.source ?? null);
            if (labelled && shaped.shown !== undefined && shaped.notice !== undefined) {
              const body = labelUntrusted(shaped.shown, trust.source, trust.nonce);
              modelContent = shaped.cut.from === 'head' ? `${body}\n${shaped.notice}` : `${shaped.notice}\n${body}`;
            }
          }
          if (trust) turnUntrusted.add(trust.source);
          // R6: a server or grant the owner just approved is usable in this turn: the agent's tools
          // are read again (new connected tools are found through tool_search).
          if (stepOk && isSelfSetupDescriptor(descriptor) && (descriptor.tool === 'mcp_add' || descriptor.tool === 'agent_request_tools')) {
            const fresh = await this.resolveChatTools(agentId);
            Object.assign(toolLoop, headless ? withoutInteractiveTools(fresh) : fresh);
            if (toolLoop.tools.length > 0) toolsActive = true;
          }
          pushToolResult(call.callId, modelContent, {
            toolName: descriptor.tool,
            // R6: remembered so a later self-setup ask in this chat can warn about it.
            ...(trust ? { untrusted: trust.source } : {}),
            ...(shaped.cut ? { cut: true } : {}),
            ok: stepOk,
            durationMs,
            preview: toolResultSummary(mcpResult),
            ...(snapshot ? { snapshot } : {}),
          });
          const doneBrowser = browserInfo(descriptor.tool, parsedArgs.args, resultBody);
          sendToolDelta({
            callId: call.callId,
            name: descriptor.tool,
            ...(serverName ? { serverName } : {}),
            status: stepOk ? 'done' : 'error',
            durationMs,
            arguments: parsedArgs.args,
            result: toolResultSummary(mcpResult),
            detail: shaped.content.slice(0, 2_000),
            ...(doneBrowser ? { browser: doneBrowser } : {}),
          });
          sendChatStatus('tool_done', call.callId);
          if (!ownerHolds) {
            pauseReason = guards.recordStep({
              tool: descriptor.tool,
              args: JSON.stringify(parsedArgs.args),
              // Fingerprint the raw result (ids included), not the model-facing text: two
              // snapshots of an unchanged page are still distinct observations.
              result: stableResultFingerprint(mcpResult, shaped.content),
              ok: stepOk,
            });
          }
        }
        } finally {
          // Every requested call gets exactly one result, however the round ended (owner stop,
          // an exception in a tool path): the persisted transcript stays valid and the model
          // later sees that the call was made and that its outcome is unknown.
          for (const openCall of roundToolCalls) {
            if (answered.has(openCall.callId)) continue;
            const toolName = resolveToolCallName(toolLoop.index, openCall.name)?.descriptor.tool ?? openCall.name;
            const cancelled = signal?.aborted === true;
            pushToolResult(openCall.callId, openCallResult(cancelled), { toolName, ok: false, durationMs: 0, preview: cancelled ? 'CANCELLED' : 'INTERRUPTED' });
          }
        }
        currentCallId = undefined;
        if (faults.recordRound(malformedCalls)) {
          logEvent({ level: 'warn', msg: 'chat.loop.malformed_limit', sessionId, round, lastFault });
          completed = true;
          streamFailed = true;
          streamError = {
            code: 'MALFORMED_TOOL_CALLS',
            message: `The model sent malformed tool calls ${MALFORMED_ROUND_LIMIT} times in a row (last: ${lastFault.slice(0, 160)}). The turn was ended. Retry, or switch to a model that handles tools better.`,
          };
          break;
        }
        if (pauseReason) break;
        // Notes for the model follow the round's results, so the request stays append-only.
        const nudge = guards.takeNudge();
        if (nudge) {
          logEvent({ level: 'info', msg: 'chat.loop.nudge', sessionId, round });
          addContext('note', nudge);
        }
        const stepWarning = guards.takeStepWarning();
        if (stepWarning) {
          logEvent({ level: 'info', msg: 'chat.loop.step_warning', sessionId, round, stepsLeft: guards.stepsLeft });
          addContext('note', stepWarning);
        }
      }

      if (pauseReason && !streamFailed) {
        if (signal?.aborted) {
          // Owner stop raced a guard: the turn is `stopped`, never echoed.
          completed = true;
          streamFailed = true;
          streamError = { code: 'CHAT_CANCELLED', message: 'Response cancelled. Retry when connected.' };
        } else {
          // §3.4 pause, not fail: one extra request WITHOUT tools for a summary.
          stopReason = pauseReason;
          roundFull = '';
          try {
            if (full && !full.endsWith('\n')) {
              full += '\n\n';
              sendDelta('\n\n', false);
            }
            // Stored like every other note, so the next turn's request still starts with this one.
            addContext('note', PAUSE_SUMMARY_PROMPT);
            messages = assemble();
            await streamOnce(messages, false, true, true, 'summary');
          } catch {
            /* the summary is best-effort; the pause itself stands */
          }
          if (roundFull) lastAssistantRowId = insertTurnMessage('assistant', roundFull, '[]');
          completed = true;
          if (signal?.aborted) {
            // Stopped during the summary request: report `stopped`, not paused.
            streamFailed = true;
            streamError = { code: 'CHAT_CANCELLED', message: 'Response cancelled. Retry when connected.' };
          }
        }
      }
      if (completed && full) sendDelta('', true);
    }

    // chat.cancel / disconnect: expire this turn's still-pending asks.
    if (signal?.aborted) this.expireTurnApprovals(sessionId);
    if (this.turnNotifiers.get(sessionId) === notify) this.turnNotifiers.delete(sessionId);
    // §3.5.4 cleanup: close browser tasks opened in this turn, except a task
    // the owner has taken over while the turn is paused.
    for (const opened of openedBrowserTasks) {
      const task = this.browserTaskStore?.get(opened.taskId);
      if (!task || task.status === 'closed') continue;
      if (pauseReason && task.mode !== 'AGENT') continue;
      try {
        if (task.status === 'pending') {
          // Never opened: expire the outstanding ask so a late approval cannot start it.
          const expired = this.approvalManager?.get(task.approvalId)?.status === 'pending'
            ? this.approvalManager.expire(task.approvalId, `turn-end-${task.approvalId}`)
            : undefined;
          if (expired) this.broadcast(JSON.stringify(this.makeEnvelope('approval.expired', expired)));
          task.status = 'closed';
          task.mode = 'CLOSED';
          this.browserTaskStore?.set(task);
          notify({ type: 'browser', taskId: task.taskId, domain: task.domains[0] ?? '', status: 'closed', mode: 'CLOSED' });
          continue;
        }
        await this.mcpManager?.callTool(opened.serverId, 'browser_close', { taskId: opened.taskId }, {
          agentId, sessionId, notify, timeoutMs: 5_000,
        });
      } catch {
        /* cleanup must never fail the turn */
      }
    }
    // §3.7: persist the final browser card state so history restores it.
    if (browserCards.size > 0 && lastAssistantRowId) {
      try {
        const row = activeProjectDb?.query<{ blocks_json: string }>('SELECT blocks_json FROM messages WHERE id = ?', lastAssistantRowId)[0];
        let blocks: unknown[] = [];
        try {
          const parsed: unknown = JSON.parse(row?.blocks_json || '[]');
          if (Array.isArray(parsed)) blocks = parsed;
        } catch { /* rewrite a malformed blob as a valid array */ }
        blocks = blocks.filter((b) => !(b && typeof b === 'object' && (b as { type?: unknown }).type === 'browser'));
        for (const card of browserCards.values()) blocks.push({ type: 'browser', ...card });
        activeProjectDb?.run('UPDATE messages SET blocks_json = ? WHERE id = ?', JSON.stringify(blocks), lastAssistantRowId);
      } catch { /* card persistence is best-effort */ }
    }

    if (!completed && this.router) {
      // With a configured Router every exit path sets `completed`; never echo
      // the owner's message as an assistant answer (e.g. after a stop).
      completed = true;
      streamFailed = true;
      streamError = signal?.aborted
        ? { code: 'CHAT_CANCELLED', message: 'Response cancelled. Retry when connected.' }
        : { code: 'MODEL_UNAVAILABLE', message: 'No model route is available. Check provider settings and retry.' };
    }
    if (!completed) {
      // Local mock generator (echo): no provider keys configured, every circuit
      // is open, or the providers are unreachable. UI always receives tokens.
      const chunks = this.chunkText(content);
      for (let i = 0; i < chunks.length; i++) {
        full += chunks[i];
        sendDelta(chunks[i], i === chunks.length - 1);
      }
      if (full) insertTurnMessage('assistant', full, '[]');
    }

    const inputTokens = Math.ceil(messages.reduce((sum, m) => sum + m.content.length, 0) / 4);
    const outputTokens = Math.ceil(full.length / 4);
    const turnId = userMessageId;

    // Record a summary event for the turn (for tool loop turns that don't have per-round usage)
    if (full && this.usageManager && recordedRequests === 0) {
      this.usageManager.recordEvent({
        ts: Date.now(),
        projectId: activeProjectId ?? '',
        agentId,
        sessionId,
        turnId,
        round: 0,
        routeKind: usedProvider === 'local' ? 'cli_agent' : 'api_provider',
        provider: usedProvider,
        model: usedModel,
        purpose: 'chat',
        tokensIn: inputTokens,
        tokensOut: outputTokens,
        tokensCached: 0,
        tokensReasoning: 0,
        estimated: 1,
        costUsdMicros: 0,
        free: usedProvider === 'local' ? 1 : 0,
        latencyMs: 0,
        ok: streamFailed ? 0 : 1,
      });
    }

    if (recordedRequests > 0) this.usageManager?.finishTurn(turnId, streamFailed ? (signal?.aborted ? 'stopped' : 'error') : stopReason, !streamFailed);

    if (ws.readyState === WebSocket.OPEN) ws.send(
      JSON.stringify(
        this.makeEnvelope('chat.done', {
          sessionId,
          messageId: assistantMessageId,
          error: streamError,
          // B7 §3.4: guards pause (never fail) a turn; `stopReason` is additive.
          status: stopReason !== 'completed' && pauseReason && !streamFailed ? 'paused' : streamFailed ? 'failed' : 'completed',
          stopReason: pauseReason && !streamFailed ? stopReason : streamFailed ? (streamError?.code === 'CHAT_CANCELLED' ? 'stopped' : 'error') : 'completed',
          ...(pauseReason && !streamFailed ? { detail: pauseDetail(pauseReason) } : {}),
          degraded: usedProvider === 'local',
          // Provider-reported when every request of the turn reported usage, otherwise the estimate.
          usage: turnUsage.requests > 0 && turnUsage.requests === recordedRequests
            ? { promptTokens: turnUsage.promptTokens, completionTokens: turnUsage.completionTokens, costUsd: turnUsage.costUsd, estimated: false }
            : { promptTokens: inputTokens, completionTokens: outputTokens, costUsd: turnUsage.costUsd, estimated: true },
        }),
      ),
    );

    // Terminal clearing: report idle tool status at the end of every turn so the
    // client never leaves a stale tool_running/waiting_approval pulse behind.
    sendChatStatus('idle');
    const paused = stopReason !== 'completed' && pauseReason && !streamFailed;
    return {
      status: paused ? 'paused' : streamFailed ? (streamError?.code === 'CHAT_CANCELLED' ? 'stopped' : 'failed') : 'completed',
      text: full,
      ...(streamError ? { errorCode: streamError.code, errorMessage: streamError.message } : {}),
    };
  }

  /**
   * M1 tool loop context: executable descriptors the agent is granted across
   * its attached MCP servers, namespaced and fail-closed. Missing gateway or
   * manager wiring degrades to a tool-free turn rather than an error.
   */
  private async resolveChatTools(agentId: string): Promise<{
    tools: OpenAIToolDefinition[];
    index: Map<string, AgentToolDescriptor>;
    /** Wire names of connected-server tools, sent only once `tool_search` loaded them (R2). */
    deferred: Set<string>;
    serverNames: Map<string, string>;
    /** Enabled skills attached to the agent (name and description only). */
    skills: Array<{ name: string; description: string }>;
  }> {
    const none = { tools: [], index: new Map(), deferred: new Set<string>(), serverNames: new Map(), skills: [] };
    if (!this.toolGateway || !this.mcpManager) return none;
    try {
      const defs = await this.mcpManager.listToolsForAgentWithServer(agentId);
      // R2 skills: built-in skills attach once to an agent that holds matching tools; an
      // agent with skills also gets `skill_read`, which the loop answers itself.
      let skills: Array<{ name: string; description: string }> = [];
      if (this.skillManager) {
        try {
          if (this.globalDb && this.configManager) {
            attachBuiltinSkills(this.skillManager, this.globalDb, this.configManager, agentId, defs.map((d) => d.name));
          }
          skills = this.skillManager.getProgressiveSkills(agentId);
        } catch { /* skills are optional: the turn runs without them */ }
      }
      const loopTools: AgentToolDescriptor[] = skills.length > 0 && defs.length > 0
        ? [{ serverId: LOOP_SERVER_ID, tool: 'skill_read', name: 'skill_read', description: SKILL_READ_DESCRIPTION, inputSchema: SKILL_READ_SCHEMA }]
        : [];
      // Sent only once a result of the session was cut (see the turn's `isOffered`).
      if (defs.length > 0) loopTools.push({ serverId: LOOP_SERVER_ID, tool: READ_RESULT_NAME, name: READ_RESULT_NAME, description: READ_RESULT_DESCRIPTION, inputSchema: READ_RESULT_SCHEMA });
      const serverNames = new Map<string, string>();
      const connected = new Set<string>();
      try {
        for (const s of this.mcpManager.listAgentMcp(agentId)) {
          serverNames.set(s.id, s.name);
          if (s.kind !== 'bundled') connected.add(s.id);
        }
      } catch { /* names are cosmetic (B7 §3.7) */ }
      const descriptors: AgentToolDescriptor[] = defs.map((d) => ({ serverId: d.serverId, serverName: serverNames.get(d.serverId), connected: connected.has(d.serverId), tool: d.name, name: d.name, description: d.description, inputSchema: d.inputSchema }));
      // R2: built-in tools are always loaded; connected-server tools are capped and found
      // through `tool_search`.
      const capped = capConnectedTools(descriptors.filter((d) => d.connected));
      for (const [serverId, count] of capped.dropped) {
        logEvent({ level: 'warn', msg: 'chat.tools.server_capped', agentId, serverId, dropped: count });
      }
      if (capped.kept.length > 0) {
        const perServer = new Map<string, number>();
        for (const d of capped.kept) perServer.set(d.serverId, (perServer.get(d.serverId) ?? 0) + 1);
        loopTools.push({
          serverId: LOOP_SERVER_ID, tool: TOOL_SEARCH_NAME, name: TOOL_SEARCH_NAME,
          description: toolSearchDescription([...perServer].map(([id, tools]) => ({ name: serverNames.get(id) ?? id, tools }))),
          inputSchema: TOOL_SEARCH_SCHEMA,
        });
      }
      const request = buildToolRequest([...descriptors.filter((d) => !d.connected), ...capped.kept, ...loopTools]);
      const deferred = new Set([...request.index].filter(([, d]) => d.connected).map(([wire]) => wire));
      return { ...request, deferred, serverNames, skills };
    } catch {
      return none;
    }
  }

  /**
   * R6: sources of untrusted content in a chat so far: tool rows labelled when they were stored
   * (web, browser, mail, mcp:<name>) plus this turn's. Compaction keeps the rows, so the warning
   * stays for the life of the chat.
   */
  private untrustedSourcesIn(db: Db | undefined, sessionId: string, turn: Set<string>): string[] {
    const sources = new Set(turn);
    try {
      const rows = db?.query<{ blocks_json: string }>(
        `SELECT blocks_json FROM messages WHERE session_id = ? AND role = 'tool' AND blocks_json LIKE '%"untrusted":"%'`, sessionId,
      ) ?? [];
      for (const r of rows) {
        try {
          for (const b of JSON.parse(r.blocks_json) as Array<{ untrusted?: unknown }>) {
            if (typeof b?.untrusted === 'string' && b.untrusted) sources.add(b.untrusted);
          }
        } catch { /* unreadable row: skipped */ }
      }
    } catch { /* no project database: this turn only */ }
    return [...sources].sort();
  }

  /** Answer of the loop's own `skill_read` tool: one skill's instructions, or the list of skills. */
  private readSkill(agentId: string, rawName: unknown): { ok: boolean; content: string; preview: string } {
    const manager = this.skillManager;
    const attached = manager?.getProgressiveSkills(agentId) ?? [];
    const available = attached.map((k) => k.name).sort();
    const name = typeof rawName === 'string' ? rawName.trim() : '';
    if (!name) {
      return {
        ok: true,
        content: JSON.stringify({ skills: [...attached].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map((k) => ({ name: k.name, description: k.description.slice(0, SKILL_ENTRY_MAX_CHARS) })) }),
        preview: `${attached.length} skills`,
      };
    }
    const wanted = name.toLowerCase();
    const enabled = manager?.listSkills({ enabledOnly: true }) ?? [];
    // An attached skill first; any enabled skill may still be read by its exact name.
    const hit = enabled.find((k) => k.name.toLowerCase() === wanted && available.some((a) => a.toLowerCase() === wanted))
      ?? enabled.find((k) => k.name.toLowerCase() === wanted);
    const detail = hit ? manager!.getSkill(hit.id) : null;
    if (!hit || !detail) {
      return {
        ok: false,
        content: JSON.stringify({ error: 'SKILL_NOT_FOUND', message: `No enabled skill is named "${name.slice(0, 80)}". Use one of the names in "available".`, available }),
        preview: 'SKILL_NOT_FOUND',
      };
    }
    return {
      ok: true,
      content: `<skill name="${hit.name}" version="${detail.version}">\n${skillBodyText(detail.content)}\n</skill>`,
      preview: `${hit.name} v${detail.version}`,
    };
  }

  /** Elision metadata for a successful browser snapshot (or approved open with its first snapshot). */
  private snapshotMetaOf(tool: string, result: unknown): SnapshotMeta | undefined {
    if (tool !== 'browser_snapshot' && tool !== 'browser_open') return undefined;
    if (!result || typeof result !== 'object') return undefined;
    const data = (result as { data?: unknown }).data as { id?: unknown; snapshotId?: unknown; source?: unknown; elements?: unknown; elementCount?: unknown; domains?: unknown } | undefined;
    if (!data || typeof data !== 'object') return undefined;
    const snapshotId = typeof data.id === 'string' && data.id ? data.id : typeof data.snapshotId === 'string' ? data.snapshotId : '';
    if (tool === 'browser_open' && !snapshotId) return undefined;
    const domain = typeof data.source === 'string' ? data.source : Array.isArray(data.domains) ? String(data.domains[0] ?? '') : '';
    const elements = Array.isArray(data.elements) ? data.elements.length : typeof data.elementCount === 'number' ? data.elementCount : 0;
    return { snapshotId, domain, elements };
  }

  /** Explicit route, then agent group, then Fast. Preset models stay catalog-managed;
   *  validated persisted configuration changes provider order only. */
  /** Context window of the candidate that will serve a turn of `group` (see router/context-windows.ts). */
  private turnContextWindow(group: ModelGroup): number {
    return groupContextWindow(
      group.candidates,
      (c) => this.candidateUsable(c),
      (c) => this.modelCatalog.knownContextWindow(c.provider, c.model),
    );
  }

  /** A candidate the router would try now: healthy, and free or with a stored key. */
  private candidateUsable(c: ModelGroup['candidates'][number]): boolean {
    return (this.router?.isHealthy?.('api_provider', c.provider, c.model) ?? true)
      && (c.isFree === true || c.provider === 'opencode' || c.provider === 'kilo' || this.hasProviderKey(c.provider));
  }

  /** The candidate expected to serve a turn of `group` (named in the environment block). */
  private servingCandidate(group: ModelGroup): { provider: string; model: string } | undefined {
    return group.candidates.find((c) => this.candidateUsable(c)) ?? group.candidates[0];
  }

  private hasProviderKey(provider: string): boolean {
    try {
      return !!(this.mcpManager?.getSecret(`${provider}_api_key`) ?? resolveApiKey(provider, this.globalDb));
    } catch {
      return false;
    }
  }

  private chatModelGroup(agentId: string, route?: RouteTarget): ModelGroup {
    if (route?.kind === 'api_provider') {
      // Pinned provider route: a single-candidate group is the contract.
      return {
        id: `route/${route.provider}/${route.model}`,
        name: 'Pinned provider',
        candidates: [{ provider: route.provider, model: route.model }],
      };
    }
    const selection = route?.kind === 'model_group' ? canonicalModelGroup(route.group)! : this.agentModelGroup(agentId) ?? '@fast';
    let group = resolveModelGroup(selection);
    const saved = this.configManager?.getConfig(MODEL_GROUPS_CONFIG_KEY) ?? this.globalDb?.query<{ value_json: string }>(
      'SELECT value_json FROM app_config WHERE key = ?', MODEL_GROUPS_CONFIG_KEY,
    )[0]?.value_json;
    if (saved) {
      try { group = applyModelGroupOrder(group, validateModelGroupsConfig(JSON.parse(saved))); }
      catch { throw new ProviderError('router', null, 'Invalid model group order configuration'); }
    }
    // B7 §3.8: an agent's pinned provider model is tried first, then its group
    // as fallback. An explicit model_group route overrides the agent model.
    const pinnedModel = route ? null : this.agentModel(agentId);
    if (!pinnedModel) return group;
    const keyless = pinnedModel.provider === 'opencode' || pinnedModel.provider === 'kilo';
    return {
      id: `agent/${pinnedModel.provider}/${pinnedModel.model}`,
      name: 'Agent model',
      candidates: [
        { provider: pinnedModel.provider, model: pinnedModel.model, ...(keyless ? { isFree: true } : {}) },
        ...group.candidates.filter((c) => !(c.provider === pinnedModel.provider && c.model === pinnedModel.model)),
      ],
    };
  }

  /** Parsed agent config_json, or {} when missing/malformed. */
  private agentConfig(agentId: string): Record<string, unknown> {
    if (!this.globalDb || !agentId) return {};
    try {
      const raw = this.globalDb.query<{ config_json: string }>('SELECT config_json FROM agents WHERE id = ?', agentId)[0]?.config_json;
      const parsed: unknown = JSON.parse(raw || '{}');
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    } catch {
      return {};
    }
  }

  /** The agent's pinned `{provider, model}` (B7 §3.8), when valid. */
  private agentModel(agentId: string): { provider: string; model: string } | null {
    const config = this.agentConfig(agentId);
    if (!('model' in config)) return null;
    try { return validateAgentModel(config.model); } catch { return null; }
  }

  /** Read `modelGroup` (`@fast` | `@reasoning`) from the agent's config_json. */
  private agentModelGroup(agentId: string): string | undefined {
    if (!this.globalDb || !agentId) return undefined;
    try {
      const rows = this.globalDb
        .query<{ config_json: string }>('SELECT config_json FROM agents WHERE id = ?', agentId);
      const config = JSON.parse(rows[0]?.config_json || '{}') as { modelGroup?: unknown };
      return canonicalModelGroup(config.modelGroup);
    } catch {
      // Missing table or malformed config_json: default group applies.
      return undefined;
    }
  }


  /* ------------------------------------------------------------------ */
  /* Web search keys (Settings › Built-in tools › Web search)            */
  /* ------------------------------------------------------------------ */

  /**
   * `search_key.test {provider: brave|tavily, apiKey, save}` → `search_key.tested`.
   * The key is checked with one real search and saved (encrypted secret, read by the
   * web_search tool on every call) only when that search returns results. Never logged.
   */
  private async handleSearchKeyTest(ws: WebSocket, payload: any): Promise<void> {
    const provider = payload?.provider;
    const reply = (body: Record<string, unknown>) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(this.makeEnvelope('search_key.tested', { provider, ...body })));
    };
    if (provider !== 'brave' && provider !== 'tavily') return reply({ ok: false, error: { code: 'UNSUPPORTED_PROVIDER', message: 'Pick Brave or Tavily.' } });
    const key = typeof payload?.apiKey === 'string' ? payload.apiKey.trim() : '';
    if (!key || key.length > 512 || /\s/.test(key)) return reply({ ok: false, error: { code: 'INVALID_KEY', message: 'Paste the key exactly as the provider shows it.' } });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SEARCH_KEY_TEST_TIMEOUT_MS);
    try {
      const engine = provider === 'brave' ? new BraveSearchProvider(key) : new TavilySearchProvider(key);
      const results = await engine.search({ query: 'PocketAgents', maxResults: 1 }, controller.signal);
      if (results.length === 0) return reply({ ok: false, error: { code: 'NO_RESULTS', message: 'The key worked but the test search returned nothing. Try again.' } });
    } catch (e: any) {
      const status = Number(/HTTP (\d{3})/.exec(String(e?.message))?.[1] ?? 0);
      const error = controller.signal.aborted ? { code: 'TIMEOUT', message: 'The provider did not answer in time. Check the connection and try again.' }
        // Brave answers an unknown token with 422 (SUBSCRIPTION_TOKEN_INVALID).
        : status === 401 || status === 403 || (provider === 'brave' && status === 422) ? { code: 'KEY_REJECTED', message: 'The provider rejected this key.' }
        : status === 429 ? { code: 'RATE_LIMITED', message: 'The provider says the plan limit is reached. The key was not saved.' }
        : { code: 'TEST_FAILED', message: `The test search failed${status ? ` (HTTP ${status})` : ''}. The key was not saved.` };
      return reply({ ok: false, error });
    } finally {
      clearTimeout(timer);
    }
    if (payload?.save === true) {
      if (!this.mcpManager) return reply({ ok: false, error: { code: 'STORAGE_UNAVAILABLE', message: 'Secure storage is not available.' } });
      this.mcpManager.setSecret(`${provider}_api_key`, key);
    }
    reply({ ok: true, saved: payload?.save === true, status: this.searchKeyStatus() });
  }

  /** Which search keys are saved and which engine `web_search` uses right now. */
  private searchKeyStatus(): { brave: boolean; tavily: boolean; provider: string; engine: string } {
    const brave = Boolean(this.mcpManager?.getSecret('brave_api_key'));
    const tavily = Boolean(this.mcpManager?.getSecret('tavily_api_key'));
    let provider = 'auto';
    try {
      const saved = JSON.parse(this.configManager?.getConfig('tool.web_search') ?? '{}');
      provider = (saved?.config ?? saved)?.provider ?? 'auto';
    } catch { /* auto */ }
    const engine = provider === 'auto' ? (brave ? 'brave' : tavily ? 'tavily' : 'duckduckgo') : provider;
    return { brave, tavily, provider, engine };
  }

  /* ------------------------------------------------------------------ */
  /* Writing assist (design/ai-writing-assist-spec.md)                   */
  /* ------------------------------------------------------------------ */

  /** In-flight rewrites by request id; `writing_assist.cancel` and socket close abort them. */
  private assistRuns = new Map<string, AbortController>();

  /** The owner's model choice (Settings › Writing assist), or null when not set or invalid. */
  private writingAssistModel(): WritingAssistModel | null {
    const raw = this.globalDb?.query<{ value_json: string }>('SELECT value_json FROM app_config WHERE key = ?', WRITING_ASSIST_MODEL_KEY)[0]?.value_json;
    if (!raw) return null;
    try { return validateWritingAssistModel(JSON.parse(raw)); } catch { return null; }
  }

  /**
   * One rewrite as a stream: `writing_assist {requestId, action, tone?, text, model?}` →
   * `assist.delta {requestId, delta}`… → `assist.done {requestId, status, error?, truncated?, provider?, model?}`.
   * `model` (used by "Test and use") overrides the saved choice for this request only. Nothing is
   * persisted except a usage event; the text never reaches logs.
   */
  private async handleWritingAssist(ws: WebSocket, payload: any): Promise<void> {
    const requestId = typeof payload?.requestId === 'string' && payload.requestId ? payload.requestId.slice(0, 80) : randomUUID();
    const done = (body: Record<string, unknown>) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(this.makeEnvelope('assist.done', { requestId, ...body })));
    };
    const fail = (code: string, message: string) => done({ status: 'failed', error: { code, message } });
    const { action, text, tone } = payload ?? {};
    if (!isWritingAssistAction(action)) return fail('INVALID_REQUEST', 'Unknown writing assist action.');
    if (tone !== undefined && tone !== null && !isWritingAssistTone(tone)) return fail('INVALID_REQUEST', 'Unknown tone.');
    if (action === 'tone' && !isWritingAssistTone(tone)) return fail('INVALID_REQUEST', 'Pick a tone.');
    if (typeof text !== 'string' || text.trim().length === 0) return fail('EMPTY_TEXT', 'There is no text to rewrite.');
    if (text.length > WRITING_ASSIST_INPUT_CAP) return fail('TEXT_TOO_LONG', `The text is longer than ${WRITING_ASSIST_INPUT_CAP.toLocaleString('en-US')} characters.`);
    let choice: WritingAssistModel | null;
    try { choice = payload?.model !== undefined ? validateWritingAssistModel(payload.model) : this.writingAssistModel(); }
    catch { return fail('INVALID_REQUEST', 'Unknown model.'); }
    if (!choice) return fail('MODEL_NOT_SET', 'Pick a model in Settings › Writing assist.');
    if (!this.router) return fail('MODEL_UNAVAILABLE', 'No model route is available.');

    const controller = new AbortController();
    this.assistRuns.set(requestId, controller);
    const onClose = () => controller.abort();
    ws.once('close', onClose);
    const started = Date.now();
    let full = '';
    let truncated = false;
    let error: { code: string; message: string } | undefined;
    let provider = '';
    let model = '';
    let free = false;
    try {
      const messages = buildWritingAssistMessages(action, text, isWritingAssistTone(tone) ? tone : undefined);
      for await (const event of this.router.streamWithFallback(writingAssistRoute(choice), messages, {
        signal: controller.signal,
        resolveApiKey: (p) => this.mcpManager?.getSecret(`${p}_api_key`) ?? resolveApiKey(p, this.globalDb),
        onCandidateUsed: (c) => { provider = c.provider; model = c.model; free = c.isFree === true; },
      })) {
        if (controller.signal.aborted) break;
        if (event.type === 'text') {
          const room = WRITING_ASSIST_OUTPUT_CAP - full.length;
          const delta = event.delta.slice(0, Math.max(0, room));
          if (delta.length < event.delta.length) truncated = true;
          if (delta) {
            full += delta;
            if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(this.makeEnvelope('assist.delta', { requestId, delta })));
          }
          if (truncated) { controller.abort(); break; }
        } else if (event.type === 'complete') {
          break;
        }
      }
    } catch (e) {
      if (!(controller.signal.aborted && truncated)) {
        if (controller.signal.aborted) error = { code: 'CANCELLED', message: 'Stopped.' };
        else if (e instanceof ProviderKeyMissingError) error = { code: 'MODEL_UNAVAILABLE', message: 'The model needs a provider key. Add it in Settings › Providers.' };
        else if (e instanceof AllCandidatesFailedError || e instanceof ProviderError) {
          error = full ? { code: 'INTERRUPTED', message: 'The model stopped early. Retry for a full answer.' } : { code: 'MODEL_UNAVAILABLE', message: 'The model did not answer. Your text was not changed.' };
        } else error = { code: 'FAILED', message: 'Writing assist failed. Your text was not changed.' };
      }
    } finally {
      this.assistRuns.delete(requestId);
      ws.off('close', onClose);
    }
    if (!error && controller.signal.aborted && !truncated) error = { code: 'CANCELLED', message: 'Stopped.' };
    if (!error && full.trim().length === 0) error = { code: 'EMPTY_RESULT', message: 'The model returned nothing. Retry or pick another model.' };
    if (provider) {
      try {
        this.usageManager?.recordEvent({
          ts: Date.now(), projectId: '', agentId: '', sessionId: '', turnId: '', routeKind: 'api_provider', provider, model, purpose: 'assist', round: 0,
          tokensIn: Math.ceil(text.length / 4), tokensOut: Math.ceil(full.length / 4), tokensCached: 0, tokensReasoning: 0,
          estimated: 1, costUsdMicros: 0, free: free ? 1 : 0, latencyMs: Date.now() - started, ok: error ? 0 : 1,
          errorCode: error?.code, stopReason: truncated ? 'length' : error ? 'error' : 'completed',
        });
      } catch { /* usage is best effort; never fail the rewrite for it */ }
    }
    done({ status: error ? 'failed' : 'completed', ...(error ? { error } : {}), ...(truncated ? { truncated: true } : {}), ...(provider ? { provider, model } : {}) });
  }

  /** `writing_assist.cancel {requestId}`: aborts that rewrite (its assist.done reports CANCELLED). */
  private cancelWritingAssist(payload: any): void {
    const id = typeof payload?.requestId === 'string' ? payload.requestId : '';
    this.assistRuns.get(id)?.abort();
  }

  private async streamViaCliAgent(
    ws: TurnSink,
    sessionId: string,
    userMessageId: string,
    content: string,
    agentId: string,
    target: Extract<RouteTarget, { kind: 'cli_agent' }>,
    requestProjectId?: string,
    requestProjectDb?: Db,
  ): Promise<void> {
    const adapter = new CliAgentAdapter({ db: this.globalDb!, toolHost: this.toolHost! });
    const profile = getCliProfile(target.adapterId);
    // CLI agents edit files: they run in the session's worktree on git projects (G2.5).
    const cwd = this.config.resolveSessionWorkspace
      ? await this.config.resolveSessionWorkspace({ projectId: requestProjectId ?? this.currentProjectId, sessionId, agentId, mutating: true })
        .catch(() => this.resolveActiveWorkspaceRoot())
      : this.resolveActiveWorkspaceRoot();
    target.config = { ...target.config, prompt: content, cwd };
    const assistantMessageId = randomUUID();
    const now = Date.now();
    const blockId = randomUUID();

    // F6/F25 approval gate: side-effecting CLI execution requires a decided
    // pre-approved approvalId before the subprocess is spawned.
    if (this.approvalManager) {
      const approvalId = typeof target.config?.approvalId === 'string' ? target.config.approvalId : undefined;
      const approval = approvalId ? this.approvalManager.get(approvalId) : undefined;
      if (!approval || approval.status !== 'approved') {
        ws.send(
          JSON.stringify(
            this.makeEnvelope('chat.delta', {
              sessionId,
              messageId: assistantMessageId,
              blockId,
              blockType: 'code',
              delta: '[cli_agent error] APPROVAL_REQUIRED: cli_agent execution requires a pre-approved approvalId',
              done: true,
            }),
          ),
        );
        ws.send(
          JSON.stringify(
            this.makeEnvelope('chat.done', {
              sessionId,
              messageId: assistantMessageId,
              status: 'failed',
              usage: { promptTokens: 0, completionTokens: 0, costUsd: 0 },
            }),
          ),
        );
        return;
      }
      // Bind the approval to the specific CLI action being executed: an
      // approval for `send_email` must not authorize a `kilo` file edit.
      const expectedTool = profile ? profile.binary : target.adapterId;
      const payload = approval.payload && typeof approval.payload === 'object' ? approval.payload : {};
      if (
        (approval.toolName && approval.toolName !== expectedTool) ||
        (payload.adapterId && payload.adapterId !== target.adapterId)
      ) {
        ws.send(
          JSON.stringify(
            this.makeEnvelope('chat.delta', {
              sessionId,
              messageId: assistantMessageId,
              blockId,
              blockType: 'code',
              delta: '[cli_agent error] APPROVAL_REQUIRED: approval is not bound to this CLI action',
              done: true,
            }),
          ),
        );
        ws.send(
          JSON.stringify(
            this.makeEnvelope('chat.done', {
              sessionId,
              messageId: assistantMessageId,
              status: 'failed',
              usage: { promptTokens: 0, completionTokens: 0, costUsd: 0 },
            }),
          ),
        );
        return;
      }
    }

    // Validate the route through the Router: registration plus trusted host
    // capabilities (fails closed with CLI_ROUTE_UNSUPPORTED if the adapter is
    // unregistered or the host lacks a required capability), then supply those
    // capabilities to the adapter's own attestation.
    const hostCapabilities = profile ? [...profile.capabilities] : [];
    if (this.router) {
      try {
        this.router.dispatch(target, hostCapabilities);
      } catch (e) {
        ws.send(
          JSON.stringify(
            this.makeEnvelope('chat.delta', {
              sessionId,
              messageId: assistantMessageId,
              blockId,
              blockType: 'code',
              delta: `[cli_agent error] ${(e as Error).message}`,
              done: true,
            }),
          ),
        );
        ws.send(
          JSON.stringify(
            this.makeEnvelope('chat.done', {
              sessionId,
              messageId: assistantMessageId,
              status: 'failed',
              usage: { promptTokens: 0, completionTokens: 0, costUsd: 0 },
            }),
          ),
        );
        return;
      }
    }
    target.hostCapabilities = hostCapabilities;

    const result = await adapter.execute(target, (chunk) => {
      const delta = chunk.data;
      if (!delta) return;
      ws.send(
        JSON.stringify(
          this.makeEnvelope('chat.delta', {
            sessionId,
            messageId: assistantMessageId,
            blockId,
            blockType: 'code',
            delta,
            done: false,
          }),
        ),
      );
    });

    const full = result.output ?? '';
    this.usageManager?.recordEvent({
      ts: Date.now(), projectId: requestProjectId ?? this.currentProjectId,
      agentId, sessionId, turnId: userMessageId, round: 0, routeKind: 'cli_agent',
      provider: target.adapterId, model: target.version, purpose: 'cli_agent',
      tokensIn: Math.ceil(content.length / 4), tokensOut: Math.ceil(full.length / 4),
      tokensCached: 0, tokensReasoning: 0, estimated: 1, free: 0, costUsdMicros: 0,
      latencyMs: Date.now() - now, ok: result.kind === 'ok' && result.exitCode === 0 ? 1 : 0,
      stopReason: result.kind === 'ok' && result.exitCode === 0 ? 'completed' : 'error',
    });
    const activeDb = requestProjectDb ?? this.projectDb;
    const seq = activeDb?.transaction(() => {
      const seqRow = activeDb
        ?.query<{ max: number }>('SELECT COALESCE(MAX(seq), 0) AS max FROM messages WHERE session_id = ?', sessionId)?.[0];
      return (seqRow?.max ?? 0) + 1;
    }) ?? 1;

    if (result.kind === 'ok' && result.exitCode === 0) {
      activeDb?.run(
        'INSERT INTO messages (id, session_id, role, content, blocks_json, tokens, ts, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        assistantMessageId,
        sessionId,
        'assistant',
        full,
        '[]',
        full.length,
        now,
        seq,
      );

      ws.send(
        JSON.stringify(
          this.makeEnvelope('chat.done', {
            sessionId,
            messageId: assistantMessageId,
            status: 'completed',
            usage: {
              promptTokens: Math.ceil(content.length / 4),
              completionTokens: Math.ceil(full.length / 4),
              costUsd: 0,
            },
          }),
        ),
      );
    } else {
      const reason = result.kind === 'ok' ? `cli agent exited with code ${result.exitCode}` : result.reason;
      ws.send(
        JSON.stringify(
          this.makeEnvelope('chat.delta', {
            sessionId,
            messageId: assistantMessageId,
            blockId,
            blockType: 'code',
            delta: `[cli_agent error] ${reason}`,
            done: true,
          }),
        ),
      );
      ws.send(
        JSON.stringify(
          this.makeEnvelope('chat.done', {
            sessionId,
            messageId: assistantMessageId,
            status: 'failed',
            usage: { promptTokens: 0, completionTokens: 0, costUsd: 0 },
          }),
        ),
      );
    }
  }

  /** Split text into small chunks so the client observes real-time streaming. */
  private chunkText(text: string): string[] {
    const chunks: string[] = [];
    for (let i = 0; i < text.length; i += 12) chunks.push(text.slice(i, i + 12));
    return chunks.length === 0 ? [''] : chunks;
  }

  /**
   * Handle `chat.resync`: read durable message history for a session from the
   * project database and reply with `chat.history`. Never creates a session:
   * an unknown id has empty history (the first `chat.send` creates it), and a
   * session stored in another project is reported with
   * `reason: SESSION_IN_OTHER_PROJECT` and that `projectId`.
   */
  private handleChatResync(ws: WebSocket, payload: any): void {
    const { sessionId, agentId } = payload;
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      this.sendError(ws, 1004, 'chat.resync: sessionId is required', false);
      return;
    }
    const unavailable = (reason: string, projectId: string) => ws.send(JSON.stringify(this.makeEnvelope('chat.history', {
      sessionId, ok: false, reason, error: { code: reason, projectId }, messages: [],
    })));
    if (typeof payload?.projectId === 'string' && payload.projectId && payload.projectId !== this.currentProjectId) {
      unavailable('PROJECT_NOT_ACTIVE', this.currentProjectId);
      return;
    }
    const session = this.projectDb?.query<{ agent_id: string; project_id: string }>(
      'SELECT agent_id, project_id FROM sessions WHERE id = ?', sessionId,
    )[0];
    if (session && (session.project_id !== this.currentProjectId || (agentId && session.agent_id !== agentId))) {
      this.sendError(ws, 1004, 'chat.resync: session does not belong to this agent and project', false);
      return;
    }
    if (!session) {
      const owner = findSessionProject(this.projectManager, sessionId, this.currentProjectId);
      if (owner) {
        unavailable('SESSION_IN_OTHER_PROJECT', owner.projectId);
        return;
      }
    }
    const rows = session ? this.projectDb
      ?.query<{ id: string; role: string; content: string; blocks_json: string; ts: number }>(
        'SELECT id, role, content, blocks_json, ts FROM messages WHERE session_id = ? ORDER BY seq',
        sessionId,
      ) ?? [] : [];
    const compaction = session ? historyCompactionMarker(latestCompaction(this.projectDb, sessionId)) : undefined;
    ws.send(
      JSON.stringify(
        this.makeEnvelope('chat.history', {
          sessionId,
          messages: rows.map((r) => ({ id: r.id, role: r.role, content: r.content, blocksJson: r.blocks_json, ts: r.ts })),
          ...(compaction ? { compaction } : {}),
          // R2: a turn of this chat is still running; its frames follow on this socket.
          active: session ? this.turns.attach(sessionId, ws) : false,
        }),
      ),
    );
  }

  /**
   * Request an interactive approval and broadcast `approval.request` to every
   * connected client so the UI can render an ApprovalCard and collect a decision.
   */
  /** Window in which an owner-approved site stays approved for the same agent and chat. */
  static readonly BROWSER_GRANT_MS = 30 * 60_000;

  private browserGrantKey(agentId: unknown, sessionId: unknown, space: unknown): string | null {
    if (typeof agentId !== 'string' || typeof sessionId !== 'string') return null;
    return `${agentId}\u0000${sessionId}\u0000${typeof space === 'string' ? space : 'owner'}`;
  }

  private recordBrowserGrant(approval: Approval, task: BrowserTask | undefined): void {
    const payload = approval.payload as { agentId?: string; sessionId?: string; space?: string; domains?: string[] } | undefined;
    const key = this.browserGrantKey(task?.agentId ?? payload?.agentId, task?.sessionId ?? payload?.sessionId, task?.space ?? payload?.space);
    const domains = Array.isArray(payload?.domains) ? payload!.domains : task?.domains;
    if (!key || !domains?.length) return;
    this.browserGrants.set(key, { domains: [...domains], until: Date.now() + Bridge.BROWSER_GRANT_MS });
  }

  /** The grant that covers a browser_task ask: same agent, chat and space, every site inside it, in time. */
  public browserGrantFor(input: { agentId?: unknown; sessionId?: unknown; payload?: { space?: unknown; domains?: unknown } }, now = Date.now()): { domains: string[]; until: number } | null {
    const key = this.browserGrantKey(input.agentId, input.sessionId, input.payload?.space);
    const grant = key ? this.browserGrants.get(key) : undefined;
    if (!grant || now > grant.until) return null;
    const wanted = Array.isArray(input.payload?.domains) ? input.payload!.domains as unknown[] : [];
    if (!wanted.length) return null;
    const covered = wanted.every((d) => typeof d === 'string' && grant.domains.some((g) => d === g || d.endsWith('.' + g)));
    return covered ? grant : null;
  }

  public requestApproval(input: any): Approval {
    if (!this.approvalManager) throw new Error('ApprovalManager not configured on Bridge');
    if (input?.kind === 'browser_task' && this.browserGrantFor(input)) {
      // Already approved in this chat: record the ask for the audit trail, approve it, start the task.
      const asked = this.approvalManager.request(input);
      this.grantApprovedAsks.add(asked.approvalId);
      const decided = this.approvalManager.decide(asked.approvalId, 'approve', { note: 'Covered by your approval earlier in this chat' });
      if (typeof input?.sessionId === 'string') this.turnApprovals.get(input.sessionId)?.add(decided.approvalId);
      void this.onBrowserApprovalDecided(decided);
      return decided;
    }
    if (typeof input?.kind === 'string' && input.kind.startsWith('browser_')) {
      // B8 §6.4.3: human copy for browser asks; raw kinds are never the headline.
      const agentName = this.agentDisplayName(input.agentId ?? input.payload?.agentId) ?? 'The agent';
      const copy = browserApprovalCopy(input.kind, input.payload, agentName);
      if (copy) {
        input = { ...input, summary: copy.summary, payload: { ...(input.payload ?? {}), agentName, prompt: copy.prompt } };
      }
    }
    const approval = this.approvalManager.request(input);
    if (typeof input?.sessionId === 'string') this.turnApprovals.get(input.sessionId)?.add(approval.approvalId);
    // Store original fill value for browser_commit approvals (transient, not persisted)
    if (approval.kind === 'browser_commit' && input.originalFillValue && typeof input.originalFillValue === 'string') {
      this.commitOriginalValues.set(approval.approvalId, input.originalFillValue);
    }
    this.emitApprovalRequest(approval, {
      agentId: typeof input?.agentId === 'string' ? input.agentId : undefined,
      sessionId: typeof input?.sessionId === 'string' ? input.sessionId : undefined,
    });
    return approval;
  }

  /** B8: card sinks of in-flight turns by session, for owner-side browser changes. */
  private turnNotifiers = new Map<string, (event: ToolCallEvent) => void>();
  /**
   * Prompt size the provider last reported per session, with the number of messages that
   * request had. The compaction trigger adds an estimate of what was appended since.
   */
  private sessionPromptUsage = new Map<string, { promptTokens: number; messageCount: number }>();

  /** Push a browser card update to the task's in-flight turn, if any. */
  private pushBrowserCard(task: BrowserTask): void {
    if (!task.sessionId) return;
    const sink = this.turnNotifiers.get(task.sessionId);
    if (!sink) return;
    try { sink(browserCardEvent(task)); } catch { /* cosmetic */ }
  }

  /** Owner stopped a task: broadcast the close so supervisor/UI state follows. */
  private ownerStoppedTask(task: BrowserTask): void {
    this.broadcastFrame('browser.task', browserTaskCloseFrame(task));
  }

  /** Tasks closed by {@link reconcileBrowserTasksOnBoot}; re-announced as closed to every connecting client. */
  private bootClosedBrowserTasks: BrowserTask[] = [];
  /** Owner-held tasks with a liveness probe in flight (deduped across hellos). */
  private probingBrowserTasks = new Set<string>();

  /**
   * Boot reconciliation for persisted browser tasks. Every turn and in-turn
   * wait died with the previous runtime, so a pending or agent-mode task has
   * nobody driving it: close it (reason `restart`), expire its still-pending
   * ask so a late approval cannot start it, and remember it so connecting
   * clients tear down any surviving WebView. An owner-held (HUMAN/PAUSED)
   * active task may still have a live WebView the owner is using; it is kept
   * and verified against the device on the next hello / agent call.
   */
  public reconcileBrowserTasksOnBoot(now: number = Date.now()): BrowserTask[] {
    const store = this.browserTaskStore;
    if (!store) return [];
    const broadcast = (t: string, f: unknown) => this.broadcastFrame(t, f);
    const closed: BrowserTask[] = [];
    for (const task of store.loadNonClosed()) {
      const expired = Boolean(task.expiresAt && now > task.expiresAt);
      const ownerHeld = task.status === 'active' && (task.mode === 'HUMAN' || task.mode === 'PAUSED');
      if (ownerHeld && !expired) continue;
      const ask = this.approvalManager?.get(task.approvalId);
      if (ask?.status === 'pending') {
        const result = this.approvalManager!.expire(task.approvalId, `boot-reconcile-${task.approvalId}`);
        if (result) this.settledBrowserApprovals.add(task.approvalId);
      }
      if (closeGoneBrowserTask(task, store, broadcast, 'restart')) closed.push(task);
    }
    this.bootClosedBrowserTasks.push(...closed);
    logEvent({ level: 'info', ts: Date.now(), pid: process.pid, msg: 'browser.tasks.boot_reconciled', closed: closed.length });
    return closed;
  }

  /**
   * Probe each owner-held task with a read-only snapshot; a device answer
   * proving the WebView is gone closes it (any takeover wait resolves).
   * Timeouts and other answers keep the task.
   */
  public async reconcileOwnerHeldBrowserTasks(timeoutMs: number = LIVENESS_PROBE_MS): Promise<BrowserTask[]> {
    const store = this.browserTaskStore;
    if (!store) return [];
    const closed: BrowserTask[] = [];
    const held = store.listNonClosed().filter((t) => t.status === 'active' && (t.mode === 'HUMAN' || t.mode === 'PAUSED') && !this.probingBrowserTasks.has(t.taskId));
    await Promise.all(held.map(async (task) => {
      this.probingBrowserTasks.add(task.taskId);
      try {
        const action: BrowserAction = { actionId: randomUUID(), action: 'snapshot', taskId: task.taskId, options: { mode: 'text', maxChars: 1000 }, timeoutMs };
        const result = await this.dispatchAndAwait(action, timeoutMs);
        const current = store.get(task.taskId);
        if (current && isStaleTaskResult(action, result) && closeGoneBrowserTask(current, store, (t, f) => this.broadcastFrame(t, f), 'stale')) {
          closed.push(current);
          this.pushBrowserCard(current);
        }
      } catch {
        /* a failed probe never closes a task */
      } finally {
        this.probingBrowserTasks.delete(task.taskId);
      }
    }));
    return closed;
  }

  /** R6: `madeBy` for a skill an agent created (source `agent:<id>`). */
  private withMaker<T extends { source: string }>(skill: T): T & { madeBy?: { agentId: string; agentName: string | null } } {
    const agentId = skillMaker(skill.source);
    return agentId ? { ...skill, madeBy: { agentId, agentName: this.agentDisplayName(agentId) ?? null } } : skill;
  }

  /** Agent display name for approval copy and notifications (B8 §6.4.3). */
  public agentDisplayName(agentId: string | null | undefined): string | undefined {
    if (!agentId) return undefined;
    try {
      return this.globalDb?.query<{ name: string }>('SELECT name FROM agents WHERE id = ?', agentId)[0]?.name || undefined;
    } catch {
      return undefined;
    }
  }

  /** Running chat turns (R2 TurnEngine): cancel, reattach, stored frames, orphans. */
  private turns = new TurnEngine(() => this.onTurnsChanged());
  /** Orphaned turns are looked for once, after the first client is ready. */
  private orphansChecked = false;

  /**
   * Resume turns a stopped runtime left running (R2): each continues its chat as a Continue,
   * with no socket until the app reattaches. Older orphans were marked interrupted.
   */
  private async resumeOrphanTurns(): Promise<void> {
    const db = this.projectDb;
    const orphans = takeOrphanTurns(db);
    // R4: runs whose turn is not resumed below end as failed (interrupted).
    const resumedRuns = new Set(orphans.map((o) => o.request.runId).filter((id): id is string => typeof id === 'string'));
    try {
      if (db) {
        for (const run of new ScheduleRunStore(db).list({ limit: 200 })) {
          if (run.status !== 'running' || resumedRuns.has(run.id)) continue;
          const failed = new ScheduleRunStore(db).finish(run.id, { status: 'failed', errorCode: 'INTERRUPTED', summary: 'The app stopped during this run.', notified: false });
          this.broadcastFrame('schedule.run', failed);
        }
      }
    } catch { /* a database before R4 */ }
    for (const orphan of orphans) {
      if (this.turns.isActive(orphan.sessionId)) continue;
      const session = db?.query<{ agent_id: string }>('SELECT agent_id FROM sessions WHERE id = ?', orphan.sessionId)[0];
      if (!session || session.agent_id !== orphan.agentId) continue;
      logEvent({ level: 'info', msg: 'turns.resume', sessionId: orphan.sessionId, turnId: orphan.turnId });
      const route = orphan.request.route as RouteTarget | undefined;
      // R4: a scheduled run resumes as one: same restrictions, same run record.
      const scheduleScope = orphan.request.scheduleId ? this.scheduleScopeOf(orphan.request.scheduleId) : undefined;
      const schedule = scheduleScope?.manager.get(orphan.request.scheduleId!);
      const runs = db && orphan.request.runId ? new ScheduleRunStore(db) : undefined;
      const headless = schedule && runs && orphan.request.runId ? this.headlessFor(schedule, runs, orphan.request.runId) : undefined;
      const turn = this.turns.begin({ sessionId: orphan.sessionId, agentId: orphan.agentId, db, request: orphan.request, kind: 'resume' });
      // The app's open connections follow the resumed turn.
      for (const client of this.clients) if (!this.gatewayClients.has(client)) this.turns.attach(orphan.sessionId, client);
      this.turnApprovals.set(orphan.sessionId, new Set());
      let result: TurnResult | void = undefined;
      try {
        result = await this.streamAssistantResponse(turn.sink, orphan.sessionId, randomUUID(), CONTINUE_NOTE, orphan.agentId, route,
          this.currentProjectId, db, turn.signal, true, orphan.request.skill, headless);
      } catch (error) {
        logEvent({ level: 'warn', msg: 'turns.resume.failed', sessionId: orphan.sessionId, error: error instanceof Error ? error.message : String(error) });
      } finally {
        this.turnApprovals.delete(orphan.sessionId);
        this.turns.finish(orphan.sessionId, turn.turnId, turn.signal.aborted ? 'stopped' : 'completed');
      }
      const done: TurnResult = result ?? { status: 'failed', text: '', errorCode: 'RESUME_FAILED' };
      if (schedule && scheduleScope && runs && orphan.request.runId) {
        this.finishScheduledRun(schedule, scheduleScope, runs, orphan.request.runId, orphan.sessionId, done);
      } else if (done.status !== 'stopped') {
        this.announceTurnFinished({ sessionId: orphan.sessionId, agentId: orphan.agentId, projectId: this.currentProjectId, kind: 'resume', result: done, notify: true });
      }
    }
  }

  // ---------------------------------------------------------------- R4 scheduled runs

  /** Rules of an unattended turn for this schedule; approvals asked are counted on the run. */
  private headlessFor(schedule: Schedule, runs: ScheduleRunStore, runId: string): HeadlessTurn {
    const policy = unattendedPolicy(schedule);
    return {
      note: scheduledTurnNote(schedule, policy),
      approvalWindowMs: policy.approvalWindowMs,
      onApproval: (denied) => { try { runs.countApproval(runId, denied); } catch { /* history is best effort */ } },
    };
  }

  /**
   * R4: where schedules live — each project's own database (the store its chats use), whichever
   * project the app has open. Without a project registry (tests), the bridge's one manager.
   */
  /** R6: every project's job store, for the self-setup job tools. */
  jobScopes(): Array<{ projectId: string; manager: ScheduleManager }> {
    return this.scheduleScopes().map(({ projectId, manager }) => ({ projectId, manager }));
  }

  private scheduleScopes(): ScheduleScope[] {
    if (!this.scheduleManager) return [];
    if (this.projectManager) {
      try {
        return this.projectManager.listProjects().map((p) => {
          const db = this.projectManager!.openProjectDb(p.id);
          return { projectId: p.id, db, manager: new ScheduleManager(db, p.id) };
        });
      } catch (error) {
        logEvent({ level: 'warn', msg: 'schedule.scopes.failed', error: error instanceof Error ? error.message : String(error) });
      }
    }
    return [{ projectId: this.scheduleManager.project, db: this.scheduleManager.database, manager: this.scheduleManager }];
  }

  private scheduleScopeOf(scheduleId: string): ScheduleScope | undefined {
    return this.scheduleScopes().find((scope) => scope.manager.get(scheduleId) !== undefined);
  }

  /** Run every due schedule, one after another (alarm) — or one schedule now (manual). */
  private async runSchedules(due: Array<{ schedule: Schedule; scope: ScheduleScope }>, trigger: ScheduleRunTrigger): Promise<void> {
    for (const { schedule, scope } of due) {
      try {
        await this.runSchedule(schedule, trigger, scope);
      } catch (error) {
        logEvent({ level: 'warn', msg: 'schedule.run.failed', scheduleId: schedule.id, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  /**
   * One scheduled run (R4): a headless turn through the TurnEngine, written to the schedule's own
   * chat. Nothing reaches a model when the run cannot do anything (no prompt, agent missing or
   * disabled, execution paused, the chat still busy): the run is recorded as `skipped`.
   */
  async runSchedule(schedule: Schedule, trigger: ScheduleRunTrigger, scope: ScheduleScope): Promise<ScheduleRun | undefined> {
    const { db, projectId, manager } = scope;
    const runs = new ScheduleRunStore(db);
    const run = runs.start({ scheduleId: schedule.id, agentId: schedule.agentId, trigger, sessionId: schedule.sessionId });
    const skip = (errorCode: string, summary: string): ScheduleRun => {
      const skipped = runs.finish(run.id, { status: 'skipped', errorCode, summary, notified: false });
      manager.setLastStatus(schedule.id, 'skipped');
      // R6: a continuous job waits its delay again instead of staying parked.
      if (schedule.mode === 'continuous') { try { manager.finishRun(schedule.id, {}); } catch { /* deleted meanwhile */ } }
      this.broadcastFrame('schedule.run', skipped);
      this.broadcastScheduleSync();
      logEvent({ level: 'info', msg: 'schedule.run.skipped', scheduleId: schedule.id, reason: errorCode });
      return skipped;
    };
    const prompt = schedule.prompt?.trim();
    if (!prompt) return skip('NO_PROMPT', 'This schedule has no task to run. Edit it and add one.');
    const agent = this.globalDb?.query<{ enabled: number }>('SELECT enabled FROM agents WHERE id = ?', schedule.agentId)[0];
    if (this.globalDb && (!agent || agent.enabled === 0)) return skip('AGENT_UNAVAILABLE', 'The agent of this schedule is disabled or deleted.');
    if (this.healthManager?.isPaused()) return skip('EXECUTION_PAUSED', 'Execution is paused.');

    // The schedule's chat: reused while it exists, otherwise a new one named after the schedule.
    let sessionId = schedule.sessionId;
    const existing = sessionId ? db.query<{ agent_id: string }>('SELECT agent_id FROM sessions WHERE id = ?', sessionId)[0] : undefined;
    if (!existing || existing.agent_id !== schedule.agentId) {
      sessionId = randomUUID();
      const title = schedule.title ?? (provisionalTitle(prompt) || prompt.slice(0, 60));
      db.run(
        'INSERT INTO sessions (id, project_id, agent_id, title, started_at, last_message_at, title_source) VALUES (?, ?, ?, ?, ?, ?, ?)',
        sessionId, projectId, schedule.agentId, title, Date.now(), Date.now(), 'manual',
      );
      manager.setSession(schedule.id, sessionId);
      this.broadcastFrame('sessions.changed', { projectId, sessionIds: [sessionId], change: 'created' });
    }
    if (!sessionId) return undefined;
    runs.setSession(run.id, sessionId);
    if (this.turns.isActive(sessionId)) return skip('TURN_IN_PROGRESS', 'The previous run was still working.');

    const now = Date.now();
    const seq = Number(db.query<{ max: number }>('SELECT COALESCE(MAX(seq), 0) AS max FROM messages WHERE session_id = ?', sessionId)[0]?.max ?? 0) + 1;
    const userMessageId = randomUUID();
    // R6: each run sees what the previous run found, so a repeated check can say what changed.
    const previous = runs.list({ scheduleId: schedule.id, limit: 5 }).find((r) => r.id !== run.id && r.status !== 'running' && r.status !== 'skipped');
    const taskText = previous ? `${prompt}\n\n${previousRunNote(previous)}` : prompt;
    db.run(
      'INSERT INTO messages (id, session_id, role, content, blocks_json, tokens, ts, seq, client_message_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      userMessageId, sessionId, 'user', taskText, '[]', 0, now, seq, null,
    );
    db.run('UPDATE sessions SET last_message_at = ? WHERE id = ?', now, sessionId);
    this.broadcastFrame('sessions.changed', { projectId, sessionIds: [sessionId], change: 'message' });

    const started = runs.get(run.id)!;
    manager.setLastStatus(schedule.id, 'running');
    this.broadcastFrame('schedule.run', started);
    logEvent({ level: 'info', msg: 'schedule.run.start', scheduleId: schedule.id, runId: run.id, trigger });

    const turn = this.turns.begin({
      sessionId, agentId: schedule.agentId, db, kind: 'schedule',
      request: { agentId: schedule.agentId, scheduleId: schedule.id, runId: run.id },
    });
    // An open chat on the phone streams the run like any other turn.
    for (const client of this.clients) if (!this.gatewayClients.has(client)) this.turns.attach(sessionId, client);
    this.turnApprovals.set(sessionId, new Set());
    let result: TurnResult | void = undefined;
    try {
      result = await this.streamAssistantResponse(turn.sink, sessionId, userMessageId, taskText, schedule.agentId, undefined,
        projectId, db, turn.signal, false, undefined, this.headlessFor(schedule, runs, run.id));
    } catch (error) {
      result = { status: 'failed', text: '', errorCode: 'RUN_FAILED', errorMessage: error instanceof Error ? error.message : String(error) };
    } finally {
      if (this.turns.turnIdOf(sessionId) === turn.turnId) this.turnApprovals.delete(sessionId);
      this.turns.finish(sessionId, turn.turnId, turn.signal.aborted ? 'stopped' : 'completed');
    }
    return this.finishScheduledRun(schedule, scope, runs, run.id, sessionId, result ?? { status: 'failed', text: '', errorCode: 'RUN_FAILED' });
  }

  /** Record how a scheduled run ended and tell the owner (unless it finished silently). */
  private finishScheduledRun(schedule: Schedule, scope: ScheduleScope, runs: ScheduleRunStore, runId: string, sessionId: string, result: TurnResult): ScheduleRun {
    const db = scope.db;
    // The owner reads the final answer, not the notes the agent wrote between tool calls.
    const last = db?.query<{ content: string }>(
      `SELECT content FROM messages WHERE session_id = ? AND role = 'assistant' AND ts >= ? ORDER BY seq DESC LIMIT 1`,
      sessionId, runs.get(runId)?.startedAt ?? 0,
    )[0]?.content;
    // R6: the agent ends a job by ending its reply with JOB_DONE (only when the job allows it).
    const marker = schedule.agentCanEnd && result.status === 'completed' ? jobDoneMarker(last ?? result.text) : { done: false, text: last ?? result.text };
    const text = marker.text;
    const outcome = runOutcome({ turnStatus: result.status, text, errorCode: result.errorCode, errorMessage: result.errorMessage, notify: schedule.notify, policy: schedule.notifyPolicy });
    const summary = marker.done ? `Job finished: ${outcome.summary ?? 'the goal was reached.'}`.slice(0, 280) : outcome.summary;
    const finished = runs.finish(runId, { status: outcome.status, summary, errorCode: result.errorCode ?? null, notified: outcome.notify || marker.done });
    try {
      scope.manager.setLastStatus(schedule.id, outcome.status);
      // Continuous jobs wait their delay from now; stop conditions end the job.
      const after = scope.manager.finishRun(schedule.id, { done: marker.done });
      if (after?.endedReason) logEvent({ level: 'info', msg: 'schedule.job.ended', scheduleId: schedule.id, reason: after.endedReason });
    } catch { /* deleted meanwhile */ }
    this.broadcastFrame('schedule.run', finished);
    this.broadcastScheduleSync();
    logEvent({ level: 'info', msg: 'schedule.run.finish', scheduleId: schedule.id, runId, status: outcome.status, notified: outcome.notify || marker.done });
    this.announceTurnFinished({
      sessionId, agentId: schedule.agentId, projectId: scope.projectId, kind: 'schedule', result: { ...result, text },
      notify: outcome.notify || marker.done, summary, schedule: { id: schedule.id, title: schedule.title, runId, status: outcome.status },
    });
    return finished;
  }

  /**
   * `turn.finished` (R4): a turn ended. The supervisor posts "Agent replied" when the owner is
   * not looking at that chat and `notify` is true; the app's own screens may ignore it.
   */
  private announceTurnFinished(input: {
    sessionId: string; agentId: string; projectId: string; kind: TurnKind; result: TurnResult; notify: boolean;
    summary?: string | null; schedule?: { id: string; title: string | null; runId: string; status: string };
  }): void {
    const preview = input.summary !== undefined ? input.summary : (input.result.text.trim() ? runSummary(input.result.text) : null);
    this.sendToAppClients('turn.finished', {
      sessionId: input.sessionId,
      agentId: input.agentId,
      agentName: this.agentDisplayName(input.agentId) ?? null,
      projectId: input.projectId,
      kind: input.kind,
      status: input.result.status,
      notify: input.notify,
      preview: preview ?? (input.result.status === 'failed' ? (input.result.errorMessage ?? 'The agent could not finish.') : null),
      ...(input.schedule ? { scheduleId: input.schedule.id, scheduleTitle: input.schedule.title, runId: input.schedule.runId, runStatus: input.schedule.status } : {}),
    }, false);
  }

  /** `turns.activity` (R4): what is running, so the supervisor keeps the phone awake for it. */
  private turnActivityPayload(): { active: number; turns: Array<ReturnType<TurnEngine['activity']>[number] & { agentName: string | null }> } {
    const turns = this.turns.activity().map((t) => ({ ...t, agentName: this.agentDisplayName(t.agentId) ?? null }));
    return { active: turns.length, turns };
  }

  private onTurnsChanged(): void {
    // Unsequenced: a reconnecting client asks for the current state, never a replay of old ones.
    this.sendToAppClients('turns.activity', this.turnActivityPayload(), true);
  }
  /** Connections that are Admin Gateway upstreams rather than the app. */
  private gatewayClients = new WeakSet<WebSocket>();

  /** True while any agent turn is running (workspace Replace refuses then). */
  hasActiveTurns(): boolean {
    return this.turns.size > 0;
  }

  /** True while a turn of this chat session is running (chat delete refuses then). */
  isSessionBusy(sessionId: string): boolean {
    return this.turns.isActive(sessionId);
  }

  /**
   * A frame for the app's own connections only, never an Admin Gateway upstream. Sensitive
   * frames are unsequenced and never enter the replay buffer (like conn.sendSensitive).
   */
  sendToAppClients(type: string, payload: unknown, sensitive: boolean): void {
    for (const ws of this.clients) {
      if (this.gatewayClients.has(ws) || ws.readyState !== WebSocket.OPEN) continue;
      ws.send(JSON.stringify(sensitive ? { v: 1, id: randomUUID(), type, ts: Date.now(), payload } : this.makeEnvelope(type, payload)));
    }
  }

  /** After a workspace Replace: reopen the active project's database and resync schedules. */
  afterWorkspaceReplaced(projectId: string): void {
    if (!this.projectManager) return;
    const keep = this.projectManager.getProject(this.currentProjectId) ? this.currentProjectId : projectId;
    this.switchProject(keep);
    this.broadcastScheduleSync();
  }
  /** Approvals requested during each in-flight turn, expired when the turn is cancelled. */
  private turnApprovals = new Map<string, Set<string>>();

  /** Expire every still-pending approval raised during a cancelled turn. */
  private expireTurnApprovals(sessionId: string): void {
    const ids = this.turnApprovals.get(sessionId);
    if (!ids || !this.approvalManager) return;
    for (const id of ids) {
      if (this.approvalManager.get(id)?.status !== 'pending') continue;
      const expired = this.approvalManager.expire(id, `turn-cancel-${id}`);
      if (!expired) continue;
      this.broadcast(JSON.stringify(this.makeEnvelope('approval.expired', expired)));
      if (expired.kind === 'browser_task' || expired.kind === 'browser_scope' || expired.kind === 'browser_commit') {
        void this.onBrowserApprovalDecided(expired);
      }
    }
  }

  /** Agent/session from an approval payload, only when the session really belongs to that agent here. */
  private verifiedPayloadOwner(payload: unknown): { agentId: string; sessionId?: string } | undefined {
    if (!payload || typeof payload !== 'object') return undefined;
    const { agentId, sessionId } = payload as { agentId?: unknown; sessionId?: unknown };
    if (typeof agentId !== 'string' || !agentId) return undefined;
    if (typeof sessionId !== 'string') return { agentId };
    const session = this.projectDb?.query<{ agent_id: string; project_id: string }>(
      'SELECT agent_id, project_id FROM sessions WHERE id = ?', sessionId,
    )[0];
    return session && session.agent_id === agentId && session.project_id === this.currentProjectId
      ? { agentId, sessionId } : { agentId };
  }

  /**
   * Notes of a project's own database (the active project's manager when it is the
   * active one). Agent memory tools and browser flow notes resolve through this on every
   * call, so they follow project switches.
   */
  public notesFor(projectId: string = this.currentProjectId): NotesManager {
    return this.notesForProject(projectId);
  }

  /** Resolve memory scope without changing the active chat project's managers. */
  private notesForProject(projectId: unknown): NotesManager {
    if (projectId === undefined || projectId === this.currentProjectId) {
      if (!this.notesManager) throw new Error('NOTES_UNAVAILABLE');
      return this.notesManager;
    }
    if (typeof projectId !== 'string' || !this.projectManager?.getProject(projectId)) {
      throw new Error('PROJECT_NOT_FOUND');
    }
    return new NotesManager(this.projectManager.openProjectDb(projectId), projectId);
  }

  /** Broadcast an `approval.request` frame for an already-created approval. */
  public emitApprovalRequest(approval: Approval, context?: { agentId?: string; sessionId?: string }): void {
    // Old approvals have no durable session link. Enrich only from verified task
    // or session ownership; never label an arbitrary pending ask as the active agent's.
    const taskId = approval.taskId ?? (approval.runId ? this.projectDb?.query<{ task_id: string }>(
      'SELECT task_id FROM runs WHERE id = ?', approval.runId,
    )[0]?.task_id : undefined);
    const task = taskId ? this.projectDb?.query<{ agent_id: string; project_id: string; input_json: string }>(
      'SELECT agent_id, project_id, input_json FROM tasks WHERE id = ?', taskId,
    )[0] : undefined;
    let sessionId = context?.sessionId;
    if (!sessionId && task) {
      try {
        const input: unknown = JSON.parse(task.input_json);
        if (typeof input === 'object' && input !== null && 'sessionId' in input && typeof input.sessionId === 'string') {
          sessionId = input.sessionId;
        }
      } catch { /* Legacy task inputs may not contain conversation context. */ }
    }
    const session = sessionId ? this.projectDb?.query<{ agent_id: string; project_id: string }>(
      'SELECT agent_id, project_id FROM sessions WHERE id = ?', sessionId,
    )[0] : undefined;
    const agentId = task?.agent_id ?? context?.agentId ?? session?.agent_id;
    const verifiedSessionId = session && session.agent_id === agentId && session.project_id === this.currentProjectId
      ? sessionId : undefined;
    this.broadcast(
      JSON.stringify(
        this.makeEnvelope('approval.request', {
          approvalId: approval.approvalId,
          agentId,
          sessionId: verifiedSessionId,
          projectId: task?.project_id ?? (session ? session.project_id : undefined),
          taskId: approval.taskId,
          runId: approval.runId,
          kind: approval.kind,
          toolName: approval.toolName,
          summary: approval.summary,
          payload: approval.payload,
          expiresAt: approval.expiresAt,
          policy: approval.policy,
          notify: approval.notify,
          // B8 §6.4.3: render "<Agent> wants to …" / "Let <Agent> …?" without raw kinds.
          ...(() => {
            const p = approval.payload && typeof approval.payload === 'object' ? approval.payload as { agentName?: unknown; prompt?: unknown } : {};
            const agentName = typeof p.agentName === 'string' ? p.agentName : this.agentDisplayName(agentId);
            return {
              ...(agentName ? { agentName } : {}),
              ...(typeof p.prompt === 'string' ? { prompt: p.prompt } : {}),
            };
          })(),
        }),
      ),
    );
  }

  /**
   * R4: the supervisor mirrors every project's schedules (it arms one alarm for all of them), so a
   * runtime started headless with another project open never drops an alarm.
   */
  private scheduleSyncPayload(): { schedules: ScheduleMirrorEntry[]; nextWake: number | null } {
    const schedules = this.scheduleScopes().flatMap((scope) => scope.manager.getSyncPayload()).sort((a, b) => a.nextRun - b.nextRun);
    const enabled = schedules.filter((s) => s.enabled).map((s) => s.nextRun);
    return { schedules, nextWake: enabled.length > 0 ? Math.min(...enabled) : null };
  }

  /** Push the current schedule mirror to one client (sent at handshake and after every change). */
  private sendScheduleSync(ws: WebSocket): void {
    if (!this.scheduleManager) return;
    const { schedules, nextWake } = this.scheduleSyncPayload();
    ws.send(JSON.stringify(this.makeEnvelope('schedule.sync', { schedules, nextWake, templates: SCHEDULE_TEMPLATES })));
  }

  private makeEnvelope(type: string, payload: any): Envelope {
    this.seq++;
    const env: Envelope = { v: 1, id: randomUUID(), type, ts: Date.now(), seq: this.seq, payload };
    this.remember(env);
    return env;
  }

  /**
   * Record a frame for replay, spilling oversized payloads to disk so the Node
   * heap holds only frame headers. The returned/live envelope keeps its payload.
   */
  private remember(env: Envelope): void {
    let entry: ReplayEntry = env;
    let payloadBytes = 0;
    try {
      payloadBytes = JSON.stringify(env.payload)?.length ?? 0;
    } catch {
      // Unserialisable payload: leave it inline (it cannot be spilled anyway).
      payloadBytes = 0;
    }
    const shouldSpill =
      payloadBytes > MIN_SPILL_BYTES &&
      (payloadBytes > MAX_INLINE_REPLAY_BYTES || this.replayBuffer.length >= REPLAY_SPILL_AFTER_ITEMS);

    if (shouldSpill) {
      const spillFile = this.spillPayload(env);
      if (spillFile) {
        entry = { ...env, payload: null, spillFile };
      }
    }

    this.replayBuffer.push(entry);
    if (this.replayBuffer.length > this.maxReplay) {
      this.discardSpill(this.replayBuffer.shift());
    }
  }

  /** Write a payload to the spill directory; returns the path or null on failure. */
  private spillPayload(env: Envelope): string | null {
    const file = join(this.spillDir, `${env.seq}-${env.id}.json`);
    try {
      mkdirSync(this.spillDir, { recursive: true });
      writeFileSync(file, JSON.stringify(env.payload) ?? 'null', 'utf8');
      this.spilledFiles.add(file);
      return file;
    } catch {
      return null;
    }
  }

  /** Rebuild a replayable envelope, streaming any spilled payload back from disk. */
  private hydrateReplayEntry(entry: ReplayEntry): Envelope {
    if (!entry.spillFile) return entry;
    const { spillFile, ...header } = entry;
    try {
      return { ...header, payload: JSON.parse(readFileSync(spillFile, 'utf8')) };
    } catch {
      // Spill file vanished: replay the header with an empty payload.
      return { ...header, payload: null } as Envelope;
    }
  }

  private discardSpill(entry?: ReplayEntry): void {
    if (!entry?.spillFile) return;
    try {
      rmSync(entry.spillFile, { force: true });
    } catch {
      /* best effort */
    }
    this.spilledFiles.delete(entry.spillFile);
  }

  /** Remove every spilled payload file (connection terminate / runtime shutdown). */
  private clearSpills(): void {
    for (const file of this.spilledFiles) {
      try {
        rmSync(file, { force: true });
      } catch {
        /* best effort */
      }
    }
    this.spilledFiles.clear();
  }

  /** Broadcast a typed frame to every open client. */
  /** Fallback agent when a frame names none: the seeded default if it still exists, else the oldest agent. */
  private defaultAgentId(): string {
    const rows = this.globalDb?.query<{ id: string }>(
      "SELECT id FROM agents ORDER BY (id = 'agent-lead-gen') DESC, enabled DESC, created_at ASC LIMIT 1",
    );
    return rows?.[0]?.id ?? 'agent-lead-gen';
  }

  private broadcastFrame(type: string, payload: unknown) {
    this.broadcast(JSON.stringify(this.makeEnvelope(type, payload)));
  }

  private broadcast(data: string) {
    for (const c of this.clients) {
      if (c.readyState !== WebSocket.OPEN) continue;
      // Non-blocking per-client send with error callback isolation: a slow or failing
      // client cannot stall the broadcast loop or tear down other clients.
      c.send(data, () => {
        // Drop write error for this client; it will reconnect/resume via seq tracking.
      });
    }
  }

  /** Emit `schedule.sync` carrying the mirrored schedule entries to all connected clients. */
  broadcastScheduleSync() {
    if (!this.scheduleManager) return;
    const { schedules: entries, nextWake } = this.scheduleSyncPayload();
    const env = this.makeEnvelope('schedule.sync', { schedules: entries, nextWake, templates: SCHEDULE_TEMPLATES });
    this.broadcast(JSON.stringify(env));
  }

  private sendError(ws: WebSocket, code: number, message: string, retryable: boolean, addToReplay = false) {
    if (addToReplay) {
      const env = this.makeEnvelope('error', { code, message, retryable });
      ws.send(JSON.stringify(env));
    } else {
      const env: Envelope = { v: 1, id: randomUUID(), type: 'error', ts: Date.now(), payload: { code, message, retryable } };
      ws.send(JSON.stringify(env));
    }
  }

  /** Frames currently held for replay (headers only when payloads are spilled). */
  get replayBufferSize(): number {
    return this.replayBuffer.length;
  }

  /** Number of payloads currently spilled to disk. */
  get spilledPayloadCount(): number {
    return this.spilledFiles.size;
  }

  stop() {
    for (const c of this.clients) c.terminate();
    this.clients.clear();
    this.replayBuffer = [];
    this.clearSpills();
    this.wss?.close();
  }
}

function stableResultFingerprint(result: unknown, fallback: string): string {
  try {
    return JSON.stringify(result) ?? fallback;
  } catch {
    return fallback;
  }
}

/** Server id of the tools the loop answers itself (never routed through the gateway). */
export const LOOP_SERVER_ID = 'pa-loop';
/** Longest skill body returned by `skill_read` or a forced skill. */
export const SKILL_BODY_MAX_CHARS = 24_000;
const SKILL_READ_DESCRIPTION = 'Read the full instructions of one skill listed in <skills>. Call it before starting a task the skill covers. Without a name it lists every skill you have.';
const SKILL_READ_SCHEMA = {
  type: 'object',
  properties: { name: { type: 'string', description: 'Skill name exactly as listed in <skills>.' } },
  additionalProperties: false,
};

/** A skill's instructions without its frontmatter, capped. */
export function skillBodyText(content: string): string {
  const body = content.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
  return body.length > SKILL_BODY_MAX_CHARS
    ? `${body.slice(0, SKILL_BODY_MAX_CHARS)}\n[Skill text cut at ${SKILL_BODY_MAX_CHARS} of ${body.length} characters.]`
    : body;
}

const CONTEXT_OVERFLOW_PATTERN = /context[ _-]?length|context[ _-]?window|maximum context|max(?:imum)? tokens? exceeded|too many tokens|prompt is too long|input is too long|token limit|reduce the length|exceeds? the (?:model's )?(?:maximum|max) /i;

/** True when a provider refused the request as too long for the model's context window. */
export function contextOverflowed(error: unknown): boolean {
  const causes = error instanceof AllCandidatesFailedError ? error.failures.map((f) => f.error) : [error];
  return causes.some((cause) => cause instanceof ProviderError
    && (cause.status === 413 || ((cause.status === 400 || cause.status === 422) && CONTEXT_OVERFLOW_PATTERN.test(cause.message))));
}

/** True when a provider refused the request itself, the usual sign that it does not accept tools. */
export function requestWasRejected(error: unknown): boolean {
  const causes = error instanceof AllCandidatesFailedError ? error.failures.map((f) => f.error) : [error];
  return causes.some((cause) => cause instanceof ProviderError && (cause.status === 400 || cause.status === 404 || cause.status === 422));
}

/** Why no model answered, with each provider's own reason, so the owner knows what to change. */
export function modelUnavailableMessage(error: unknown): string {
  const detail = describeRouteFailure(error);
  return detail
    ? `No model answered (${detail}). Check Settings › Providers, or retry.`
    : 'No model route is available. Check provider settings and retry.';
}

/** Plain-language reason a provider key check failed (shown in Settings and by `pa`). */
export function keyTestFailureMessage(e: unknown, timeoutMs: number): string {
  const err = e as { name?: string; message?: string; status?: number | null } | undefined;
  const status = typeof err?.status === 'number' ? err.status : null;
  const text = err?.message ?? String(e);
  if (err?.name === 'AbortError' || /aborted/i.test(text)) {
    return `The provider did not answer within ${Math.round(timeoutMs / 1000)} seconds. Check the connection and try again. The key was not saved.`;
  }
  if (status === null && /fetch failed|ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|network/i.test(text)) {
    return 'Could not reach the provider from the phone (network error). Check the internet connection and try again. The key was not saved.';
  }
  if (status === 401 || status === 403) return 'The provider rejected this key. Check that it is copied in full and still active. It was not saved.';
  if (status === 429) return 'The provider is rate-limiting this key right now. Try again in a minute. It was not saved.';
  if (status === 404) return 'The provider does not offer the model used for the check any more. It was not saved; please report this.';
  if (status !== null && status >= 500) return `The provider had an error (${status}). Try again later. The key was not saved.`;
  return `${text}. The key was not saved.`;
}

