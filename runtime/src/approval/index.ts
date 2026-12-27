import type { ApprovalStore } from './store.js';

export interface Approval {
  approvalId: string;
  taskId?: string;
  runId?: string;
  kind?: string;
  toolName?: string;
  summary?: string;
  payload?: unknown;
  expiresAt: number;
  policy?: string;
  notify?: boolean;
  status: 'pending' | 'approved' | 'rejected' | 'edited' | 'expired';
  eventId?: string;
}

export type Decision = 'approve' | 'reject' | 'edit';

/** Payload keys that bind a browser approval to its task/action; an owner edit can never change them. */
const BROWSER_PROTECTED_KEYS = ['taskId', 'agentId', 'sessionId', 'url', 'ref', 'kind', 'snapshotId', 'approvedUrl', 'consumed'] as const;

/**
 * Apply an owner edit. Browser approvals merge the edit into the original
 * payload and restore the binding keys (B7: an edited browser_task must still
 * name its task); other kinds keep the historical replace semantics.
 */
export function mergeEditedPayload(kind: string | undefined, original: unknown, edited: unknown): unknown {
  if (!kind || !kind.startsWith('browser_')) return edited;
  const base = original && typeof original === 'object' ? original as Record<string, unknown> : {};
  const patch = edited && typeof edited === 'object' && !Array.isArray(edited) ? edited as Record<string, unknown> : {};
  const merged: Record<string, unknown> = { ...base, ...patch };
  for (const key of BROWSER_PROTECTED_KEYS) {
    if (key in base) merged[key] = base[key];
    else delete merged[key];
  }
  return merged;
}

/** R6 `setup_tools`: keep only requested ids the owner ticked, as `selected`. */
export function applyToolSelection(payload: unknown, selection: unknown[]): unknown {
  const base = payload && typeof payload === 'object' ? { ...(payload as Record<string, unknown>) } : {};
  const requested = Array.isArray(base.requested) ? (base.requested as Array<{ id?: unknown }>).map((r) => r?.id).filter((id): id is string => typeof id === 'string') : [];
  base.selected = requested.filter((id) => selection.includes(id));
  return base;
}

export class ApprovalManager {
  private approvals = new Map<string, Approval>();
  private decidedEventIds = new Set<string>();
  private ttlMs: number;
  private store?: ApprovalStore;

  constructor(ttlMs = 30 * 60 * 1000, store?: ApprovalStore) {
    this.ttlMs = ttlMs;
    this.store = store;
    if (store) {
      // Rehydrate pending approvals from durable storage on (re)construction,
      // so parked approvals survive process restarts/reboots.
      for (const a of store.loadAll('pending')) {
        this.approvals.set(a.approvalId, a);
      }
    }
  }

  request(input: any, ttlMs?: number): Approval {
    const approvalId = typeof input === 'string' ? input : input?.approvalId ?? input?.id;
    const a: Approval = {
      approvalId,
      taskId: typeof input === 'object' ? input?.taskId : undefined,
      runId: typeof input === 'object' ? input?.runId : undefined,
      kind: typeof input === 'object' ? input?.kind : undefined,
      toolName: typeof input === 'object' ? input?.toolName : undefined,
      summary: typeof input === 'object' ? input?.summary : undefined,
      payload: typeof input === 'object' ? input?.payload : undefined,
      expiresAt: (typeof input === 'object' && typeof input?.expiresAt === 'number') ? input.expiresAt : Date.now() + (ttlMs ?? this.ttlMs),
      policy: typeof input === 'object' ? input?.policy : undefined,
      notify: typeof input === 'object' ? input?.notify : undefined,
      status: 'pending',
    };
    // freeze payload immutability by storing a clone
    if (a.payload && typeof a.payload === 'object') {
      a.payload = JSON.parse(JSON.stringify(a.payload));
    }
    this.approvals.set(approvalId, a);
    if (this.store) this.store.save(a);
    return this.cloneApproval(a);
  }

  decide(approvalId: string, decision: Decision, opts?: { eventId?: string; editedPayload?: any; note?: string; selection?: unknown }): Approval {
    const eventId = opts?.eventId;
    if (eventId && this.decidedEventIds.has(eventId)) {
      const a = this.approvals.get(approvalId);
      if (a) return this.cloneApproval(a);
    }
    let a = this.approvals.get(approvalId);
    if (!a) {
      // Fall back to durable storage for approvals decided before a restart
      // (they are not rehydrated into memory since they are terminal).
      if (this.store) {
        const stored = this.store.load(approvalId);
        if (stored) {
          this.approvals.set(approvalId, stored);
          a = stored;
        }
      }
    }
    if (!a) throw new Error('not found');
    if (a.status !== 'pending') {
      // already resolved; idempotent discard of terminal decisions
      if (eventId) this.decidedEventIds.add(eventId);
      return this.cloneApproval(a);
    }
    if (Date.now() > a.expiresAt || a.status === 'expired') {
      a.status = 'expired';
      if (this.store) this.store.save(a);
      if (eventId) this.decidedEventIds.add(eventId);
      return this.cloneApproval(a);
    }
    a.status = decision === 'edit' ? 'edited' : decision === 'approve' ? 'approved' : 'rejected';
    // R6: the owner ticks which requested tools to grant; a selection can only narrow the ask.
    if (decision === 'approve' && a.kind === 'setup_tools' && Array.isArray(opts?.selection)) {
      a.payload = applyToolSelection(a.payload, opts!.selection as unknown[]);
    }
    if (decision === 'edit' && opts?.editedPayload !== undefined) {
      a.payload = mergeEditedPayload(a.kind, a.payload, JSON.parse(JSON.stringify(opts.editedPayload)));
    }
    if (eventId) this.decidedEventIds.add(eventId);
    a.eventId = eventId;
    if (this.store) this.store.save(a);
    return this.cloneApproval(a);
  }

  expire(approvalId: string, eventId?: string): Approval | undefined {
    if (eventId && this.decidedEventIds.has(eventId)) {
      const a = this.approvals.get(approvalId);
      return a ? this.cloneApproval(a) : undefined;
    }
    let a = this.approvals.get(approvalId);
    if (!a) {
      // Fall back to durable storage for approvals decided before a restart.
      if (this.store) {
        const stored = this.store.load(approvalId);
        if (stored) {
          this.approvals.set(approvalId, stored);
          a = stored;
        }
      }
    }
    if (!a) return undefined;
    if (a.status !== 'pending') {
      if (eventId) this.decidedEventIds.add(eventId);
      return this.cloneApproval(a);
    }
    a.status = 'expired';
    if (this.store) this.store.save(a);
    if (eventId) this.decidedEventIds.add(eventId);
    a.eventId = eventId;
    return this.cloneApproval(a);
  }

  sweepExpired(): void {
    const now = Date.now();
    for (const a of this.approvals.values()) {
      if (a.status === 'pending' && now > a.expiresAt) a.status = 'expired';
    }
  }

  get(approvalId: string): Approval | undefined {
    const a = this.approvals.get(approvalId);
    return a ? this.cloneApproval(a) : undefined;
  }

  listPending(): Approval[] {
    this.sweepExpired();
    const result: Approval[] = [];
    for (const a of this.approvals.values()) {
      if (a.status === 'pending') {
        result.push(this.cloneApproval(a));
      }
    }
    return result;
  }

  private cloneApproval(a: Approval): Approval {
    return {
      ...a,
      payload: a.payload && typeof a.payload === 'object' ? JSON.parse(JSON.stringify(a.payload)) : a.payload,
    };
  }
}
