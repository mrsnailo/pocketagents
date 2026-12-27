/**
 * R6 self-setup: the record of changes agents made to their own setup, and their undo.
 * Settings › "Changes made by agents" lists it. A change is written only after the owner
 * approved it and it was applied; undo puts back what was there before.
 */
import { randomUUID } from 'node:crypto';
import type { Db } from '../db/index.js';

export type SetupChangeKind = 'skill_create' | 'skill_update' | 'mcp_add' | 'tools_grant' | 'job_create' | 'job_stop';

export interface SetupChange {
  id: string;
  agentId: string;
  agentName: string | null;
  sessionId: string | null;
  projectId: string | null;
  approvalId: string | null;
  kind: SetupChangeKind;
  targetId: string | null;
  title: string;
  detail: Record<string, unknown>;
  createdAt: number;
  undoneAt: number | null;
  undoNote: string | null;
}

interface Row {
  id: string;
  agent_id: string;
  session_id: string | null;
  project_id: string | null;
  approval_id: string | null;
  kind: string;
  target_id: string | null;
  title: string;
  detail_json: string;
  created_at: number;
  undone_at: number | null;
  undo_note: string | null;
}

/** Puts back what a change replaced. Throws with a short reason when it cannot. */
export type SetupUndo = (change: SetupChange) => void | Promise<void>;

export class SetupChangeStore {
  private undoers = new Map<SetupChangeKind, SetupUndo>();

  constructor(private db: Db, private agentName: (agentId: string) => string | undefined = () => undefined) {}

  registerUndo(kind: SetupChangeKind, undo: SetupUndo): void {
    this.undoers.set(kind, undo);
  }

  record(input: {
    agentId: string; sessionId?: string | null; projectId?: string | null; approvalId?: string | null;
    kind: SetupChangeKind; targetId?: string | null; title: string; detail?: Record<string, unknown>; now?: number;
  }): SetupChange {
    const id = randomUUID();
    this.db.run(
      `INSERT INTO setup_changes (id, agent_id, session_id, project_id, approval_id, kind, target_id, title, detail_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, input.agentId, input.sessionId ?? null, input.projectId ?? null, input.approvalId ?? null,
      input.kind, input.targetId ?? null, input.title.slice(0, 200), JSON.stringify(input.detail ?? {}), input.now ?? Date.now(),
    );
    return this.get(id)!;
  }

  get(id: string): SetupChange | undefined {
    const row = this.db.query<Row>('SELECT * FROM setup_changes WHERE id = ?', id)[0];
    return row ? this.toChange(row) : undefined;
  }

  /** Newest first. */
  list(opts: { limit?: number; agentId?: string } = {}): SetupChange[] {
    const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 100)));
    const rows = opts.agentId
      ? this.db.query<Row>('SELECT * FROM setup_changes WHERE agent_id = ? ORDER BY created_at DESC LIMIT ?', opts.agentId, limit)
      : this.db.query<Row>('SELECT * FROM setup_changes ORDER BY created_at DESC LIMIT ?', limit);
    return rows.map((r) => this.toChange(r));
  }

  /** Undo one change. A change is undone once; a failed undo leaves it as it was. */
  async undo(id: string, now = Date.now()): Promise<{ ok: true; change: SetupChange } | { ok: false; reason: string }> {
    const change = this.get(id);
    if (!change) return { ok: false, reason: 'CHANGE_NOT_FOUND' };
    if (change.undoneAt !== null) return { ok: false, reason: 'ALREADY_UNDONE' };
    const undo = this.undoers.get(change.kind);
    if (!undo) return { ok: false, reason: 'UNDO_UNAVAILABLE' };
    try {
      await undo(change);
    } catch (e) {
      return { ok: false, reason: e instanceof Error ? e.message.slice(0, 160) : String(e).slice(0, 160) };
    }
    this.db.run('UPDATE setup_changes SET undone_at = ? WHERE id = ? AND undone_at IS NULL', now, id);
    return { ok: true, change: this.get(id)! };
  }

  /** Mark a change undone by something else (for example the owner deleted the skill). */
  markUndone(id: string, note: string, now = Date.now()): void {
    this.db.run('UPDATE setup_changes SET undone_at = ?, undo_note = ? WHERE id = ? AND undone_at IS NULL', now, note.slice(0, 200), id);
  }

  private toChange(r: Row): SetupChange {
    let detail: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(r.detail_json);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) detail = parsed;
    } catch { /* an unreadable detail only loses undo */ }
    return {
      id: r.id,
      agentId: r.agent_id,
      agentName: this.agentName(r.agent_id) ?? null,
      sessionId: r.session_id,
      projectId: r.project_id,
      approvalId: r.approval_id,
      kind: r.kind as SetupChangeKind,
      targetId: r.target_id,
      title: r.title,
      detail,
      createdAt: r.created_at,
      undoneAt: r.undone_at,
      undoNote: r.undo_note,
    };
  }
}
