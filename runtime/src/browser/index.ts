import { randomUUID } from 'node:crypto';
import type { ApprovalManager } from '../approval/index.js';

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
    /** snapshot: 'tree' (the page in document order) or 'text' (plain main text). */
    mode?: 'interactive' | 'text' | 'both' | 'tree';
    waitFor?: 'load' | 'settle' | 'text' | 'ref';
    waitValue?: string;
    maxWidth?: number;
    allowCommit?: boolean;
    /** act: click by visible text when there is no ref. */
    text?: string;
    /** tab: which tab operation, and the tab it targets. */
    op?: 'new' | 'switch' | 'close' | 'list';
    tabId?: string;
    /** open: Space (session) and its key, plus the approved domains for the device scope. */
    space?: 'owner' | 'agent' | 'ephemeral';
    spaceKey?: string | null;
    domains?: string[];
    timeoutMs?: number;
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

export const BROWSER_ERROR_CODES = {
  APPROVAL_REQUIRED: 'APPROVAL_REQUIRED',
  APPROVAL_INVALID_OR_NOT_APPROVED: 'APPROVAL_INVALID_OR_NOT_APPROVED',
  APPROVAL_EXPIRED: 'APPROVAL_EXPIRED',
  REJECTED: 'REJECTED',
  TASK_NOT_FOUND: 'TASK_NOT_FOUND',
  TASK_EXPIRED: 'TASK_EXPIRED',
  TASK_CLOSED: 'TASK_CLOSED',
  TASK_LIMIT: 'TASK_LIMIT',
  OUT_OF_SCOPE: 'OUT_OF_SCOPE',
  URL_REQUIRED: 'URL_REQUIRED',
  URL_INVALID: 'URL_INVALID',
  HTTP_BLOCKED: 'HTTP_BLOCKED',
  SCHEME_BLOCKED: 'SCHEME_BLOCKED',
  NO_PAGE: 'NO_PAGE',
  LOAD_FAILED: 'LOAD_FAILED',
  TIMEOUT: 'TIMEOUT',
  STALE_REF: 'STALE_REF',
  REF_NOT_FOUND: 'REF_NOT_FOUND',
  NOT_INTERACTABLE: 'NOT_INTERACTABLE',
  SENSITIVE_FIELD: 'SENSITIVE_FIELD',
  COMMIT_REQUIRES_APPROVAL: 'COMMIT_REQUIRES_APPROVAL',
  TAKEOVER_ACTIVE: 'TAKEOVER_ACTIVE',
  TAKEOVER_TIMEOUT: 'TAKEOVER_TIMEOUT',
  EVAL_DISABLED: 'EVAL_DISABLED',
  UNSUPPORTED_ACTION: 'UNSUPPORTED_ACTION',
  BROWSER_HOST_GONE: 'BROWSER_HOST_GONE',
  BROWSER_CLOSED: 'BROWSER_CLOSED',
  RENDERER_GONE: 'RENDERER_GONE',
  NEEDS_BROWSER: 'NEEDS_BROWSER',
  DOWNLOAD_BLOCKED: 'DOWNLOAD_BLOCKED',
  SPACE_UNSUPPORTED: 'SPACE_UNSUPPORTED',
  SNAPSHOT_FAILED: 'SNAPSHOT_FAILED',
  SCREENSHOT_FAILED: 'SCREENSHOT_FAILED',
  SELECTOR_NOT_FOUND: 'SELECTOR_NOT_FOUND',
  TEXT_NOT_FOUND: 'TEXT_NOT_FOUND',
  AMBIGUOUS_TEXT: 'AMBIGUOUS_TEXT',
  TAB_LIMIT: 'TAB_LIMIT',
  TAB_NOT_FOUND: 'TAB_NOT_FOUND',
  TAB_CLOSED: 'TAB_CLOSED',
  LAST_TAB: 'LAST_TAB',
  TAB_IN_LIVE_VIEW: 'TAB_IN_LIVE_VIEW',
} as const;

export type BrowserErrorCode = (typeof BROWSER_ERROR_CODES)[keyof typeof BROWSER_ERROR_CODES];

function isSideEffecting(action: BrowserAction): boolean {
  const a = action.action;
  if (a === 'open' || a === 'navigate' || a === 'act' || a === 'eval') return true;
  if (action.needsApproval) return true;
  return a !== 'snapshot' && a !== 'screenshot' && a !== 'wait' && a !== 'close';
}

interface PendingAction {
  resolve: (res: BrowserResult) => void;
  timer: NodeJS.Timeout;
}

export class BrowserTunnel {
  private approvalManager?: ApprovalManager;
  private pending = new Map<string, PendingAction>();

  constructor(opts?: { approvalManager?: ApprovalManager }) {
    this.approvalManager = opts?.approvalManager;
  }

  requestAction(action: BrowserAction): { ok: boolean; requiresApproval?: boolean; approvalId?: string; error?: string } {
    const act = { ...action, actionId: action.actionId || randomUUID() };
    if (isSideEffecting(act)) {
      if (!this.approvalManager) {
        return { ok: false, requiresApproval: true, error: 'APPROVAL_REQUIRED' };
      }
      const approval = this.approvalManager.request({
        approvalId: randomUUID(),
        kind: 'browser_action',
        toolName: `browser.${act.action}`,
        summary: `Browser action: ${act.action}${act.url ? ' ' + act.url : ''}`,
        payload: act,
        policy: 'wake_and_ask',
        notify: true,
      });
      return { ok: false, requiresApproval: true, approvalId: approval.approvalId };
    }
    return { ok: true };
  }

  sendAction(action: BrowserAction, timeoutMs = 30_000): Promise<BrowserResult> {
    const act = { ...action, actionId: action.actionId || randomUUID() };
    const req = this.requestAction(act);

    if (req.requiresApproval && req.error === 'APPROVAL_REQUIRED' && !this.approvalManager) {
      return Promise.resolve({ actionId: act.actionId, ok: false, status: 'error', error: 'APPROVAL_REQUIRED' });
    }
    if (req.requiresApproval) {
      return Promise.resolve({ actionId: act.actionId, ok: false, status: 'waiting_browser', error: 'APPROVAL_REQUIRED' });
    }

    return this.awaitResult(act, timeoutMs);
  }

  awaitResult(act: BrowserAction, timeoutMs = 30_000): Promise<BrowserResult> {
    return new Promise<BrowserResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(act.actionId);
        resolve({ actionId: act.actionId, ok: false, status: 'timeout', error: 'TIMEOUT' });
      }, timeoutMs);

      this.pending.set(act.actionId, { resolve, timer });
    });
  }

  deliverResult(result: BrowserResult): boolean {
    const p = this.pending.get(result.actionId);
    if (!p) return false;
    clearTimeout(p.timer);
    this.pending.delete(result.actionId);
    p.resolve(result);
    return true;
  }

  pendingCount(): number {
    return this.pending.size;
  }

  serializeAction(action: BrowserAction): string {
    return JSON.stringify(action);
  }

  parseAction(raw: string): BrowserAction {
    return JSON.parse(raw) as BrowserAction;
  }
}