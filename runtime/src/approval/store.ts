import type { Db } from '../db/index.js';
import type { Approval } from './index.js';

export interface ApprovalRow {
  approval_id: string;
  task_id: string | null;
  run_id: string | null;
  kind: string | null;
  tool_name: string | null;
  summary: string | null;
  payload_json: string | null;
  expires_at: number;
  policy: string | null;
  notify: number;
  status: string;
  event_id: string | null;
  created_at: number;
}

function toApproval(row: ApprovalRow): Approval {
  return {
    approvalId: row.approval_id,
    taskId: row.task_id ?? undefined,
    runId: row.run_id ?? undefined,
    kind: row.kind ?? undefined,
    toolName: row.tool_name ?? undefined,
    summary: row.summary ?? undefined,
    payload: row.payload_json ? JSON.parse(row.payload_json) : undefined,
    expiresAt: row.expires_at,
    policy: row.policy ?? undefined,
    notify: row.notify === 1,
    status: row.status as Approval['status'],
    eventId: row.event_id ?? undefined,
  };
}

function toRow(a: Approval): [string, string | null, string | null, string | null, string | null, string | null, string | null, number, string | null, number, string, string | null, number] {
  return [
    a.approvalId,
    a.taskId ?? null,
    a.runId ?? null,
    a.kind ?? null,
    a.toolName ?? null,
    a.summary ?? null,
    a.payload !== undefined ? JSON.stringify(a.payload) : null,
    a.expiresAt,
    a.policy ?? null,
    a.notify ? 1 : 0,
    a.status,
    a.eventId ?? null,
    Date.now(),
  ];
}

/**
 * SQLite-backed persistence for approvals. Survives process restarts/reboots
 * because approvals live in the global `approvals` table, not in memory.
 *
 * This is a thin CRUD layer: it saves, loads, updates, and deletes approval
 * rows. Callers (ApprovalManager) own the business logic (TTL, status
 * transitions, event-id deduplication).
 */
export class ApprovalStore {
  private db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  /** Save (upsert) an approval row. */
  save(a: Approval): void {
    const [approvalId, taskId, runId, kind, toolName, summary, payloadJson, expiresAt, policy, notify, status, eventId, createdAt] = toRow(a);
    this.db.run(
      `INSERT INTO approvals (approval_id, task_id, run_id, kind, tool_name, summary, payload_json, expires_at, policy, notify, status, event_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(approval_id) DO UPDATE SET
         task_id = excluded.task_id,
         run_id = excluded.run_id,
         kind = excluded.kind,
         tool_name = excluded.tool_name,
         summary = excluded.summary,
         payload_json = excluded.payload_json,
         expires_at = excluded.expires_at,
         policy = excluded.policy,
         notify = excluded.notify,
         status = excluded.status,
         event_id = excluded.event_id,
         created_at = excluded.created_at`,
      approvalId, taskId, runId, kind, toolName, summary, payloadJson, expiresAt, policy, notify, status, eventId, createdAt,
    );
  }

  /** Load a single approval by id. Returns null if not found. */
  load(approvalId: string): Approval | null {
    const rows = this.db.query<ApprovalRow>(
      'SELECT * FROM approvals WHERE approval_id = ?',
      approvalId,
    );
    return rows.length > 0 ? toApproval(rows[0]) : null;
  }

  /** Load all approvals, optionally filtered by status. */
  loadAll(status?: Approval['status']): Approval[] {
    let sql = 'SELECT * FROM approvals';
    const params: (string | number)[] = [];
    if (status) {
      sql += ' WHERE status = ?';
      params.push(status);
    }
    sql += ' ORDER BY created_at ASC';
    return this.db.query<ApprovalRow>(sql, ...params).map(toApproval);
  }

  /** Delete an approval row. Returns true if a row was removed. */
  delete(approvalId: string): boolean {
    const result = this.db.run('DELETE FROM approvals WHERE approval_id = ?', approvalId);
    return (result.changes ?? 0) > 0;
  }

  /** Mark all pending approvals whose TTL has expired as expired. */
  sweepExpired(): void {
    const now = Date.now();
    this.db.run(
      'UPDATE approvals SET status = ? WHERE status = ? AND expires_at < ?',
      'expired', 'pending', now,
    );
  }
}
