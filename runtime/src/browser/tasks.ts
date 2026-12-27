import { randomUUID } from 'node:crypto';
import type { SnapshotJson } from './domains.js';
import type { Db } from '../db/index.js';

export interface BrowserFlowStep {
  action: 'navigate' | 'act';
  urlPath?: string;
  role: string;
  name: string;
  kind: string;
  valueTemplate?: string;
}

export interface BrowserTask {
  taskId: string;
  agentId: string | null;
  sessionId: string | null;
  goal: string;
  domains: string[];
  space: 'owner' | 'agent' | 'ephemeral';
  spaceKey: string | null;
  status: 'pending' | 'active' | 'closed';
  approvalId: string;
  createdAt: number;
  expiresAt: number;
  lastSnapshot: SnapshotJson | null;
  mode: 'AGENT' | 'HUMAN' | 'PAUSED' | 'CLOSED';
  httpHosts: string[];
  openResult?: { ok: boolean; error?: string };
  /** Successful act/navigate steps captured for site-memory flow recording (§B6). */
  steps?: BrowserFlowStep[];
  /** Whether the most recent act/navigate succeeded. */
  lastActionSuccessful?: boolean;
  /** Set when the task hit a payment takeover; such flows are never recorded. */
  paymentTakeover?: boolean;
  /** Whether a flow hint has already been shown for this task. */
  flowHintShown?: boolean;
  /** Last navigation the device blocked (left the approved sites or broke policy), so a click can say so. */
  lastBlocked?: { url: string; detail: string; at: number };
  /** B8: current page reported by the device (`browser.event {type:'page'}`) or the last tool result. */
  page?: { url: string; title: string };
  /** B8: distinct pages (origin+path) visited, capped; drives the card's `pages` count. */
  visited?: string[];
  /** B8: why the agent asked for help (`browser_request_takeover`), while PAUSED. */
  takeoverReason?: string;
  takeoverMessage?: string;
  /** B8: the owner's hand-back note, consumed by the blocked agent call. */
  ownerNote?: string;
  /**
   * Why the runtime closed the task because its device WebView is gone:
   * `restart` (runtime restarted under it) or `stale` (the device reported the
   * task/page missing). In-memory only; drives the agent-facing "open a new
   * task" result instead of an owner-stop or takeover message.
   */
  closeReason?: 'restart' | 'stale';
}

export interface BrowserTaskStore {
  set(task: BrowserTask): void;
  get(taskId: string): BrowserTask | undefined;
  delete(taskId: string): boolean;
  countNonClosed(): number;
  listNonClosed(): BrowserTask[];
  closeExpired(now?: number): BrowserTask[];
  clear(): void;
  loadAll(): BrowserTask[];
  loadNonClosed(): BrowserTask[];
}

export class InMemoryBrowserTaskStore implements BrowserTaskStore {
  private tasks = new Map<string, BrowserTask>();

  set(task: BrowserTask): void {
    this.tasks.set(task.taskId, task);
  }

  get(taskId: string): BrowserTask | undefined {
    return this.tasks.get(taskId);
  }

  delete(taskId: string): boolean {
    return this.tasks.delete(taskId);
  }

  countNonClosed(): number {
    let count = 0;
    for (const task of this.tasks.values()) {
      if (task.status !== 'closed') count++;
    }
    return count;
  }

  listNonClosed(): BrowserTask[] {
    const result: BrowserTask[] = [];
    for (const task of this.tasks.values()) {
      if (task.status !== 'closed') result.push(task);
    }
    return result;
  }

  closeExpired(now: number = Date.now()): BrowserTask[] {
    const closed: BrowserTask[] = [];
    for (const task of this.tasks.values()) {
      if (task.status !== 'closed' && task.expiresAt && now > task.expiresAt) {
        task.status = 'closed';
        closed.push(task);
      }
    }
    return closed;
  }

  clear(): void {
    this.tasks.clear();
  }

  loadAll(): BrowserTask[] {
    return Array.from(this.tasks.values());
  }

  loadNonClosed(): BrowserTask[] {
    return this.listNonClosed();
  }
}

export class PersistentBrowserTaskStore implements BrowserTaskStore {
  private db: Db;
  private memoryCache = new Map<string, BrowserTask>();
  private loaded = false;

  constructor(db: Db) {
    this.db = db;
  }

  private ensureLoaded(): void {
    if (!this.loaded) {
      this.loadAllFromDb();
      this.loaded = true;
    }
  }

  private loadAllFromDb(): void {
    const rows = this.db.query<{
      task_id: string;
      agent_id: string;
      session_id: string;
      goal: string;
      domains_json: string;
      space: string;
      space_key: string;
      status: string;
      mode: string;
      approval_id: string;
      http_hosts_json: string;
      created_at: number;
      expires_at: number;
      closed_at: number;
    }>('SELECT * FROM browser_tasks');
    for (const row of rows) {
      const task: BrowserTask = {
        taskId: row.task_id,
        agentId: row.agent_id || null,
        sessionId: row.session_id || null,
        goal: row.goal,
        domains: JSON.parse(row.domains_json),
        space: row.space as BrowserTask['space'],
        spaceKey: row.space_key || null,
        status: row.status as BrowserTask['status'],
        mode: row.mode as BrowserTask['mode'],
        approvalId: row.approval_id,
        httpHosts: JSON.parse(row.http_hosts_json),
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        lastSnapshot: null,
        openResult: undefined,
      };
      this.memoryCache.set(task.taskId, task);
    }
  }

  set(task: BrowserTask): void {
    this.ensureLoaded();
    this.memoryCache.set(task.taskId, task);
    this.persist(task);
  }

  private persist(task: BrowserTask): void {
    this.db.run(
      `INSERT INTO browser_tasks (task_id, agent_id, session_id, goal, domains_json, space, space_key, status, mode, approval_id, http_hosts_json, created_at, expires_at, closed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(task_id) DO UPDATE SET
         agent_id = excluded.agent_id,
         session_id = excluded.session_id,
         goal = excluded.goal,
         domains_json = excluded.domains_json,
         space = excluded.space,
         space_key = excluded.space_key,
         status = excluded.status,
         mode = excluded.mode,
         approval_id = excluded.approval_id,
         http_hosts_json = excluded.http_hosts_json,
         created_at = excluded.created_at,
         expires_at = excluded.expires_at,
         closed_at = excluded.closed_at`,
      task.taskId,
      task.agentId,
      task.sessionId,
      task.goal,
      JSON.stringify(task.domains),
      task.space,
      task.spaceKey,
      task.status,
      task.mode,
      task.approvalId,
      JSON.stringify(task.httpHosts),
      task.createdAt,
      task.expiresAt,
      task.status === 'closed' ? Date.now() : null,
    );
  }

  get(taskId: string): BrowserTask | undefined {
    this.ensureLoaded();
    return this.memoryCache.get(taskId);
  }

  delete(taskId: string): boolean {
    this.ensureLoaded();
    const deleted = this.memoryCache.delete(taskId);
    if (deleted) {
      this.db.run('DELETE FROM browser_tasks WHERE task_id = ?', taskId);
    }
    return deleted;
  }

  countNonClosed(): number {
    this.ensureLoaded();
    let count = 0;
    for (const task of this.memoryCache.values()) {
      if (task.status !== 'closed') count++;
    }
    return count;
  }

  listNonClosed(): BrowserTask[] {
    this.ensureLoaded();
    const result: BrowserTask[] = [];
    for (const task of this.memoryCache.values()) {
      if (task.status !== 'closed') result.push(task);
    }
    return result;
  }

  closeExpired(now: number = Date.now()): BrowserTask[] {
    this.ensureLoaded();
    const closed: BrowserTask[] = [];
    for (const task of this.memoryCache.values()) {
      if (task.status !== 'closed' && task.expiresAt && now > task.expiresAt) {
        task.status = 'closed';
        task.mode = 'CLOSED';
        this.persist(task);
        closed.push(task);
      }
    }
    return closed;
  }

  clear(): void {
    this.memoryCache.clear();
    this.db.run('DELETE FROM browser_tasks');
  }

  loadAll(): BrowserTask[] {
    this.ensureLoaded();
    return Array.from(this.memoryCache.values());
  }

  loadNonClosed(): BrowserTask[] {
    this.ensureLoaded();
    return this.listNonClosed();
  }
}

export function createBrowserTaskStore(db?: Db): BrowserTaskStore {
  if (db) {
    return new PersistentBrowserTaskStore(db);
  }
  return new InMemoryBrowserTaskStore();
}

export type BrowserMode = 'AGENT' | 'HUMAN' | 'PAUSED' | 'CLOSED';

export type BrowserModeTrigger =
  | { type: 'owner_takeover' }
  | { type: 'auth_wall' }
  | { type: 'agent_request_takeover'; message?: string }
  | { type: 'owner_opens_browser' }
  | { type: 'hand_back'; note?: string }
  | { type: 'paused_timeout' }
  | { type: 'human_idle_timeout' }
  | { type: 'close'; reason?: 'task_expiry' | 'owner_stop' | 'browser_close' | 'restart' | 'stale' };

export interface BrowserModeTransition {
  from: BrowserMode;
  to: BrowserMode;
  reason: BrowserModeTrigger;
  at: number;
}

export interface BrowserModeMachine {
  readonly mode: BrowserMode;
  readonly taskId: string;
  transition(trigger: BrowserModeTrigger, now?: number): BrowserModeTransition | null;
  startTimeouts(schedule: (ms: number, fn: () => void) => void): () => void;
}

/** Target mode a trigger asks for, before validation. */
function targetMode(trigger: BrowserModeTrigger): BrowserMode {
  switch (trigger.type) {
    case 'owner_takeover':
    case 'owner_opens_browser':
      return 'HUMAN';
    case 'auth_wall':
    case 'agent_request_takeover':
      return 'PAUSED';
    case 'hand_back':
      return 'AGENT';
    default:
      return 'CLOSED';
  }
}

/**
 * Pure mode transition (B8 §6.2): the mode a trigger moves `from` to, or
 * null when the transition is not allowed. All mode changes go through this.
 */
export function nextBrowserMode(from: BrowserMode, trigger: BrowserModeTrigger): BrowserMode | null {
  const to = targetMode(trigger);
  return to !== from && isValidTransition(from, to, trigger) ? to : null;
}

/**
 * Map a mode requested by the owner UI (`browser.mode`) onto a trigger.
 * The UI can take over, hand back or stop; it can never set PAUSED.
 */
export function ownerModeTrigger(
  from: BrowserMode,
  requested: string,
  reason?: string,
  note?: string,
): BrowserModeTrigger | null {
  if (requested === 'CLOSED' || reason === 'stop') return { type: 'close', reason: 'owner_stop' };
  if (requested === 'HUMAN') return from === 'PAUSED' ? { type: 'owner_opens_browser' } : { type: 'owner_takeover' };
  if (requested === 'AGENT') return { type: 'hand_back', ...(note ? { note } : {}) };
  return null;
}

function isValidTransition(from: BrowserMode, to: BrowserMode, trigger: BrowserModeTrigger): boolean {
  switch (from) {
    case 'AGENT':
      if (to === 'HUMAN' && trigger.type === 'owner_takeover') return true;
      if (to === 'PAUSED' && (trigger.type === 'auth_wall' || trigger.type === 'agent_request_takeover')) return true;
      if (to === 'CLOSED' && trigger.type === 'close') return true;
      return false;
    case 'PAUSED':
      if (to === 'HUMAN' && trigger.type === 'owner_opens_browser') return true;
      if (to === 'CLOSED' && (trigger.type === 'paused_timeout' || trigger.type === 'close')) return true;
      if (to === 'AGENT' && trigger.type === 'hand_back') return true;
      return false;
    case 'HUMAN':
      if (to === 'AGENT' && trigger.type === 'hand_back') return true;
      if (to === 'CLOSED' && (trigger.type === 'human_idle_timeout' || trigger.type === 'close')) return true;
      return false;
    case 'CLOSED':
      return false;
  }
}

export function createBrowserModeMachine(
  taskId: string,
  initialMode: BrowserMode = 'AGENT',
  nowFn: () => number = () => Date.now(),
): BrowserModeMachine {
  let mode: BrowserMode = initialMode;
  const timeouts = new Map<string, () => void>();

  const scheduleTimeout = (delayMs: number, fn: () => void) => {
    const handle = setTimeout(fn, delayMs);
    return () => clearTimeout(handle);
  };

  const clearTimeouts = () => {
    for (const cancel of timeouts.values()) cancel();
    timeouts.clear();
  };

  const setupTimeouts = () => {
    clearTimeouts();
    const now = nowFn();
    switch (mode) {
      case 'PAUSED': {
        const cancel = scheduleTimeout(15 * 60 * 1000, () => {
          transition({ type: 'paused_timeout' }, nowFn());
        });
        timeouts.set('paused_timeout', cancel);
        break;
      }
      case 'HUMAN': {
        const cancel = scheduleTimeout(15 * 60 * 1000, () => {
          transition({ type: 'human_idle_timeout' }, nowFn());
        });
        timeouts.set('human_idle_timeout', cancel);
        break;
      }
    }
  };

  const transition = (trigger: BrowserModeTrigger, now: number = nowFn()): BrowserModeTransition | null => {
    const from = mode;
    // Previously validated `from → from`, so no transition ever applied.
    const to = nextBrowserMode(from, trigger);
    if (!to) return null;
    mode = to;
    setupTimeouts();
    return { from, to, reason: trigger, at: now };
  };

  setupTimeouts();

  return {
    get mode() { return mode; },
    get taskId() { return taskId; },
    transition,
    startTimeouts: (schedule: (ms: number, fn: () => void) => void) => {
      const now = nowFn();
      switch (mode) {
        case 'PAUSED': {
          const cancel = schedule(15 * 60 * 1000, () => transition({ type: 'paused_timeout' }, nowFn()));
          timeouts.set('paused_timeout', cancel);
          break;
        }
        case 'HUMAN': {
          const cancel = schedule(15 * 60 * 1000, () => transition({ type: 'human_idle_timeout' }, nowFn()));
          timeouts.set('human_idle_timeout', cancel);
          break;
        }
      }
      return () => clearTimeouts();
    },
  };
}