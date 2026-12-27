import { randomUUID } from 'node:crypto';
import type { Approval, ApprovalManager } from '../approval/index.js';
import type { Bridge } from '../bridge/index.js';
import type { BrowserAction, BrowserResult } from './index.js';
import { BrowserTaskStore, type BrowserTask, nextBrowserMode, type BrowserModeTrigger, type BrowserMode } from './tasks.js';
import { wrapUntrusted } from './untrusted.js';
import { resolveDomains, validateUrlPolicy, type DomainScope, type SnapshotJson } from './domains.js';
import {
  ERROR_PAGE_CHARS, clampChars, findInSnapshot, renderActResult, renderSnapshot,
  type ActView, type Anchor, type SnapshotMode,
} from './snapshot-view.js';
import { TAB_ID_PATTERN } from './schemas.js';
import type { Db } from '../db/index.js';
import type { ConfigManager } from '../config/index.js';
import type { NotesManager, Note } from '../memory/index.js';

/** The notes operations browser flows use (site memory). */
export type BrowserNotes = Pick<NotesManager, 'searchNotes' | 'listNotes' | 'createNote' | 'upsertNote'>;

/**
 * Flow notes go to the notes of whichever project is active when they are read or
 * written: a resolver follows project switches; a fixed manager stays where it is.
 */
function resolvingNotes(source: BrowserNotes | (() => BrowserNotes)): BrowserNotes {
  if (typeof source !== 'function') return source;
  return {
    searchNotes: (...a) => source().searchNotes(...a),
    listNotes: (...a) => source().listNotes(...a),
    createNote: (...a) => source().createNote(...a),
    upsertNote: (...a) => source().upsertNote(...a),
  };
}
import type { BundledToolContext, ToolCallContext, ToolCallEvent } from '../mcp/index.js';

/** Context a browser handler receives (B7 §3.1). Absent for legacy direct calls. */
type BrowserCtx = ToolCallContext | BundledToolContext | undefined;

/**
 * Optional in-turn hooks (B7 §3.3). When `awaitDecision` is present and the
 * call carries a chat session (`ctx.sessionId`), open/commit/scope asks block
 * until the owner decides instead of returning `waiting_approval`.
 */
export interface BrowserToolsOptions {
  awaitDecision?: (approvalId: string, signal?: AbortSignal) => Promise<'approved' | 'rejected' | 'expired' | 'aborted'>;
  /** Result of the bridge's single commit replay for an approved browser_commit. */
  awaitCommitResult?: (approvalId: string, timeoutMs: number) => Promise<BrowserResult>;
  /** Tell the bridge an in-turn caller resumes this scope ask itself (no duplicate navigate). */
  claimApproval?: (approvalId: string) => void;
  /** Bound for waiting on task activation after approval (ms). */
  activationTimeoutMs?: number;
  /** Timeout for the first page load after an approved open (ms). */
  firstLoadTimeoutMs?: number;
  /** B8: bound for owner takeover waits (default 15 min). */
  takeoverWaitMs?: number;
  /** B8: poll interval while the owner holds the browser (ms). */
  ownerPollMs?: number;
  /** B8: display name for an agent id (notifications, summaries). */
  agentName?: (agentId: string | null | undefined) => string | undefined;
  /** Bound for the device liveness probe of an owner-held task (ms). */
  livenessProbeMs?: number;
}

function isBlocking(options: BrowserToolsOptions, ctx: BrowserCtx): boolean {
  return Boolean(options.awaitDecision && ctx?.sessionId);
}

/** B8 §6.3 card status values. */
export type BrowserCardStatus = 'waiting' | 'active' | 'needs_you' | 'owner' | 'closed';

/** Card status derived from task state: approval → waiting; PAUSED → needs_you; HUMAN → owner. */
export function browserCardStatus(task: BrowserTask): BrowserCardStatus {
  if (task.status === 'closed' || task.mode === 'CLOSED') return 'closed';
  if (task.status === 'pending') return 'waiting';
  if (task.mode === 'PAUSED') return 'needs_you';
  if (task.mode === 'HUMAN') return 'owner';
  return 'active';
}

/** Record the current page and count distinct pages (origin+path) visited. */
export function recordBrowserPage(task: BrowserTask, url: string | undefined, title: string | undefined): void {
  if (!url) return;
  task.page = { url, title: title ?? (task.page?.url === url ? task.page.title : '') };
  let key = url;
  try { const u = new URL(url); key = u.origin + u.pathname; } catch { /* keep raw */ }
  const visited = task.visited ?? [];
  if (!visited.includes(key)) task.visited = [...visited, key].slice(-50);
}

/** Card event for a task (B8 §6.3); the status is derived unless forced. */
export function browserCardEvent(task: BrowserTask, status?: BrowserCardStatus): Extract<ToolCallEvent, { type: 'browser' }> {
  const url = task.page?.url || task.lastSnapshot?.url || '';
  const title = task.page?.title || task.lastSnapshot?.title || '';
  const resolved = status ?? browserCardStatus(task);
  return {
    type: 'browser',
    taskId: task.taskId,
    domain: task.domains[0] ?? '',
    ...(url ? { url } : {}),
    ...(title ? { title } : {}),
    status: resolved,
    mode: task.mode,
    pages: task.visited?.length ?? 0,
    ...(resolved === 'needs_you' && task.takeoverReason ? { reason: task.takeoverReason } : {}),
    ...(resolved === 'needs_you' && task.takeoverMessage ? { message: task.takeoverMessage } : {}),
  };
}

function emitCard(
  ctx: BrowserCtx,
  task: BrowserTask,
  status: 'waiting' | 'active' | 'closed',
  url?: string,
  title?: string,
): void {
  if (url) recordBrowserPage(task, url, title);
  if (!ctx?.notify) return;
  try {
    // 'active' is refined from the mode (owner / needs_you) at emit time.
    ctx.notify(browserCardEvent(task, status === 'active' ? undefined : status));
  } catch {
    /* a UI sink must never fail a tool call */
  }
}

/** Takeover waits are bounded (B8 §6.2): 15 minutes plus the turn's abort signal. */
export const TAKEOVER_WAIT_MS = 15 * 60_000;

const TASK_NOT_FOUND_TEXT = 'Task not found. Call browser_open to start a new browser task if you still need the browser.';
const TASK_CLOSED_TEXT = 'Task is closed. Call browser_open to start a new browser task if you still need the browser.';

/** Bound for the device liveness probe of an owner-held task (ms). */
export const LIVENESS_PROBE_MS = 5_000;

/**
 * Device errors meaning the task's WebView no longer exists: the supervisor
 * lost the task (`TASK_NOT_FOUND`/`TASK_CLOSED`), the page is gone (`NO_PAGE`),
 * or `:browser` / its renderer died (`BROWSER_HOST_GONE`, `BROWSER_CLOSED`,
 * `RENDERER_GONE`). Typical after an app reinstall, crash or `:browser` restart.
 */
export const STALE_TASK_ERRORS: ReadonlySet<string> = new Set([
  'TASK_NOT_FOUND', 'TASK_CLOSED', 'NO_PAGE', 'BROWSER_HOST_GONE', 'BROWSER_CLOSED', 'RENDERER_GONE',
]);

/** Whether a device result proves the action's task has no live WebView. */
export function isStaleTaskResult(action: BrowserAction, result: BrowserResult): boolean {
  if (result.ok || !action.taskId || !result.error || !STALE_TASK_ERRORS.has(result.error)) return false;
  if (action.action === 'close' || action.action === 'open') return false;
  // `about:back` with no history answers NO_PAGE on a live page.
  if (result.error === 'NO_PAGE' && action.action === 'navigate' && action.url === 'about:back') return false;
  return true;
}

/** `browser.task op:'close'` payload for a task (supervisor registry + live view follow it). */
export function browserTaskCloseFrame(task: BrowserTask): Record<string, unknown> {
  return {
    taskId: task.taskId,
    op: 'close',
    agentId: task.agentId,
    sessionId: task.sessionId,
    goal: task.goal,
    domains: task.domains,
    space: task.space,
    spaceKey: task.spaceKey,
    status: 'closed',
    expiresAt: Date.now(),
    approvalId: task.approvalId,
    httpHosts: task.httpHosts,
  };
}

/**
 * Close a task whose device WebView is gone (restart / stale). Goes through
 * the mode machine (`browser.mode` CLOSED), then broadcasts `browser.task`
 * close. Any blocked takeover wait observes the close and resolves. Returns
 * false when the task was already closed.
 */
export function closeGoneBrowserTask(
  task: BrowserTask,
  taskStore: BrowserTaskStore,
  broadcastFrame: (type: string, payload: unknown) => void,
  reason: 'restart' | 'stale',
): boolean {
  if (task.status === 'closed') return false;
  task.closeReason = reason;
  applyBrowserModeTrigger(task, taskStore, broadcastFrame, { type: 'close', reason });
  task.status = 'closed';
  task.mode = 'CLOSED';
  taskStore.set(task);
  broadcastFrame('browser.task', browserTaskCloseFrame(task));
  return true;
}

/** Whether a task was closed because its WebView is gone. */
export function isGoneTask(task: BrowserTask | undefined): task is BrowserTask {
  return Boolean(task && task.status === 'closed' && task.closeReason);
}

/** Model-facing result for a task whose WebView is gone. */
export function taskGoneResult(taskId: string, reason: 'restart' | 'stale' | undefined): BrowserToolResult {
  const why = reason === 'restart'
    ? 'the runtime restarted, so the browser page behind it no longer exists'
    : 'the browser page behind it no longer exists on the device (the browser restarted or the page was lost)';
  return {
    ok: false,
    taskId,
    status: 'error',
    error: 'TASK_GONE',
    text: `Browser task ${taskId} was closed: ${why}. Do not retry this taskId. Call browser_open to start a new browser task if you still need the browser.`,
  };
}

/**
 * Block until the owner hands the task back (AGENT), stops it (closed), the
 * bound elapses or the turn is aborted. This is owner time: the chat loop
 * shows `waiting_owner` and its guards never see it.
 */
async function waitForHandBack(
  taskId: string,
  taskStore: BrowserTaskStore,
  ctx: BrowserCtx,
  options: BrowserToolsOptions,
): Promise<'agent' | 'closed' | 'timeout' | 'aborted'> {
  const deadline = Date.now() + (options.takeoverWaitMs ?? TAKEOVER_WAIT_MS);
  ctx?.notify?.({ type: 'owner_wait', state: 'waiting', taskId });
  try {
    while (true) {
      if (ctx?.signal?.aborted) return 'aborted';
      const t = taskStore.get(taskId);
      if (!t || t.status === 'closed' || t.mode === 'CLOSED') return 'closed';
      if (t.mode === 'AGENT') return 'agent';
      if (Date.now() > deadline) return 'timeout';
      await new Promise((r) => setTimeout(r, options.ownerPollMs ?? 250));
    }
  } finally {
    ctx?.notify?.({ type: 'owner_wait', state: 'resumed', taskId });
  }
}

/** Consume the owner's hand-back note into the model-facing preamble. */
function handBackPreamble(task: BrowserTask, taskStore: BrowserTaskStore): string {
  const note = task.ownerNote?.trim();
  task.ownerNote = undefined;
  taskStore.set(task);
  return `Owner handed back.${note ? `\nOwner note: ${note}` : ''}`;
}

/** Outcome of an owner-held task for a blocked agent call. */
function ownerOutcomeResult(taskId: string, outcome: 'closed' | 'timeout' | 'aborted'): BrowserToolResult {
  if (outcome === 'closed') return { ok: false, taskId, status: 'error', error: 'REJECTED', text: 'The owner stopped the browser task. Give your final answer with what you have.' };
  if (outcome === 'timeout') return { ok: false, taskId, status: 'timeout', error: 'TAKEOVER_TIMEOUT', text: 'The owner did not hand the browser back in time; the task was closed.' };
  return { ok: false, taskId, status: 'error', error: 'CANCELLED', text: 'The turn was cancelled while the owner had the browser.' };
}

async function waitForOwner(
  options: BrowserToolsOptions,
  ctx: BrowserCtx,
  approvalId: string,
): Promise<'approved' | 'rejected' | 'expired' | 'aborted'> {
  ctx?.notify?.({ type: 'approval_wait', state: 'waiting', approvalId });
  try {
    return await options.awaitDecision!(approvalId, ctx?.signal);
  } finally {
    ctx?.notify?.({ type: 'approval_wait', state: 'resumed', approvalId });
  }
}

function decisionError(decision: 'rejected' | 'expired' | 'aborted'): string {
  return decision === 'expired' ? 'APPROVAL_EXPIRED' : decision === 'aborted' ? 'CANCELLED' : 'REJECTED';
}

/**
 * Task-scoped approval resolver for the browser server (B7 §3.2, M47): an
 * active, unexpired task owned by the calling agent covers navigate/act/
 * takeover with its task approval. Commits, scope changes and downloads are
 * separate asks raised by the handlers themselves.
 */
export function createBrowserApprovalScope(taskStore: BrowserTaskStore) {
  const scoped = new Set(['browser_navigate', 'browser_act', 'browser_tab', 'browser_request_takeover']);
  return (tool: string, args: Record<string, unknown>, ctx: { agentId?: string; sessionId?: string }): string | null => {
    if (!scoped.has(tool)) return null;
    if (typeof args.taskId !== 'string') return null;
    const task = taskStore.get(args.taskId);
    if (!task || task.status !== 'active') return null;
    if (task.expiresAt && Date.now() > task.expiresAt) return null;
    if (!ctx.agentId || task.agentId !== ctx.agentId) return null;
    if (!ctx.sessionId || task.sessionId !== ctx.sessionId) return null;
    return task.approvalId;
  };
}

export interface BrowserToolResult {
  ok: boolean;
  taskId?: string;
  status: 'ok' | 'waiting_approval' | 'waiting_owner' | 'waiting_browser' | 'timeout' | 'error';
  error?: string;
  text: string;
  data?: unknown;
  approvalId?: string;
}

interface BrowserOpenArgs {
  goal: string;
  url: string;
  domains?: string[];
  space?: 'owner' | 'agent' | 'ephemeral';
  durationMin?: number;
}

interface BrowserSnapshotArgs {
  taskId: string;
  mode?: SnapshotMode;
  maxChars?: number;
  /** Start at a ref, a line ("L120") or the first line containing this text. */
  from?: Anchor;
  /** Only the lines around a ref, a line or a text. */
  around?: Anchor;
  /** Fold everything nested deeper than this. */
  depth?: number;
  /** Internal: the snapshot to mark new elements against (defaults to the task's last one). */
  previous?: SnapshotJson | null;
}

interface BrowserFindArgs {
  taskId: string;
  query: string;
}

interface BrowserActArgs {
  taskId: string;
  /** Element ref from the latest snapshot; give this or `text`. */
  ref?: string;
  /** Click by visible text when the element has no ref (kind 'click' only). */
  text?: string;
  kind: 'click' | 'fill' | 'select' | 'check' | 'press' | 'scroll';
  value?: string;
  snapshotId?: string;
}

interface BrowserTabArgs {
  taskId: string;
  op: 'new' | 'switch' | 'close' | 'list';
  url?: string;
  tabId?: string;
}

const BROWSER_SPACES = new Set(['owner', 'agent', 'ephemeral']);
const TAB_OPS = new Set(['new', 'switch', 'close', 'list']);
const TAB_ID_RE = new RegExp(TAB_ID_PATTERN);
const REF_RE = /^(f[0-9]+)?e[0-9]{1,5}$/;

/**
 * Profile key for a Space: the owner's session has none, "agent" is keyed by the
 * agent (its own persistent session), "ephemeral" by the task (deleted on close).
 */
export function browserSpaceKey(space: string | undefined, taskId: string, agentId: string | null | undefined): string | null {
  if (space === 'ephemeral') return taskId;
  if (space === 'agent') return agentId || 'agent';
  return null;
}

interface BrowserNavigateArgs {
  taskId: string;
  url?: string;
  back?: boolean;
}

interface BrowserWaitArgs {
  taskId: string;
  for?: 'load' | 'settle' | 'text' | 'ref';
  value?: string;
  timeoutMs?: number;
}

interface BrowserScreenshotArgs {
  taskId: string;
  maxWidth?: number;
}

interface BrowserRequestTakeoverArgs {
  taskId: string;
  reason: 'login' | 'captcha' | '2fa' | 'consent' | 'payment' | 'other';
  message?: string;
}

interface BrowserCloseArgs {
  taskId: string;
}

type BrowserToolArgs =
  | BrowserOpenArgs
  | BrowserSnapshotArgs
  | BrowserFindArgs
  | BrowserActArgs
  | BrowserTabArgs
  | BrowserNavigateArgs
  | BrowserWaitArgs
  | BrowserScreenshotArgs
  | BrowserRequestTakeoverArgs
  | BrowserCloseArgs;

export function createBrowserTools(
  tunnel: { dispatchAction: (action: BrowserAction) => Promise<BrowserResult>; requestApproval: (input: ApprovalRequest) => Promise<Approval> },
  taskStore: BrowserTaskStore,
  requestApproval: (input: ApprovalRequest) => Promise<Approval>,
  onApprovalDecided: (approval: Approval) => void,
  broadcastFrame: (type: string, payload: unknown) => void,
  notes: BrowserNotes | (() => BrowserNotes),
  configManager: ConfigManager,
  options: BrowserToolsOptions = {},
): Record<string, (args: BrowserToolArgs, ctx?: BrowserCtx) => Promise<BrowserToolResult>> {
  const notesManager = resolvingNotes(notes);
  /**
   * B8 §6.2: while the owner holds the browser, an in-turn call blocks until
   * hand-back and then runs with the owner's note prepended; a stop resolves
   * it as REJECTED. Outside a chat turn the legacy `waiting_owner` holds.
   */
  /**
   * Device-facing tunnel: a result proving the task's WebView is gone (app
   * reinstall, crash, `:browser` restart) closes the task, so it can never be
   * left owner-held or retried forever.
   */
  const deviceTunnel = {
    ...tunnel,
    dispatchAction: async (action: BrowserAction): Promise<BrowserResult> => {
      const result = await tunnel.dispatchAction(action);
      if (isStaleTaskResult(action, result)) {
        const task = taskStore.get(action.taskId!);
        if (task) closeGoneBrowserTask(task, taskStore, broadcastFrame, 'stale');
      }
      return result;
    },
  };

  /**
   * An owner-held (HUMAN/PAUSED) task is only real while its WebView exists.
   * Ask the device with a read-only snapshot; a stale answer closes the task.
   * A timeout or any other answer keeps the existing takeover behaviour.
   */
  const ownerHeldIsGone = async (task: BrowserTask): Promise<boolean> => {
    if (task.status !== 'active' || (task.mode !== 'HUMAN' && task.mode !== 'PAUSED')) return false;
    try {
      await deviceTunnel.dispatchAction({
        actionId: randomUUID(),
        action: 'snapshot',
        taskId: task.taskId,
        options: { mode: 'text', maxChars: 1000 },
        timeoutMs: options.livenessProbeMs ?? LIVENESS_PROBE_MS,
      });
    } catch {
      return false;
    }
    return isGoneTask(taskStore.get(task.taskId));
  };

  /** Turn any outcome on a gone task into the clear "open a new task" result. */
  const goneAware = <A extends { taskId: string }>(fn: (args: A, ctx?: BrowserCtx) => Promise<BrowserToolResult>) =>
    async (args: A, ctx?: BrowserCtx): Promise<BrowserToolResult> => {
      const id = typeof args?.taskId === 'string' ? args.taskId : undefined;
      const before = id ? taskStore.get(id) : undefined;
      if (isGoneTask(before)) return taskGoneResult(before.taskId, before.closeReason);
      if (before && await ownerHeldIsGone(before)) {
        emitCard(ctx, before, 'closed');
        return taskGoneResult(before.taskId, before.closeReason);
      }
      const result = await fn(args, ctx);
      const after = id ? taskStore.get(id) : undefined;
      if (!result.ok && isGoneTask(after)) {
        emitCard(ctx, after, 'closed');
        return taskGoneResult(after.taskId, after.closeReason);
      }
      return result;
    };

  const ownerGated = <A extends { taskId: string }>(fn: (args: A, ctx?: BrowserCtx) => Promise<BrowserToolResult>) =>
    goneAware(async (args: A, ctx?: BrowserCtx): Promise<BrowserToolResult> => {
      const task = typeof args?.taskId === 'string' ? taskStore.get(args.taskId) : undefined;
      if (!task || task.status !== 'active' || task.mode === 'AGENT' || task.mode === 'CLOSED' || !isBlocking(options, ctx)) {
        return fn(args, ctx);
      }
      emitCard(ctx, task, 'active');
      const outcome = await waitForHandBack(task.taskId, taskStore, ctx, options);
      if (outcome !== 'agent') return ownerOutcomeResult(task.taskId, outcome);
      const fresh = taskStore.get(task.taskId) ?? task;
      emitCard(ctx, fresh, 'active');
      const preamble = handBackPreamble(fresh, taskStore);
      const result = await fn(args, ctx);
      return { ...result, text: `${preamble}

${result.text}` };
    });

  return {
    browser_open: async (args: BrowserOpenArgs, ctx?: BrowserCtx) => {
      const result = await handleBrowserOpen(args, taskStore, requestApproval, broadcastFrame, notesManager, configManager, deviceTunnel, ctx, options);
      const opened = result.taskId ? taskStore.get(result.taskId) : undefined;
      if (isGoneTask(opened)) {
        emitCard(ctx, opened, 'closed');
        return { ...taskGoneResult(opened.taskId, opened.closeReason), text: `The browser page for task ${opened.taskId} was lost right after it opened (the browser restarted). Call browser_open again to retry.` };
      }
      return result;
    },
    browser_snapshot: ownerGated(async (args: BrowserSnapshotArgs) => handleBrowserSnapshot(args, taskStore, deviceTunnel, broadcastFrame, notesManager, configManager)),
    browser_find: ownerGated(async (args: BrowserFindArgs) => handleBrowserFind(args, taskStore, deviceTunnel)),
    browser_act: ownerGated(async (args: BrowserActArgs, ctx?: BrowserCtx) => handleBrowserAct(args, taskStore, deviceTunnel, requestApproval, broadcastFrame, ctx, options)),
    browser_navigate: ownerGated(async (args: BrowserNavigateArgs, ctx?: BrowserCtx) => handleBrowserNavigate(args, taskStore, deviceTunnel, requestApproval, broadcastFrame, ctx, options)),
    browser_tab: ownerGated(async (args: BrowserTabArgs, ctx?: BrowserCtx) => handleBrowserTab(args, taskStore, deviceTunnel, requestApproval, broadcastFrame, ctx, options)),
    browser_wait: ownerGated(async (args: BrowserWaitArgs) => handleBrowserWait(args, taskStore, deviceTunnel, broadcastFrame)),
    browser_screenshot: ownerGated(async (args: BrowserScreenshotArgs) => handleBrowserScreenshot(args, taskStore, deviceTunnel, broadcastFrame)),
    browser_request_takeover: goneAware(async (args: BrowserRequestTakeoverArgs, ctx?: BrowserCtx) => handleBrowserRequestTakeover(args, taskStore, deviceTunnel, broadcastFrame, notesManager, configManager, ctx, options)),
    // Closing a gone task is a no-op success for the caller (turn-end cleanup included).
    browser_close: async (args: BrowserCloseArgs, ctx?: BrowserCtx) => handleBrowserClose(args, taskStore, tunnel, broadcastFrame, notesManager, configManager, ctx),
  };
}

interface ApprovalRequest {
  approvalId: string;
  kind: 'browser_task' | 'browser_commit' | 'browser_scope' | 'browser_download';
  toolName: string;
  summary: string;
  payload: unknown;
  policy: 'wake_and_ask' | 'ask' | 'notify';
  notify: boolean;
  originalFillValue?: string;
  /** Owning agent/session so the ask is attributed and shown inline (B7 §3.1). */
  agentId?: string;
  sessionId?: string;
}

/**
 * Apply a mode trigger through the state machine (never a raw overwrite) and
 * broadcast `browser.mode`. Hand-back stores the owner's note for the blocked
 * agent call; CLOSED also closes the task. Returns the new mode or null.
 */
export function applyBrowserModeTrigger(
  task: BrowserTask,
  taskStore: BrowserTaskStore,
  broadcastFrame: (type: string, payload: unknown) => void,
  trigger: BrowserModeTrigger,
  now: number = Date.now(),
): BrowserMode | null {
  const to = nextBrowserMode(task.mode, trigger);
  if (!to) return null;
  task.mode = to;
  if (trigger.type === 'hand_back') {
    task.ownerNote = trigger.note ? trigger.note.slice(0, 200) : undefined;
  }
  if (to !== 'PAUSED') {
    task.takeoverReason = undefined;
    task.takeoverMessage = undefined;
  }
  if (to === 'CLOSED') task.status = 'closed';
  taskStore.set(task);
  broadcastFrame('browser.mode', {
    taskId: task.taskId,
    mode: to,
    reason: modeReason(trigger),
    note: 'note' in trigger && trigger.note ? trigger.note : undefined,
    at: now,
  });
  return to;
}

/** `browser.mode` reason word for a trigger (shared BrowserModePayload vocabulary). */
function modeReason(trigger: BrowserModeTrigger): string {
  switch (trigger.type) {
    case 'owner_takeover':
    case 'owner_opens_browser': return 'owner';
    case 'auth_wall': return 'auth_wall';
    case 'agent_request_takeover': return 'agent_request';
    case 'hand_back': return 'hand_back';
    case 'paused_timeout':
    case 'human_idle_timeout': return 'timeout';
    case 'close': return trigger.reason === 'owner_stop' ? 'stop' : trigger.reason ?? 'close';
  }
}

function transitionTaskMode(
  task: BrowserTask,
  taskStore: BrowserTaskStore,
  broadcastFrame: (type: string, payload: unknown) => void,
  trigger: BrowserModeTrigger,
): BrowserMode | null {
  return applyBrowserModeTrigger(task, taskStore, broadcastFrame, trigger);
}

async function handleBrowserOpen(
  args: BrowserOpenArgs,
  taskStore: BrowserTaskStore,
  requestApproval: (input: ApprovalRequest) => Promise<Approval>,
  broadcastFrame: (type: string, payload: unknown) => void,
  notesManager: BrowserNotes,
  configManager: ConfigManager,
  tunnel?: { dispatchAction: (action: BrowserAction) => Promise<BrowserResult> },
  ctx?: BrowserCtx,
  options: BrowserToolsOptions = {},
): Promise<BrowserToolResult> {
  if (typeof args.goal !== 'string' || args.goal.length < 3 || args.goal.length > 300) {
    return { ok: false, status: 'error', error: 'INVALID_ARGUMENTS', text: 'goal must be 3-300 characters' };
  }
  if (typeof args.url !== 'string' || args.url.length > 2048) {
    return { ok: false, status: 'error', error: 'INVALID_ARGUMENTS', text: 'url must be a string up to 2048 characters' };
  }
  if (args.space !== undefined && !BROWSER_SPACES.has(args.space)) {
    return { ok: false, status: 'error', error: 'INVALID_ARGUMENTS', text: 'space must be "owner" (the owner\'s session), "agent" (your own session) or "ephemeral" (incognito)' };
  }

  const domainScope = resolveDomains(args.url, args.domains);
  if (!domainScope.ok) {
    return { ok: false, status: 'error', error: 'INVALID_ARGUMENTS', text: domainScope.error! };
  }

  const urlPolicy = validateUrlPolicy(args.url, domainScope.domains);
  if (!urlPolicy.ok) {
    return { ok: false, status: 'error', error: urlPolicy.error!, text: `URL policy: ${urlPolicy.error}` };
  }

  if (taskStore.countNonClosed() >= 2) {
    return { ok: false, status: 'error', error: 'TASK_LIMIT', text: 'Maximum of 2 open browser tasks' };
  }

  const taskId = randomUUID();
  const durationMin = Math.min(Math.max(1, args.durationMin ?? 15), 60);
  const approvalId = randomUUID();
  const space = args.space ?? 'owner';
  const now = Date.now();
  const expiresAt = now + durationMin * 60_000;

  const task: BrowserTask = {
    taskId,
    agentId: ctx?.agentId ?? null,
    sessionId: ctx?.sessionId ?? null,
    goal: args.goal,
    domains: domainScope.domains,
    space,
    spaceKey: browserSpaceKey(space, taskId, ctx?.agentId),
    status: 'pending',
    approvalId,
    createdAt: now,
    expiresAt,
    lastSnapshot: null,
    mode: 'AGENT',
    httpHosts: ownerHttpHosts(configManager),
  };
  taskStore.set(task);

  const approval = await requestApproval({
    approvalId,
    kind: 'browser_task',
    toolName: 'browser_task',
    summary: `Agent wants to use the browser: ${args.goal} · ${domainScope.domains.join(', ')} · ${durationMin} min${space === 'ephemeral' ? ' · incognito' : space === 'agent' ? ' · agent\'s own session' : ''}`,
    payload: {
      taskId, goal: args.goal, domains: domainScope.domains, space, durationMin, url: args.url,
      ...(ctx?.agentId ? { agentId: ctx.agentId } : {}),
      ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
    },
    policy: 'wake_and_ask',
    notify: true,
    ...(ctx?.agentId ? { agentId: ctx.agentId } : {}),
    ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
  });

  // Pending, or approved on the spot because the owner already allowed these sites in this chat:
  // either way the in-turn path waits for the page and returns the first snapshot.
  if ((approval.status === 'pending' || approval.status === 'approved') && tunnel && isBlocking(options, ctx)) {
    return blockingOpen(args, task, domainScope.domains, taskStore, tunnel, broadcastFrame, notesManager, configManager, ctx, options);
  }

  if (approval.status === 'approved' || approval.status === 'edited') {
    // Owner edits are merged into approval.payload by the ApprovalManager.
    const editedPayload = approval.status === 'edited' ? approval.payload as { domains?: string[]; durationMin?: number } | undefined : undefined;
    if (editedPayload?.domains) {
      const revalidated = resolveDomains(args.url, editedPayload.domains);
      if (revalidated.ok) task.domains = revalidated.domains;
    }
    if (editedPayload?.durationMin) {
      const dm = Math.min(Math.max(1, editedPayload.durationMin), 60);
      task.expiresAt = now + dm * 60_000;
    }
    task.status = 'active';
    taskStore.set(task);
  } else if (approval.status !== 'pending') {
    task.status = 'closed';
    taskStore.set(task);
    return {
      ok: false,
      taskId,
      status: 'error',
      error: 'REJECTED',
      text: `The owner declined browsing ${domainScope.domains.join(', ')}.`,
    };
  } else {
    return {
      ok: true,
      taskId,
      status: 'waiting_approval',
      approvalId,
      text: `Waiting for the owner to approve browsing ${domainScope.domains.join(', ')} for "${args.goal}".`,
    };
  }

  let text = `Waiting for the owner to approve browsing ${domainScope.domains.join(', ')} for "${args.goal}".`;
  if (task.status === 'active' && isSiteMemoryEnabled(configManager) && !task.flowHintShown) {
    task.flowHintShown = true;
    taskStore.set(task);
    text += renderFlowHint(task.domains[0] ?? '', getFlowHints(notesManager, task.domains[0] ?? '', task.goal));
  }
  return {
    ok: true,
    taskId,
    status: 'waiting_approval',
    approvalId,
    text,
  };
}

/**
 * In-turn open (B7 §3.3): wait for the owner, then for the first page load,
 * and return the first snapshot so the model never polls an unapproved task.
 */
async function blockingOpen(
  args: BrowserOpenArgs,
  task: BrowserTask,
  domains: string[],
  taskStore: BrowserTaskStore,
  tunnel: { dispatchAction: (action: BrowserAction) => Promise<BrowserResult> },
  broadcastFrame: (type: string, payload: unknown) => void,
  notesManager: BrowserNotes,
  configManager: ConfigManager,
  ctx: BrowserCtx,
  options: BrowserToolsOptions,
): Promise<BrowserToolResult> {
  const taskId = task.taskId;
  emitCard(ctx, task, 'waiting', args.url);
  const decision = await waitForOwner(options, ctx, task.approvalId);
  if (decision !== 'approved') {
    const current = taskStore.get(taskId) ?? task;
    current.status = 'closed';
    taskStore.set(current);
    emitCard(ctx, current, 'closed');
    return {
      ok: false,
      taskId,
      status: 'error',
      error: decisionError(decision),
      text: decision === 'aborted'
        ? 'The turn was cancelled before the owner decided.'
        : decision === 'expired'
        ? `The browsing request for ${domains.join(', ')} expired without a decision.`
        : `The owner declined browsing ${domains.join(', ')}.`,
    };
  }
  // The bridge activates the task and dispatches `open` on approval; wait for it.
  const deadline = Date.now() + (options.activationTimeoutMs ?? 3_000);
  let active = taskStore.get(taskId) ?? task;
  while (active.status !== 'active' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
    active = taskStore.get(taskId) ?? task;
  }
  if (active.status !== 'active') {
    return { ok: false, taskId, status: 'error', error: 'OPEN_FAILED', text: 'The browser task was approved but did not start.' };
  }
  try {
    await tunnel.dispatchAction({
      actionId: randomUUID(),
      action: 'wait',
      taskId,
      options: { waitFor: 'load' },
      timeoutMs: options.firstLoadTimeoutMs ?? 15_000,
    });
  } catch {
    /* a slow first load is reported through the snapshot below */
  }
  const snap = await handleBrowserSnapshot({ taskId }, taskStore, tunnel, broadcastFrame, notesManager, configManager);
  const fresh = taskStore.get(taskId) ?? active;
  const data = (snap.data ?? {}) as { url?: string; title?: string; id?: string };
  emitCard(ctx, fresh, 'active', data.url || args.url, data.title);
  const header = `Approved · ${fresh.domains.join(', ')}`;
  return {
    ok: true,
    taskId,
    status: 'ok',
    approvalId: fresh.approvalId,
    text: snap.ok
      ? `${header}\n\n${snap.text}`
      : `${header}\nThe first snapshot is not available yet (${snap.error ?? 'unknown'}); call browser_snapshot.`,
    data: { taskId, domains: fresh.domains, url: data.url ?? args.url, title: data.title ?? '', snapshotId: data.id ?? '', elementCount: Array.isArray((snap.data as { elements?: unknown[] } | undefined)?.elements) ? (snap.data as { elements: unknown[] }).elements.length : 0 },
  };
}

/** Why a task cannot be read or acted on right now, or null when it can. */
function taskNotUsable(taskId: string, task: BrowserTask | undefined, taskStore: BrowserTaskStore): BrowserToolResult | null {
  if (!task) return { ok: false, taskId, status: 'error', error: 'TASK_NOT_FOUND', text: TASK_NOT_FOUND_TEXT };
  if (task.status === 'closed') return { ok: false, taskId, status: 'error', error: 'TASK_CLOSED', text: TASK_CLOSED_TEXT };
  if (task.expiresAt && Date.now() > task.expiresAt) {
    task.status = 'closed';
    taskStore.set(task);
    return { ok: false, taskId, status: 'error', error: 'TASK_EXPIRED', text: 'Task expired' };
  }
  if (task.status !== 'active') return { ok: false, taskId, status: 'waiting_approval', error: 'APPROVAL_REQUIRED', text: 'Task not approved' };
  if (task.mode !== 'AGENT') return { ok: false, taskId, status: 'waiting_owner', error: 'TAKEOVER_ACTIVE', text: 'Owner has taken over the browser' };
  return null;
}

/** A device snapshot as the runtime keeps it: with an id, a source host and an element list. */
export function normalizeSnapshot(raw: Partial<SnapshotJson> | undefined, task: BrowserTask, resultText?: string): SnapshotJson {
  const r = raw ?? {};
  const url = r.url ?? '';
  let source = r.source ?? '';
  if (!source) {
    try { source = new URL(url).hostname; } catch { source = task.domains[0] ?? ''; }
  }
  return {
    ...r,
    id: r.id ?? r.snapshotId ?? '',
    source,
    url,
    title: r.title ?? '',
    text: r.text ?? resultText ?? '',
    elements: Array.isArray(r.elements) ? r.elements : [],
    authWall: r.authWall ?? false,
  };
}

/** The structured part of a snapshot for `data`: the tree and text go to the model as text only. */
function snapshotData(snapshot: SnapshotJson): Record<string, unknown> {
  return { ...snapshot, text: undefined, tree: undefined, collapsed: undefined };
}

/**
 * Ask the device for the page as it is now and keep it as the task's last snapshot. The device
 * always sends the whole (bounded) page; what the model gets of it is decided here.
 */
async function takeSnapshot(
  task: BrowserTask,
  taskStore: BrowserTaskStore,
  tunnel: { dispatchAction: (action: BrowserAction) => Promise<BrowserResult> },
): Promise<{ ok: true; snapshot: SnapshotJson; previous: SnapshotJson | null } | { ok: false; error: string }> {
  const result = await tunnel.dispatchAction({
    actionId: randomUUID(),
    action: 'snapshot',
    taskId: task.taskId,
    options: { mode: 'tree' },
  });
  if (!result.ok) return { ok: false, error: result.error ?? 'SNAPSHOT_FAILED' };
  // Device sends { snapshotId, url, elements, tree, … } in resultJson (and legacy page text in resultText).
  const snapshot = normalizeSnapshot(result.resultJson as Partial<SnapshotJson> | undefined, task, result.resultText);
  const previous = task.lastSnapshot;
  task.lastSnapshot = snapshot;
  recordBrowserPage(task, snapshot.url, snapshot.title);
  taskStore.set(task);
  return { ok: true, snapshot, previous };
}

/** Page content for the model: wrapped as untrusted, with our own notices after it. */
function pageText(snapshot: SnapshotJson, body: string, notice: string): string {
  return wrapUntrusted(snapshot.source, snapshot.id, body) + (notice ? `\n${notice}` : '');
}

async function handleBrowserSnapshot(
  args: BrowserSnapshotArgs,
  taskStore: BrowserTaskStore,
  tunnel: { dispatchAction: (action: BrowserAction) => Promise<BrowserResult> },
  broadcastFrame: (type: string, payload: unknown) => void,
  notesManager?: BrowserNotes,
  configManager?: ConfigManager,
): Promise<BrowserToolResult> {
  const task = taskStore.get(args.taskId);
  const unusable = taskNotUsable(args.taskId, task, taskStore);
  if (unusable || !task) return unusable!;

  const taken = await takeSnapshot(task, taskStore, tunnel);
  if (!taken.ok) {
    return { ok: false, taskId: args.taskId, status: 'error', error: taken.error, text: `Snapshot failed: ${taken.error}` };
  }
  const { snapshot } = taken;
  const view = renderSnapshot(snapshot, {
    mode: args.mode,
    from: args.from,
    around: args.around,
    depth: typeof args.depth === 'number' ? args.depth : undefined,
    maxChars: clampChars(args.maxChars),
    previous: args.previous !== undefined ? args.previous : taken.previous,
  });
  if (!view.ok) {
    return { ok: false, taskId: args.taskId, status: 'error', error: 'NOT_ON_PAGE', text: view.error ?? 'Not on the page.', data: snapshotData(snapshot) };
  }

  let text = pageText(snapshot, view.body, view.notice);
  if (notesManager && isSiteMemoryEnabled(configManager) && !task.flowHintShown) {
    task.flowHintShown = true;
    taskStore.set(task);
    text += renderFlowHint(task.domains[0] ?? '', getFlowHints(notesManager, task.domains[0] ?? '', task.goal));
  }

  return {
    ok: true,
    taskId: args.taskId,
    status: 'ok',
    text,
    data: snapshotData(snapshot),
  };
}

/** Search the current page instead of reading all of it. */
async function handleBrowserFind(
  args: BrowserFindArgs,
  taskStore: BrowserTaskStore,
  tunnel: { dispatchAction: (action: BrowserAction) => Promise<BrowserResult> },
): Promise<BrowserToolResult> {
  const task = taskStore.get(args.taskId);
  const unusable = taskNotUsable(args.taskId, task, taskStore);
  if (unusable || !task) return unusable!;
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  if (!query) return { ok: false, taskId: args.taskId, status: 'error', error: 'INVALID_ARGUMENTS', text: 'query must be text to look for on the page.' };
  if (query.length > 200) return { ok: false, taskId: args.taskId, status: 'error', error: 'INVALID_ARGUMENTS', text: 'query must be at most 200 characters.' };

  const taken = await takeSnapshot(task, taskStore, tunnel);
  if (!taken.ok) {
    return { ok: false, taskId: args.taskId, status: 'error', error: taken.error, text: `Find failed: ${taken.error}` };
  }
  const { snapshot } = taken;
  const found = findInSnapshot(snapshot, query, taken.previous);
  const data = { url: snapshot.url, title: snapshot.title, snapshotId: snapshot.id, query, matches: found.matches, shown: found.shown, collapsedMatches: found.hidden ?? 0 };
  if (found.matches === 0 && (found.hidden ?? 0) > 0) {
    return { ok: true, taskId: args.taskId, status: 'ok', text: `Found ${JSON.stringify(query)} only in collapsed parts of the page:\n${pageText(snapshot, found.body, found.notice)}`, data };
  }
  if (found.matches === 0) return { ok: true, taskId: args.taskId, status: 'ok', text: found.notice, data };
  const head = `${found.matches} line${found.matches === 1 ? '' : 's'} match${found.matches === 1 ? 'es' : ''} ${JSON.stringify(query)}${found.shown < found.matches ? `, first ${found.shown} shown` : ''} (> marks a match, L-numbers are page lines):`;
  return { ok: true, taskId: args.taskId, status: 'ok', text: `${head}\n${pageText(snapshot, found.body, found.notice)}`, data };
}

async function handleBrowserAct(
  args: BrowserActArgs,
  taskStore: BrowserTaskStore,
  tunnel: { dispatchAction: (action: BrowserAction) => Promise<BrowserResult> },
  requestApproval: (input: ApprovalRequest) => Promise<Approval>,
  broadcastFrame: (type: string, payload: unknown) => void,
  ctx?: BrowserCtx,
  options: BrowserToolsOptions = {},
): Promise<BrowserToolResult> {
  const task = taskStore.get(args.taskId);
  const unusable = taskNotUsable(args.taskId, task, taskStore);
  if (unusable || !task) return unusable!;

  const target = validateActTarget(args);
  if (!target.ok) {
    return { ok: false, taskId: args.taskId, status: 'error', error: 'INVALID_ARGUMENTS', text: target.text };
  }
  if (args.kind === 'fill' && (!args.value || args.value.length === 0)) {
    return { ok: false, taskId: args.taskId, status: 'error', error: 'INVALID_ARGUMENTS', text: 'fill requires a non-empty value' };
  }
  const byText = !args.ref && typeof args.text === 'string';

  const action: BrowserAction = {
    actionId: randomUUID(),
    action: 'act',
    taskId: args.taskId,
    ...(args.ref ? { ref: args.ref } : {}),
    kind: args.kind,
    value: args.value,
    snapshotId: args.snapshotId,
    options: byText ? { allowCommit: false, text: args.text } : { allowCommit: false },
    approvalId: task.approvalId,
    // The device answers inside this budget (PAGE_UNRESPONSIVE / NEEDS_BROWSER); the bridge waits longer.
    timeoutMs: ACT_DEVICE_TIMEOUT_MS,
  };
  const actStartedAt = Date.now();
  const result = await tunnel.dispatchAction(action);
  // A text click resolves to a ref on the device (also on errors such as a commit ask).
  const resolved = (result.resultJson ?? {}) as { ref?: string; name?: string; candidates?: Array<{ ref: string; role: string; name: string; inViewport?: boolean }>; newTab?: string };
  const effectiveRef = args.ref ?? (typeof resolved.ref === 'string' && REF_RE.test(resolved.ref) ? resolved.ref : undefined);
  const refArgs: BrowserActArgs = { ...args, ref: effectiveRef };

  if (!result.ok) {
    const error = result.error ?? 'UNKNOWN';
    if (byText && (error === 'TEXT_NOT_FOUND' || error === 'AMBIGUOUS_TEXT')) {
      task.lastActionSuccessful = false;
      taskStore.set(task);
      return { ok: false, taskId: args.taskId, status: 'error', error, text: textMatchFailure(args.text!, error, resolved.candidates), data: resolved.candidates ? { candidates: resolved.candidates } : undefined };
    }
    if (error === 'COMMIT_REQUIRES_APPROVAL') {
      if (!effectiveRef) {
        return { ok: false, taskId: args.taskId, status: 'error', error, text: 'This click needs owner approval, but the element could not be identified. Take a browser_snapshot and act by ref.' };
      }
      // Create browser_commit approval - return waiting_approval, bridge will handle re-dispatch on owner approval
      const commitApprovalId = randomUUID();
      let targetElement = task.lastSnapshot?.elements.find(e => e.ref === effectiveRef);
      if (!targetElement && byText) {
        // The bridge replays a commit by ref against a fresh snapshot; record this ref's role/name first.
        await handleBrowserSnapshot({ taskId: args.taskId, mode: 'interactive' }, taskStore, tunnel, broadcastFrame);
        task.lastSnapshot = (taskStore.get(args.taskId) ?? task).lastSnapshot;
        targetElement = task.lastSnapshot?.elements.find(e => e.ref === effectiveRef);
      }
      const elementName = targetElement?.name ?? resolved.name ?? 'element';
      const elementRole = targetElement?.role ?? '';
      const redactedValue = args.kind === 'fill' ? '[redacted]' : (args.value ?? '');
      const fieldsSummary = getFilledFieldsSummary(task.lastSnapshot?.elements, effectiveRef, args.kind, args.value);
      const url = task.lastSnapshot?.source ?? 'unknown';
      const snapshotId = task.lastSnapshot?.snapshotId;
      // Strip query/fragment from URL per spec (origin+path only)
      const approvedUrl = task.lastSnapshot?.url ? new URL(task.lastSnapshot.url).origin + new URL(task.lastSnapshot.url).pathname : '';
      // Pass original fill value for replay (transient, not persisted)
      const originalFillValue = args.kind === 'fill' ? args.value : undefined;

      await requestApproval({
        approvalId: commitApprovalId,
        kind: 'browser_commit',
        toolName: 'browser_act',
        summary: `Agent wants to commit: ${args.kind} on "${elementName}"`,
        payload: {
          taskId: args.taskId,
          ref: effectiveRef,
          kind: args.kind,
          value: redactedValue, // Only redacted value in durable payload
          elementName,
          elementRole,
          url,
          fieldsSummary,
          snapshotId,
          approvedUrl,
        },
        policy: 'wake_and_ask',
        notify: true,
        // Pass original fill value transiently via callback context
        // This is handled by Bridge.requestApproval storing it separately
        originalFillValue,
        ...(task.agentId ? { agentId: task.agentId } : {}),
        ...(task.sessionId ? { sessionId: task.sessionId } : {}),
      });

      if (isBlocking(options, ctx)) {
        // B7 §3.3: wait for the owner; the bridge performs the single,
        // revalidated commit replay and hands its result back here.
        const decision = await waitForOwner(options, ctx, commitApprovalId);
        if (decision !== 'approved') {
          return {
            ok: false,
            taskId: args.taskId,
            status: 'error',
            error: decisionError(decision),
            text: decision === 'expired' ? 'Commit approval expired' : decision === 'aborted' ? 'Turn cancelled before the commit was decided' : `The owner declined: ${args.kind} on "${elementName}"`,
          };
        }
        const replay = options.awaitCommitResult
          ? await options.awaitCommitResult(commitApprovalId, 60_000)
          : { actionId: commitApprovalId, ok: false, error: 'COMMIT_RESULT_UNAVAILABLE' } as BrowserResult;
        if (!replay.ok) {
          const err = replay.error ?? 'COMMIT_FAILED';
          return { ok: false, taskId: args.taskId, status: 'error', error: err, text: commitFailureText(replay, args.kind, elementName) };
        }
        const rawAfter = (replay.resultJson as { after?: Partial<SnapshotJson> } | undefined)?.after;
        const fresh = taskStore.get(args.taskId) ?? task;
        const done = commitDoneText(args.kind, elementName);
        if (rawAfter) {
          const replayAfter = normalizeSnapshot(rawAfter, fresh);
          const view = renderActResult(fresh.lastSnapshot, replayAfter);
          fresh.lastSnapshot = replayAfter;
          pushFlowStep(fresh, buildActStep(refArgs, targetElement));
          taskStore.set(fresh);
          if (view.verdict === 'navigated') emitCard(ctx, fresh, 'active', replayAfter.url, replayAfter.title);
          return { ok: true, taskId: args.taskId, status: 'ok', text: `${done}\n${actViewText(replayAfter, view)}`, data: actData(view, replayAfter) };
        }
        return { ok: true, taskId: args.taskId, status: 'ok', text: done, data: replay.resultJson };
      }

      return {
        ok: false,
        taskId: args.taskId,
        status: 'waiting_approval',
        error: 'COMMIT_REQUIRES_APPROVAL',
        approvalId: commitApprovalId,
        text: 'This action requires owner approval (commit)',
      };
    }
    task.lastActionSuccessful = false;
    taskStore.set(task);
    const detail = typeof (result.resultJson as { detail?: unknown } | undefined)?.detail === 'string'
      ? (result.resultJson as { detail: string }).detail
      : undefined;
    let message = actFailureText(error, refArgs, resolved.name, detail);
    if (error === 'STALE_REF' || error === 'REF_NOT_FOUND' || error === 'NOT_INTERACTABLE') {
      if (error === 'NOT_INTERACTABLE') {
        // A link that cannot be tapped can still be opened by its address.
        const href = linkTarget((result.resultJson as { href?: unknown } | undefined)?.href)
          ?? linkTarget(task.lastSnapshot?.elements.find((e) => e.ref === effectiveRef)?.href);
        if (href) message += ` It is a link to ${href}: browser_navigate there instead of tapping it.`;
      }
      // Like Playwright MCP: hand back the page as it is now, so the next act uses live refs.
      // Bounded: the elements only, with what is new since the last snapshot marked.
      const previous = task.lastSnapshot;
      const fresh = await handleBrowserSnapshot({ taskId: args.taskId, mode: 'interactive', maxChars: ERROR_PAGE_CHARS, previous }, taskStore, tunnel, broadcastFrame);
      if (fresh.ok && fresh.text) {
        return { ok: false, taskId: args.taskId, status: 'error', error, text: `${message}\n\nThe page now (act on these refs; * = new since your last snapshot):\n${fresh.text}`, data: fresh.data };
      }
    }
    return { ok: false, taskId: args.taskId, status: 'error', error, text: message };
  }

  const done = result.resultJson as { act?: { ref?: string; name?: string }; after?: Partial<SnapshotJson>; newTab?: string };
  const after = { ...done, after: normalizeSnapshot(done.after, task) };
  const actedRef = args.ref ?? after.act?.ref;
  const before = task.lastSnapshot;
  // A click that opened a new tab reports that tab's page; it is not a change of the old page.
  const view = renderActResult(before, after.after, { newTab: after.newTab });
  task.lastSnapshot = after.after;
  const actedEl = (before?.elements ?? []).find((e) => e.ref === actedRef);
  pushFlowStep(task, buildActStep({ ...args, ref: actedRef }, actedEl ?? (byText ? { ref: actedRef ?? '', role: '', name: after.act?.name ?? args.text ?? '' } : undefined)));
  taskStore.set(task);
  if (view.verdict === 'navigated') emitCard(ctx, task, 'active', after.after.url, after.after.title);

  const notes: string[] = [];
  // Name what was acted on: an unchanged page returns no element lines to tell it from.
  const actedName = after.act?.name ?? actedEl?.name ?? (byText ? args.text : undefined);
  if (actedRef && actedName && args.kind !== 'scroll') {
    notes.push(`${ACT_DONE_WORDS[args.kind] ?? 'Acted on'} [${actedRef}] "${actedName.length > 60 ? `${actedName.slice(0, 59)}…` : actedName}"${byText ? ' (matched by text)' : ''}.`);
  }
  const refound = (after.act as { refound?: unknown } | undefined)?.refound;
  if (refound === 'name' || refound === 'position') {
    notes.push(`[${actedRef}] had been re-rendered by the page; found it again by its role and ${refound === 'name' ? 'name' : 'position among identical elements'}.`);
  }
  const scrolled = scrollNote((after.act as { scroll?: unknown } | undefined)?.scroll);
  if (scrolled) notes.push(scrolled);
  if (after.newTab) notes.push(`The click opened a new tab ${after.newTab}; it is now the active tab (browser_tab op "switch" to go back).`);
  // The device blocked where this click tried to go (outside the approved sites): say so, or the
  // agent sees "clicked" with an unchanged page and has no idea why.
  const blocked = (taskStore.get(args.taskId) ?? task).lastBlocked;
  if (blocked && blocked.at >= actStartedAt - 1000) {
    notes.push(blocked.detail.toLowerCase().includes('scope')
      ? `The click tried to open ${blocked.url}, which is outside this task's sites (${task.domains.join(', ')}), so it was blocked. To go there, call browser_navigate with that URL; the owner is asked first.`
      : `The click tried to open ${blocked.url}, which was blocked (${blocked.detail}).`);
  }
  return {
    ok: true,
    taskId: args.taskId,
    status: 'ok',
    text: (notes.length ? notes.join('\n') + '\n' : '') + actViewText(after.after, view),
    data: { ...actData(view, after.after), ...(after.newTab ? { newTab: after.newTab } : {}) },
  };
}

async function handleBrowserNavigate(
  args: BrowserNavigateArgs,
  taskStore: BrowserTaskStore,
  tunnel: { dispatchAction: (action: BrowserAction) => Promise<BrowserResult> },
  requestApproval: (input: ApprovalRequest) => Promise<Approval>,
  broadcastFrame: (type: string, payload: unknown) => void,
  ctx?: BrowserCtx,
  options: BrowserToolsOptions = {},
): Promise<BrowserToolResult> {
  const task = taskStore.get(args.taskId);
  if (!task) return { ok: false, taskId: args.taskId, status: 'error', error: 'TASK_NOT_FOUND', text: TASK_NOT_FOUND_TEXT };
  if (task.status === 'closed') return { ok: false, taskId: args.taskId, status: 'error', error: 'TASK_CLOSED', text: TASK_CLOSED_TEXT };
  if (task.expiresAt && Date.now() > task.expiresAt) {
    task.status = 'closed';
    taskStore.set(task);
    return { ok: false, taskId: args.taskId, status: 'error', error: 'TASK_EXPIRED', text: 'Task expired' };
  }
  if (task.status !== 'active') return { ok: false, taskId: args.taskId, status: 'waiting_approval', error: 'APPROVAL_REQUIRED', text: 'Task not approved' };
  if (task.mode !== 'AGENT') return { ok: false, taskId: args.taskId, status: 'waiting_owner', error: 'TAKEOVER_ACTIVE', text: 'Owner has taken over the browser' };

  let action: BrowserAction;
  if (args.back) {
    action = {
      actionId: randomUUID(),
      action: 'navigate',
      taskId: args.taskId,
      url: 'about:back',
      approvalId: task.approvalId,
    };
  } else {
    if (!args.url) return { ok: false, taskId: args.taskId, status: 'error', error: 'INVALID_ARGUMENTS', text: 'url is required' };
    const urlPolicy = validateUrlPolicy(args.url, task.domains);
    if (!urlPolicy.ok) {
      // Check if it's an out-of-scope domain
      if (urlPolicy.error === 'OUT_OF_SCOPE') {
        const scopeApprovalId = randomUUID();
        const host = extractHost(args.url);
        const approval = await requestApproval({
          approvalId: scopeApprovalId,
          kind: 'browser_scope',
          toolName: 'browser_navigate',
          summary: `Agent wants to navigate to ${host} (outside allowed domains)`,
          payload: {
            taskId: args.taskId,
            url: args.url,
            domain: host,
            currentDomains: task.domains,
          },
          policy: 'wake_and_ask',
          notify: true,
          ...(task.agentId ? { agentId: task.agentId } : {}),
          ...(task.sessionId ? { sessionId: task.sessionId } : {}),
        });

        if (approval.status === 'pending' && isBlocking(options, ctx)) {
          // B7 §3.3: this call resumes the navigation itself once the bridge
          // has widened the task scope, so the bridge must not re-dispatch it.
          options.claimApproval?.(scopeApprovalId);
          const decision = await waitForOwner(options, ctx, scopeApprovalId);
          if (decision !== 'approved') {
            return {
              ok: false,
              taskId: args.taskId,
              status: 'error',
              error: decisionError(decision),
              text: decision === 'expired' ? 'Scope approval expired' : decision === 'aborted' ? 'Turn cancelled before the owner decided' : `The owner declined navigating to ${host}`,
            };
          }
          const widened = taskStore.get(args.taskId) ?? task;
          const recheck = validateUrlPolicy(args.url, widened.domains);
          if (!recheck.ok) {
            return { ok: false, taskId: args.taskId, status: 'error', error: recheck.error!, text: `Navigation blocked after approval: ${recheck.error}` };
          }
          action = {
            actionId: randomUUID(),
            action: 'navigate',
            taskId: args.taskId,
            url: args.url,
            approvalId: widened.approvalId,
          };
        } else if (approval.status === 'approved' || approval.status === 'edited') {
          // Add the new domain to the task
          const editedPayload = (approval as any).editedPayload as { domain?: string } | undefined;
          const newDomain = editedPayload?.domain ?? host;
          if (!task.domains.includes(newDomain)) {
            task.domains.push(newDomain);
            taskStore.set(task);
            // Broadcast task update
            // This will be handled by the bridge when it receives the approval decision
          }
          // Retry the navigation
          action = {
            actionId: randomUUID(),
            action: 'navigate',
            taskId: args.taskId,
            url: args.url,
            approvalId: task.approvalId,
          };
        } else {
          return {
            ok: false,
            taskId: args.taskId,
            status: 'waiting_approval',
            error: 'OUT_OF_SCOPE',
            approvalId: scopeApprovalId,
            text: approval.status === 'expired' ? 'Scope approval expired' : 'Navigation to new domain rejected by owner',
          };
        }
      } else {
        return { ok: false, taskId: args.taskId, status: 'error', error: urlPolicy.error!, text: `Navigation blocked: ${urlPolicy.error}` };
      }
    } else {
      action = {
        actionId: randomUUID(),
        action: 'navigate',
        taskId: args.taskId,
        url: args.url,
        approvalId: task.approvalId,
      };
    }
  }

  const result = await tunnel.dispatchAction(action);
  if (!result.ok) {
    return { ok: false, taskId: args.taskId, status: 'error', error: result.error ?? 'LOAD_FAILED', text: `Navigation failed: ${result.error}` };
  }

  task.lastSnapshot = null;
  taskStore.set(task);

  const resultJson = result.resultJson as { url: string; title: string };
  pushFlowStep(task, buildNavigateStep(args.url));
  task.lastActionSuccessful = true;
  taskStore.set(task);
  emitCard(ctx, task, 'active', resultJson?.url, resultJson?.title);
  return {
    ok: true,
    taskId: args.taskId,
    status: 'ok',
    text: `Navigated to ${resultJson.url}\nTitle: ${resultJson.title}`,
    data: resultJson,
  };
}

function extractHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return 'unknown';
  }
}

/** browser_act needs exactly one target: a snapshot ref, or visible text for a click. */
export function validateActTarget(args: { ref?: unknown; text?: unknown; kind?: unknown }): { ok: true } | { ok: false; text: string } {
  const hasRef = typeof args.ref === 'string' && args.ref.length > 0;
  const hasText = typeof args.text === 'string' && args.text.trim().length > 0;
  if (hasRef && hasText) return { ok: false, text: 'Give either ref or text, not both.' };
  if (!hasRef && !hasText) {
    if (args.kind === 'scroll') return { ok: true }; // no target: scroll the page
    return { ok: false, text: 'Give the element ref from the latest snapshot, or text to click by visible text.' };
  }
  if (hasRef && !REF_RE.test(args.ref as string)) return { ok: false, text: `Invalid ref "${String(args.ref)}"; use a ref like e12 from the latest snapshot.` };
  if (hasText && args.kind !== 'click') return { ok: false, text: 'text works with kind "click" only; for other kinds act by ref.' };
  if (hasText && (args.text as string).length > 200) return { ok: false, text: 'text must be at most 200 characters.' };
  return { ok: true };
}

/** Device budget for one browser_act; the bridge waits this plus its grace, so the device answers first. */
export const ACT_DEVICE_TIMEOUT_MS = 25_000;

/**
 * Result text for an approved commit that went through: plainly done, and not to be repeated
 * (an agent that clicked Submit again after "Approved and committed." raised a second commit ask).
 */
export function commitDoneText(kind: string | undefined, elementName: string): string {
  const what = kind === 'press'
    ? 'The key press in the form went through'
    : kind === 'click' || kind === undefined
      ? `The click on "${elementName}" went through`
      : `The ${kind} on "${elementName}" went through`;
  const again = kind === 'press' ? 'press it again' : `${kind === 'click' || kind === undefined ? 'click' : kind} "${elementName}" again`;
  return `Approved and committed. ${what} once; this step is done. Do not ${again} unless the page below shows an error.`;
}

/** Result text for an approved commit whose replay failed, saying whether it may have run. */
export function commitFailureText(replay: BrowserResult & { text?: string }, kind: string | undefined, elementName: string): string {
  if (replay.text) return `Approved commit did not run: ${replay.text}`;
  const err = replay.error ?? 'COMMIT_FAILED';
  const r = (replay.resultJson ?? {}) as { detail?: unknown; ran?: unknown };
  const target = `${kind ?? 'click'} on "${elementName}"`;
  if (err === 'NEEDS_BROWSER') return `Approved commit did not run: the phone screen is off or locked, so the ${target} did not happen. Ask the owner to unlock the phone, then try again.`;
  if (err === 'PAGE_UNRESPONSIVE' && r.ran === 'yes') return `The owner approved and the ${target} ran, but the page did not answer afterwards. Take a browser_snapshot to see the result; do not repeat it unless the page shows an error.`;
  if (err === 'PAGE_UNRESPONSIVE' && r.ran === 'no') return `Approved commit did not run: the page did not answer, so the ${target} did not happen.`;
  if (err === 'PAGE_UNRESPONSIVE' || err === 'TIMEOUT' || err === 'COMMIT_RESULT_TIMEOUT') {
    return `The owner approved the ${target}, but the browser did not confirm it in time, so it may or may not have gone through. Take a browser_snapshot to check before repeating it.`;
  }
  return `Approved commit did not run: ${typeof r.detail === 'string' ? r.detail : err}`;
}

/** Model-facing text for a browser_act the page refused, with the page script's reason when it gave one. */
export function actFailureText(error: string, args: { ref?: string; kind?: string }, name?: string, detail?: string): string {
  const target = args.ref ? `[${args.ref}]${name ? ` "${name}"` : ''}` : 'the page';
  const verb = args.kind === 'fill' ? 'fill in' : args.kind ?? 'act on';
  switch (error) {
    case 'STALE_REF':
    case 'REF_NOT_FOUND':
      return `Could not ${verb} ${target}: ${detail ?? 'it is not on the page any more'}. Refs are only good for the page they came from: use a ref from the page below, or take a new browser_snapshot.`;
    case 'NOT_INTERACTABLE':
      return `Could not ${verb} ${target}: ${detail ?? 'it cannot be used right now'}.`;
    case 'INVALID_ARGUMENTS':
      return detail ? `Invalid arguments: ${detail}.` : 'Action failed: INVALID_ARGUMENTS';
    case 'SENSITIVE_FIELD':
      return `Not filling ${target}: it is a password, payment or one-time-code field. Ask the owner to take over (browser_request_takeover).`;
    case 'NEEDS_BROWSER':
      return `Could not ${verb} ${target}: ${detail ?? 'the phone screen is off or locked, so the action did not run'}. The owner was asked to unlock the phone; try again in a moment.`;
    case 'PAGE_UNRESPONSIVE':
      return `Could not confirm the ${args.kind ?? 'action'} on ${target}: ${detail ?? 'the page did not answer'}.`;
    case 'TIMEOUT':
      return `The browser did not answer in time for the ${args.kind ?? 'action'} on ${target}, so it may or may not have run. Take a browser_snapshot to check before repeating it.`;
    default:
      return detail ? `Action failed: ${error} (${detail})` : `Action failed: ${error}`;
  }
}

/** One line on where a scroll ended, so the agent knows whether there is more to see. */
export function scrollNote(raw: unknown): string | undefined {
  const s = raw as { target?: unknown; from?: unknown; to?: unknown; max?: unknown; atTop?: unknown; atEnd?: unknown } | undefined;
  if (!s || typeof s.to !== 'number' || typeof s.from !== 'number') return undefined;
  const where = s.target === 'page' || typeof s.target !== 'string' ? 'the page' : s.target;
  const edge = s.atEnd === true ? ' (reached the end)' : s.atTop === true ? ' (at the top)' : '';
  if (s.to === s.from) return `Scrolled ${where}: it did not move${edge || ''}; position ${s.to}px of ${s.max}px.`;
  return `Scrolled ${where} from ${s.from}px to ${s.to}px of ${s.max}px${edge}.`;
}

/** Model-facing result of a click-by-text that found nothing or several elements. */
export function textMatchFailure(
  text: string,
  error: string,
  candidates?: Array<{ ref: string; role: string; name: string; inViewport?: boolean }>,
): string {
  if (error === 'TEXT_NOT_FOUND') {
    return `No visible element with text "${text}". Take a browser_snapshot (mode "interactive") to see what is clickable, or scroll and try again.`;
  }
  const list = (candidates ?? []).map((c) => `[${c.ref}] ${c.role} "${c.name}"${c.inViewport === false ? ' (offscreen)' : ''}`).join('\n');
  return `Several elements match "${text}". Act by ref on the one you mean, or use more specific text:\n${list}`;
}

/** Validate browser_tab arguments before anything reaches the device. */
export function validateTabArgs(args: { op?: unknown; tabId?: unknown; url?: unknown }): { ok: true } | { ok: false; text: string } {
  if (typeof args.op !== 'string' || !TAB_OPS.has(args.op)) return { ok: false, text: 'op must be "new", "switch", "close" or "list".' };
  if (args.tabId !== undefined && (typeof args.tabId !== 'string' || !TAB_ID_RE.test(args.tabId))) {
    return { ok: false, text: `Invalid tabId "${String(args.tabId)}"; use an id like t2 from browser_tab op "list".` };
  }
  if (args.op === 'switch' && args.tabId === undefined) return { ok: false, text: 'op "switch" needs tabId.' };
  if (args.url !== undefined) {
    if (args.op !== 'new') return { ok: false, text: 'url is only used with op "new" (use browser_navigate to load a page in the active tab).' };
    if (typeof args.url !== 'string' || args.url.length === 0 || args.url.length > 2048) return { ok: false, text: 'url must be a string up to 2048 characters.' };
  }
  return { ok: true };
}

const TAB_OP_ERRORS: Record<string, string> = {
  TAB_LIMIT: 'Tab limit reached (a task holds at most 4 tabs and the phone a few in total). Close a tab with browser_tab op "close" first.',
  TAB_NOT_FOUND: 'No such tab. Use browser_tab op "list" to see the open tabs.',
  LAST_TAB: 'This is the task\'s last tab. Use browser_close to finish the task instead.',
  TAB_IN_LIVE_VIEW: 'The owner is watching this tab in the live view; it cannot be closed now.',
  SPACE_UNSUPPORTED: 'This phone\'s WebView cannot open another tab in this session (needs Android System WebView 124+).',
};

async function handleBrowserTab(
  args: BrowserTabArgs,
  taskStore: BrowserTaskStore,
  tunnel: { dispatchAction: (action: BrowserAction) => Promise<BrowserResult> },
  requestApproval: (input: ApprovalRequest) => Promise<Approval>,
  broadcastFrame: (type: string, payload: unknown) => void,
  ctx?: BrowserCtx,
  options: BrowserToolsOptions = {},
): Promise<BrowserToolResult> {
  const task = taskStore.get(args.taskId);
  if (!task) return { ok: false, taskId: args.taskId, status: 'error', error: 'TASK_NOT_FOUND', text: TASK_NOT_FOUND_TEXT };
  if (task.status === 'closed') return { ok: false, taskId: args.taskId, status: 'error', error: 'TASK_CLOSED', text: TASK_CLOSED_TEXT };
  if (task.expiresAt && Date.now() > task.expiresAt) {
    task.status = 'closed';
    taskStore.set(task);
    return { ok: false, taskId: args.taskId, status: 'error', error: 'TASK_EXPIRED', text: 'Task expired' };
  }
  if (task.status !== 'active') return { ok: false, taskId: args.taskId, status: 'waiting_approval', error: 'APPROVAL_REQUIRED', text: 'Task not approved' };
  if (task.mode !== 'AGENT') return { ok: false, taskId: args.taskId, status: 'waiting_owner', error: 'TAKEOVER_ACTIVE', text: 'Owner has taken over the browser' };

  const valid = validateTabArgs(args);
  if (!valid.ok) return { ok: false, taskId: args.taskId, status: 'error', error: 'INVALID_ARGUMENTS', text: valid.text };

  // A new tab's URL follows the same domain rules as browser_navigate: a new site is a scope ask.
  if (args.op === 'new' && args.url) {
    const policy = validateUrlPolicy(args.url, task.domains);
    if (!policy.ok && policy.error !== 'OUT_OF_SCOPE') {
      return { ok: false, taskId: args.taskId, status: 'error', error: policy.error!, text: `New tab blocked: ${policy.error}` };
    }
    if (!policy.ok) {
      const host = extractHost(args.url);
      const scopeApprovalId = randomUUID();
      const approval = await requestApproval({
        approvalId: scopeApprovalId,
        kind: 'browser_scope',
        toolName: 'browser_tab',
        summary: `Agent wants to open ${host} in a new tab (outside allowed domains)`,
        // No `url`: the bridge must not resume this as a navigation of the active tab.
        payload: { taskId: args.taskId, domain: host, currentDomains: task.domains, tabUrl: args.url },
        policy: 'wake_and_ask',
        notify: true,
        ...(task.agentId ? { agentId: task.agentId } : {}),
        ...(task.sessionId ? { sessionId: task.sessionId } : {}),
      });
      if (approval.status === 'pending' && isBlocking(options, ctx)) {
        options.claimApproval?.(scopeApprovalId);
        const decision = await waitForOwner(options, ctx, scopeApprovalId);
        if (decision !== 'approved') {
          return {
            ok: false,
            taskId: args.taskId,
            status: 'error',
            error: decisionError(decision),
            text: decision === 'expired' ? 'Scope approval expired' : decision === 'aborted' ? 'Turn cancelled before the owner decided' : `The owner declined opening ${host}`,
          };
        }
        const widened = taskStore.get(args.taskId) ?? task;
        const recheck = validateUrlPolicy(args.url, widened.domains);
        if (!recheck.ok) return { ok: false, taskId: args.taskId, status: 'error', error: recheck.error!, text: `New tab blocked after approval: ${recheck.error}` };
      } else if (approval.status === 'approved' || approval.status === 'edited') {
        if (!task.domains.includes(host)) {
          task.domains.push(host);
          taskStore.set(task);
        }
      } else {
        return {
          ok: false,
          taskId: args.taskId,
          status: 'waiting_approval',
          error: 'OUT_OF_SCOPE',
          approvalId: scopeApprovalId,
          text: approval.status === 'pending'
            ? `Waiting for the owner to allow ${host}; call browser_tab op "new" again once approved.`
            : approval.status === 'expired' ? 'Scope approval expired' : `The owner declined opening ${host}`,
        };
      }
    }
  }

  const result = await tunnel.dispatchAction({
    actionId: randomUUID(),
    action: 'tab',
    taskId: args.taskId,
    ...(args.op === 'new' && args.url ? { url: args.url } : {}),
    options: { op: args.op, ...(args.tabId ? { tabId: args.tabId } : {}) },
    approvalId: task.approvalId,
    timeoutMs: 30_000,
  });
  if (!result.ok) {
    const error = result.error ?? 'TAB_FAILED';
    return { ok: false, taskId: args.taskId, status: 'error', error, text: TAB_OP_ERRORS[error] ?? `Tab ${args.op} failed: ${error}` };
  }

  const data = (result.resultJson ?? {}) as { activeTabId?: string | null; tabId?: string; tabs?: Array<{ tabId: string; url: string; title: string; active: boolean }> };
  const tabs = Array.isArray(data.tabs) ? data.tabs : [];
  const active = tabs.find((t) => t.active);
  if (args.op !== 'list') {
    // The active page changed: refs from the previous tab's snapshot no longer apply.
    task.lastSnapshot = null;
    taskStore.set(task);
    if (active?.url) emitCard(ctx, task, 'active', active.url, active.title);
  }
  const lead = args.op === 'new'
    ? `Opened tab ${data.tabId ?? active?.tabId ?? ''}; it is now active. Take a browser_snapshot to read it.`
    : args.op === 'switch'
      ? `Switched to tab ${active?.tabId ?? args.tabId}. Take a browser_snapshot to read it.`
      : args.op === 'close'
        ? `Closed the tab. Active tab: ${active?.tabId ?? 'none'}.`
        : `${tabs.length} tab${tabs.length === 1 ? '' : 's'} open.`;
  return {
    ok: true,
    taskId: args.taskId,
    status: 'ok',
    text: `${lead}\nTabs (* = active):\n${result.resultText ?? ''}`,
    data: { activeTabId: data.activeTabId ?? active?.tabId ?? null, tabs },
  };
}

async function handleBrowserWait(
  args: BrowserWaitArgs,
  taskStore: BrowserTaskStore,
  tunnel: { dispatchAction: (action: BrowserAction) => Promise<BrowserResult> },
  broadcastFrame: (type: string, payload: unknown) => void,
): Promise<BrowserToolResult> {
  const task = taskStore.get(args.taskId);
  if (!task) return { ok: false, taskId: args.taskId, status: 'error', error: 'TASK_NOT_FOUND', text: TASK_NOT_FOUND_TEXT };
  if (task.status === 'closed') return { ok: false, taskId: args.taskId, status: 'error', error: 'TASK_CLOSED', text: TASK_CLOSED_TEXT };
  if (task.expiresAt && Date.now() > task.expiresAt) {
    task.status = 'closed';
    taskStore.set(task);
    return { ok: false, taskId: args.taskId, status: 'error', error: 'TASK_EXPIRED', text: 'Task expired' };
  }
  if (task.status !== 'active') return { ok: false, taskId: args.taskId, status: 'waiting_approval', error: 'APPROVAL_REQUIRED', text: 'Task not approved' };
  if (task.mode !== 'AGENT') return { ok: false, taskId: args.taskId, status: 'waiting_owner', error: 'TAKEOVER_ACTIVE', text: 'Owner has taken over the browser' };

  const waitFor = args.for ?? 'settle';
  const timeoutMs = Math.min(Math.max(500, args.timeoutMs ?? 10000), 30000);
  // "text" and "ref" need something to wait for; without it the wait could only ever time out.
  if ((waitFor === 'text' || waitFor === 'ref') && !(typeof args.value === 'string' && args.value.trim())) {
    return { ok: false, taskId: args.taskId, status: 'error', error: 'INVALID_ARGUMENTS',
      text: `browser_wait for "${waitFor}" needs value: the ${waitFor === 'text' ? 'text to appear' : 'ref to appear'}. To wait for the page to finish loading, use for: "settle".` };
  }

  const action: BrowserAction = {
    actionId: randomUUID(),
    action: 'wait',
    taskId: args.taskId,
    options: { waitFor, waitValue: args.value },
    timeoutMs,
  };
  const result = await tunnel.dispatchAction(action);

  if (!result.ok) {
    return { ok: false, taskId: args.taskId, status: 'error', error: result.error ?? 'TIMEOUT', text: `Wait failed: ${result.error}` };
  }

  return {
    ok: true,
    taskId: args.taskId,
    status: 'ok',
    text: result.resultText ?? 'Wait satisfied',
    data: result.resultJson,
  };
}

async function handleBrowserScreenshot(
  args: BrowserScreenshotArgs,
  taskStore: BrowserTaskStore,
  tunnel: { dispatchAction: (action: BrowserAction) => Promise<BrowserResult> },
  broadcastFrame: (type: string, payload: unknown) => void,
): Promise<BrowserToolResult> {
  const task = taskStore.get(args.taskId);
  if (!task) return { ok: false, taskId: args.taskId, status: 'error', error: 'TASK_NOT_FOUND', text: TASK_NOT_FOUND_TEXT };
  if (task.status === 'closed') return { ok: false, taskId: args.taskId, status: 'error', error: 'TASK_CLOSED', text: TASK_CLOSED_TEXT };
  if (task.expiresAt && Date.now() > task.expiresAt) {
    task.status = 'closed';
    taskStore.set(task);
    return { ok: false, taskId: args.taskId, status: 'error', error: 'TASK_EXPIRED', text: 'Task expired' };
  }
  if (task.status !== 'active') return { ok: false, taskId: args.taskId, status: 'waiting_approval', error: 'APPROVAL_REQUIRED', text: 'Task not approved' };
  if (task.mode !== 'AGENT') return { ok: false, taskId: args.taskId, status: 'waiting_owner', error: 'TAKEOVER_ACTIVE', text: 'Owner has taken over the browser' };

  const maxWidth = Math.min(Math.max(240, args.maxWidth ?? 720), 1080);
  const action: BrowserAction = {
    actionId: randomUUID(),
    action: 'screenshot',
    taskId: args.taskId,
    options: { maxWidth },
  };
  const result = await tunnel.dispatchAction(action);

  if (!result.ok) {
    return { ok: false, taskId: args.taskId, status: 'error', error: result.error ?? 'SCREENSHOT_FAILED', text: `Screenshot failed: ${result.error}` };
  }

  const resultJson = result.resultJson as { path: string; width: number; height: number };
  return {
    ok: true,
    taskId: args.taskId,
    status: 'ok',
    text: `Screenshot saved: ${resultJson.path} (${resultJson.width}x${resultJson.height}). Use browser_snapshot for text.`,
    data: resultJson,
  };
}

const TAKEOVER_REASON_WORDS: Record<string, string> = {
  login: 'log in', captcha: 'solve a CAPTCHA', '2fa': 'enter a 2FA code', consent: 'accept a consent prompt', payment: 'complete a payment', other: 'help',
};

async function handleBrowserRequestTakeover(
  args: BrowserRequestTakeoverArgs,
  taskStore: BrowserTaskStore,
  tunnel: { dispatchAction: (action: BrowserAction) => Promise<BrowserResult> },
  broadcastFrame: (type: string, payload: unknown) => void,
  notesManager?: BrowserNotes,
  configManager?: ConfigManager,
  ctx?: BrowserCtx,
  options: BrowserToolsOptions = {},
): Promise<BrowserToolResult> {
  const task = taskStore.get(args.taskId);
  if (!task) return { ok: false, taskId: args.taskId, status: 'error', error: 'TASK_NOT_FOUND', text: TASK_NOT_FOUND_TEXT };
  if (task.status === 'closed') return { ok: false, taskId: args.taskId, status: 'error', error: 'TASK_CLOSED', text: TASK_CLOSED_TEXT };
  if (task.expiresAt && Date.now() > task.expiresAt) {
    task.status = 'closed';
    taskStore.set(task);
    return { ok: false, taskId: args.taskId, status: 'error', error: 'TASK_EXPIRED', text: 'Task expired' };
  }
  if (task.status !== 'active') return { ok: false, taskId: args.taskId, status: 'waiting_approval', error: 'APPROVAL_REQUIRED', text: 'Task not approved' };
  const blocking = isBlocking(options, ctx);
  if (task.mode !== 'AGENT' && !blocking) return { ok: false, taskId: args.taskId, status: 'waiting_owner', error: 'TAKEOVER_ACTIVE', text: 'Owner has taken over the browser' };

  if (task.mode === 'AGENT') {
    if (args.reason === 'payment') task.paymentTakeover = true;
    task.takeoverReason = args.reason;
    task.takeoverMessage = args.message?.slice(0, 200);
    taskStore.set(task);
    // Transition to PAUSED via the mode state machine.
    transitionTaskMode(task, taskStore, broadcastFrame, { type: 'agent_request_takeover', message: args.message });
    // Notification payload (supervisor posts it with the task deep link).
    const agentName = options.agentName?.(task.agentId) ?? 'The agent';
    const domain = task.page?.url ? safeHost(task.page.url) : task.domains[0] ?? '';
    const reasonWord = args.reason ?? 'other';
    broadcastFrame('browser.takeover', {
      taskId: args.taskId,
      reason: args.reason,
      message: args.message,
      agentId: task.agentId,
      agentName,
      sessionId: task.sessionId,
      domain,
      url: task.page?.url ?? task.lastSnapshot?.url ?? '',
      notificationTitle: `${agentName} needs you in the browser — ${reasonWord} on ${domain}`,
      notificationText: args.message ? args.message : `${agentName} needs you to ${TAKEOVER_REASON_WORDS[reasonWord] ?? 'help'} on ${domain}.`,
      deepLink: `pocketagents://browser/${args.taskId}`,
    });
  }

  if (!blocking) {
    return {
      ok: true,
      taskId: args.taskId,
      status: 'waiting_owner',
      text: `Requested takeover: ${args.reason}${args.message ? ` — ${args.message}` : ''}`,
    };
  }

  // B8 §6.2: block in the turn until hand-back / stop / bound / abort.
  emitCard(ctx, taskStore.get(args.taskId) ?? task, 'active');
  const outcome = await waitForHandBack(args.taskId, taskStore, ctx, options);
  if (outcome !== 'agent') {
    const current = taskStore.get(args.taskId) ?? task;
    if (outcome === 'timeout') applyBrowserModeTrigger(current, taskStore, broadcastFrame, { type: 'paused_timeout' });
    emitCard(ctx, current, outcome === 'aborted' ? 'active' : 'closed');
    return ownerOutcomeResult(args.taskId, outcome);
  }
  const fresh = taskStore.get(args.taskId) ?? task;
  const preamble = handBackPreamble(fresh, taskStore);
  const snap = await handleBrowserSnapshot({ taskId: args.taskId }, taskStore, tunnel, broadcastFrame, notesManager as BrowserNotes, configManager as ConfigManager);
  const after = taskStore.get(args.taskId) ?? fresh;
  const data = (snap.data ?? {}) as { url?: string; title?: string };
  emitCard(ctx, after, 'active', data.url, data.title);
  return {
    ok: true,
    taskId: args.taskId,
    status: 'ok',
    text: snap.ok
      ? `${preamble}\n\n${snap.text}`
      : `${preamble}\nA fresh snapshot is not available (${snap.error ?? 'unknown'}); call browser_snapshot.`,
    data: snap.data,
  };
}

function safeHost(url: string): string {
  try { return new URL(url).hostname; } catch { return ''; }
}

async function handleBrowserClose(
  args: BrowserCloseArgs,
  taskStore: BrowserTaskStore,
  tunnel: { dispatchAction: (action: BrowserAction) => Promise<BrowserResult> },
  broadcastFrame: (type: string, payload: unknown) => void,
  notesManager: BrowserNotes,
  configManager: ConfigManager,
  ctx?: BrowserCtx,
): Promise<BrowserToolResult> {
  const task = taskStore.get(args.taskId);
  if (!task) return { ok: false, taskId: args.taskId, status: 'error', error: 'TASK_NOT_FOUND', text: TASK_NOT_FOUND_TEXT };
  if (task.status === 'closed') return { ok: false, taskId: args.taskId, status: 'error', error: 'TASK_CLOSED', text: TASK_CLOSED_TEXT };

  const action: BrowserAction = {
    actionId: randomUUID(),
    action: 'close',
    taskId: args.taskId,
  };
  const result = await tunnel.dispatchAction(action);

  task.status = 'closed';
  // Transition mode to CLOSED via mode machine
  transitionTaskMode(task, taskStore, broadcastFrame, { type: 'close', reason: 'browser_close' });
  taskStore.set(task);
  emitCard(ctx, task, 'closed', task.lastSnapshot?.url, task.lastSnapshot?.title);

  // B6 site memory: record a reusable flow on a successful close. Never fail a close because of it.
  try {
    recordBrowserFlow(task, notesManager, configManager);
  } catch {
    /* site memory recording is best-effort */
  }

  return {
    ok: true,
    taskId: args.taskId,
    status: 'ok',
    text: 'Browser task closed',
    data: result.resultJson,
  };
}

function getFilledFieldsSummary(
  elements: SnapshotJson['elements'] | undefined,
  actedRef: string,
  actedKind: string,
  actedValue?: string,
): string[] {
  if (!elements) return [];
  const actedElement = elements.find(e => e.ref === actedRef);
  if (!actedElement) return [];

  // Find the form containing the acted element
  // We'll approximate by finding all fillable elements that might be in the same form
  // For now, return the acted element's name if it's a fill
  const summary: string[] = [];
  if (actedKind === 'fill') {
    summary.push(actedElement.name);
  }
  // Also include other filled fields in the snapshot (those with non-empty values)
  for (const el of elements) {
    if (el.ref !== actedRef && el.value && el.value.length > 0) {
      summary.push(el.name);
    }
  }
  return summary;
}

const ACT_DONE_WORDS: Record<string, string> = {
  click: 'Clicked',
  fill: 'Filled',
  select: 'Chose in',
  check: 'Toggled',
  press: 'Pressed the key in',
};

/** An http(s) address worth offering to browser_navigate, or undefined. */
function linkTarget(href: unknown): string | undefined {
  return typeof href === 'string' && /^https?:\/\//i.test(href) ? href : undefined;
}

/** The action verdict, then the page part (delta or page) wrapped as untrusted content. */
function actViewText(after: SnapshotJson, view: ActView): string {
  return view.head + (view.body ? `\n${pageText(after, view.body, view.notice)}` : view.notice ? `\n${view.notice}` : '');
}

function actData(view: ActView, after: SnapshotJson): Record<string, unknown> {
  return {
    changeSummary: { verdict: view.verdict, added: view.added, removed: view.removed, changed: view.changed, fullPage: view.fullPage, url: after.url, title: after.title },
    after: snapshotData(after),
  };
}

/** site_memory defaults to on; an explicit stored "false" disables recording and hints. */
function isSiteMemoryEnabled(configManager: ConfigManager | undefined): boolean {
  if (!configManager) return false;
  const raw = configManager.getConfig('browser.site_memory');
  if (raw === null) return true;
  try {
    return JSON.parse(raw) === true;
  } catch {
    return true;
  }
}

function normalizeGoal(goal: string): string {
  return goal
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[.,!?;:()'"–—-]/g, '');
}

function stripUrlQuery(urlPath: string): string {
  try {
    const u = new URL(urlPath);
    return u.origin + u.pathname;
  } catch {
    // relative path (e.g. '/search?q=x'): drop query and fragment
    let cut = urlPath.length;
    const q = urlPath.indexOf('?');
    const f = urlPath.indexOf('#');
    if (q !== -1) cut = Math.min(cut, q);
    if (f !== -1) cut = Math.min(cut, f);
    return urlPath.slice(0, cut);
  }
}

function buildActStep(
  args: BrowserActArgs,
  actedEl: SnapshotJson['elements'][number] | undefined,
): BrowserFlowStep {
  let valueTemplate: string | undefined;
  if (args.kind === 'fill') {
    valueTemplate = '{{input}}';
  } else if (args.kind === 'select' || args.kind === 'check' || args.kind === 'scroll') {
    valueTemplate = args.value;
  }
  return {
    action: 'act',
    role: actedEl?.role ?? '',
    name: actedEl?.name ?? '',
    kind: args.kind,
    ...(valueTemplate !== undefined ? { valueTemplate } : {}),
  };
}

function buildNavigateStep(url: string): BrowserFlowStep {
  let urlPath: string | undefined;
  try {
    const u = new URL(url);
    urlPath = u.origin + u.pathname;
  } catch {
    /* keep urlPath unset for unparseable URLs */
  }
  return { action: 'navigate', role: '', name: '', kind: 'navigate', ...(urlPath !== undefined ? { urlPath } : {}) };
}

function pushFlowStep(task: BrowserTask, step: BrowserFlowStep): void {
  const steps = [...(task.steps ?? []), step].slice(0, 30);
  task.steps = steps;
  task.lastActionSuccessful = true;
}

function getFlowHints(notesManager: BrowserNotes, domain: string, goal: string): Note[] {
  const normGoal = normalizeGoal(goal);
  const candidates = notesManager.searchNotes(normGoal, { limit: 10 }).filter((n) => n.source === 'agent');
  const matched: Note[] = [];
  for (const note of candidates) {
    if (!note.tags.includes('browser_flow')) continue;
    try {
      const body = JSON.parse(note.body);
      if (body.domain === domain && normalizeGoal(String(body.goal ?? '')) === normGoal) matched.push(note);
    } catch {
      /* skip malformed flow notes */
    }
    if (matched.length >= 2) break;
  }
  return matched;
}

function renderFlowHint(domain: string, notes: Note[]): string {
  if (notes.length === 0) return '';
  const lines: string[] = [`\nKnown flows for ${domain}:`];
  let n = 1;
  for (const note of notes) {
    try {
      const body = JSON.parse(note.body);
      const steps: BrowserFlowStep[] = body.steps ?? [];
      const stepTexts = steps
        .map((s, i) => {
          const suffix = s.valueTemplate !== undefined ? ` with ${s.valueTemplate}` : '';
          if (s.action === 'navigate') return `${i + 1}. navigate ${s.urlPath ?? ''}${suffix}`;
          return `${i + 1}. ${s.kind} ${s.role} "${s.name}"${suffix}`;
        })
        .join('\n    ');
      lines.push(` ${n}. ${body.goal} (${body.domain}) — uses ${body.uses ?? 1}\n    ${stepTexts}`);
    } catch {
      /* skip malformed flow notes */
    }
    n++;
  }
  return lines.join('\n');
}

function recordBrowserFlow(
  task: BrowserTask,
  notesManager: BrowserNotes,
  configManager: ConfigManager,
): void {
  if (!isSiteMemoryEnabled(configManager)) return;
  if (!task.lastActionSuccessful) return;
  if (task.paymentTakeover) return;
  const rawSteps = task.steps ?? [];
  if (rawSteps.length === 0) return;

  const domain = task.domains[0] ?? '';
  const goal = task.goal;
  const normGoal = normalizeGoal(goal);
  const now = Date.now();
  const steps = rawSteps.map((s) =>
    s.action === 'navigate' ? { ...s, urlPath: stripUrlQuery(s.urlPath ?? '') } : s,
  );
  const flow = { domain, goal, steps, outcome: 'success' as const, updatedAt: now, uses: 1 };
  const id = `flow:${domain}:${normGoal}`;

  const existing = findExistingFlow(notesManager, domain, normGoal);
  if (existing) {
    try {
      const body = JSON.parse(existing.body);
      body.uses = (body.uses ?? 1) + 1;
      body.steps = flow.steps;
      body.updatedAt = now;
      notesManager.upsertNote({
        id: existing.id,
        title: existing.title,
        body: JSON.stringify(body),
        tags: existing.tags,
        source: existing.source as Note['source'],
      });
    } catch {
      /* fall through to create */
      notesManager.createNote({ id, title: `Browser flow: ${domain}`, body: JSON.stringify(flow), tags: ['browser_flow'], source: 'agent' });
    }
  } else {
    notesManager.createNote({ id, title: `Browser flow: ${domain}`, body: JSON.stringify(flow), tags: ['browser_flow'], source: 'agent' });
  }
}

function findExistingFlow(notesManager: BrowserNotes, domain: string, normGoal: string): Note | undefined {
  const notes = notesManager.listNotes({ tag: 'browser_flow', source: 'agent' });
  for (const note of notes) {
    try {
      const body = JSON.parse(note.body);
      if (body.domain === domain && normalizeGoal(String(body.goal ?? '')) === normGoal) return note;
    } catch {
      /* skip malformed flow notes */
    }
  }
  return undefined;
}

/* ------------------------------------------------------------------ */
/* B8 §6.4.3: human approval copy                                      */
/* ------------------------------------------------------------------ */

const COMMIT_VERBS: Record<string, string> = {
  click: 'click', fill: 'fill in', select: 'choose', check: 'tick', press: 'press', scroll: 'scroll',
};

/**
 * Owner-facing copy for browser asks: `summary` is the card headline
 * ("Research Scout wants to browse news.ycombinator.com"), `prompt` the
 * question form used by notifications ("Let Research Scout browse …?").
 */
export function browserApprovalCopy(
  kind: string,
  payload: unknown,
  agentName: string,
): { summary: string; prompt: string } | null {
  const p = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const hostOf = (v: unknown) => { const raw = str(v); try { return raw ? new URL(raw).hostname : ''; } catch { return raw; } };
  switch (kind) {
    case 'browser_task': {
      const domains = Array.isArray(p.domains) && p.domains.length > 0 ? (p.domains as unknown[]).map(String).join(', ') : hostOf(p.url) || 'the web';
      return { summary: `${agentName} wants to browse ${domains}`, prompt: `Let ${agentName} browse ${domains}?` };
    }
    case 'browser_scope': {
      const domain = str(p.domain) || hostOf(p.url) || 'another site';
      return { summary: `${agentName} wants to also visit ${domain}`, prompt: `Allow ${agentName} to also visit ${domain}?` };
    }
    case 'browser_commit': {
      const verb = COMMIT_VERBS[str(p.kind)] ?? 'use';
      const element = str(p.elementName) || 'this element';
      const host = hostOf(p.approvedUrl) || str(p.url);
      const where = host ? ` on ${host}` : '';
      return { summary: `${agentName} wants to ${verb} “${element}”${where}`, prompt: `Allow ${agentName} to ${verb} “${element}”${where}?` };
    }
    case 'browser_download': {
      const file = str(p.filename) || str(p.fileName) || 'a file';
      const host = hostOf(p.url) || str(p.domain);
      const from = host ? ` from ${host}` : '';
      return { summary: `${agentName} wants to download ${file}${from}`, prompt: `Allow ${agentName} to download ${file}${from}?` };
    }
    default:
      return null;
  }
}

/** Owner's Settings → Browser allowlist of plain-http hosts (`browser.http_hosts`, JSON array). */
function ownerHttpHosts(configManager: ConfigManager): string[] {
  try {
    const raw = configManager.getConfig('browser.http_hosts');
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((h): h is string => typeof h === 'string' && h.length > 0) : [];
  } catch {
    return [];
  }
}
