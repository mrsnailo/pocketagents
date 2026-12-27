import type { BridgeFrameExtension } from '../bridge/extensions.js';
import type { Db } from '../db/index.js';

/**
 * Owner chat management from the phone (R1b): rename, archive and delete chat sessions.
 *
 *   sessions.rename        {projectId?, sessionId, title}                    → {ok, projectId, sessionId, title}
 *   sessions.archive       {projectId?, sessionId, archived?: boolean}       → {ok, projectId, sessionId, archived}
 *   sessions.deletePreview {projectId?, sessionIds? | olderThan?}            → {ok, projectId, sessions, totals}
 *   sessions.delete        {projectId?, sessionIds, confirm: true}           → {ok, projectId, deleted, failed}
 *
 * Deleting a chat removes its transcript (messages and saved summaries cascade with the
 * session row), its git worktree and its `pa/...` branch. The preview says first what would be
 * lost (messages, commits not merged, uncommitted files); the app shows it before confirming.
 * A chat with a running turn is never deleted. Usage history is kept: spend stays accountable.
 *
 * Broadcast after every change: `sessions.changed {projectId, sessionIds, change}`.
 */

export const CHAT_FRAME_TYPES: ReadonlySet<string> = new Set([
  'sessions.rename',
  'sessions.archive',
  'sessions.deletePreview',
  'sessions.delete',
]);

/** Longest chat title kept. */
export const MAX_CHAT_TITLE_CHARS = 120;
/** Most chats one preview or delete covers. */
export const MAX_CHATS_PER_REQUEST = 500;

export interface ChatBranchWork {
  branch: string;
  /** Commits on the branch not in the default branch. */
  ahead: number;
  /** Uncommitted entries in its worktree. */
  dirty: number;
  live: boolean;
}

export interface ChatsServiceOptions {
  projects: {
    getProject(id: string): { id: string } | null;
    listProjects(): Array<{ id: string }>;
    openProjectDb(id: string): Db;
  };
  activeProjectId: () => string;
  /** True while a turn of the session runs. */
  isBusy: (sessionId: string) => boolean;
  /** The session's kept git branch, or null. */
  sessionWork?: (projectId: string, sessionId: string) => Promise<ChatBranchWork | null>;
  /** Remove the session's worktree and branch (no-op without one). */
  dropWork?: (projectId: string, sessionId: string) => Promise<void>;
  now?: () => number;
}

export interface ChatPreview {
  sessionId: string;
  agentId: string;
  title: string;
  messages: number;
  lastMessageAt: number;
  archived: boolean;
  busy: boolean;
  work: ChatBranchWork | null;
}

interface SessionRow {
  id: string;
  agent_id: string;
  title: string | null;
  archived_at: number | null;
  last_at: number;
  messages: number;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class ChatsService {
  private broadcast: (type: string, payload: unknown) => void = () => {};
  private readonly now: () => number;

  constructor(private readonly options: ChatsServiceOptions) {
    this.now = options.now ?? Date.now;
  }

  setBroadcast(fn: (type: string, payload: unknown) => void): void {
    this.broadcast = fn;
  }

  readonly extension: BridgeFrameExtension = {
    handleFrame: async (conn, type, payload) => {
      if (!CHAT_FRAME_TYPES.has(type)) return false;
      conn.send(type, await this.handle(type, payload));
      return true;
    },
  };

  async handle(type: string, raw: unknown): Promise<Record<string, unknown>> {
    const p = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    try {
      switch (type) {
        case 'sessions.rename': return this.rename(p);
        case 'sessions.archive': return this.archive(p);
        case 'sessions.deletePreview': return await this.preview(p);
        case 'sessions.delete': return await this.delete(p);
        default: return { ok: false, reason: `UNKNOWN_FRAME: ${type}` };
      }
    } catch (e) {
      return { ok: false, reason: 'CHATS_FAILED', message: errorText(e).slice(0, 300) };
    }
  }

  /** The project that holds `sessionId` (the requested one, else the active one, else any). */
  private projectFor(p: Record<string, unknown>, sessionId?: string): string | null {
    const requested = typeof p.projectId === 'string' && p.projectId ? p.projectId : null;
    if (requested) return this.options.projects.getProject(requested) ? requested : null;
    const active = this.options.activeProjectId();
    if (!sessionId) return active && this.options.projects.getProject(active) ? active : null;
    const candidates = [active, ...this.options.projects.listProjects().map((x) => x.id).filter((id) => id !== active)];
    for (const id of candidates) {
      if (!id || !this.options.projects.getProject(id)) continue;
      try {
        if (this.options.projects.openProjectDb(id).query('SELECT 1 FROM sessions WHERE id = ?', sessionId).length > 0) return id;
      } catch {
        /* unreadable project db: skip */
      }
    }
    return null;
  }

  private sessionIdArg(p: Record<string, unknown>): string | null {
    return typeof p.sessionId === 'string' && p.sessionId ? p.sessionId : null;
  }

  private rename(p: Record<string, unknown>): Record<string, unknown> {
    const sessionId = this.sessionIdArg(p);
    if (!sessionId) return { ok: false, reason: 'SESSION_ID_REQUIRED' };
    const title = typeof p.title === 'string' ? p.title.replace(/\s+/g, ' ').trim().slice(0, MAX_CHAT_TITLE_CHARS) : '';
    if (!title) return { ok: false, sessionId, reason: 'TITLE_REQUIRED', message: 'enter a name for the chat' };
    const projectId = this.projectFor(p, sessionId);
    if (!projectId) return { ok: false, sessionId, reason: 'SESSION_NOT_FOUND' };
    const db = this.options.projects.openProjectDb(projectId);
    if (db.query('SELECT 1 FROM sessions WHERE id = ?', sessionId).length === 0) return { ok: false, projectId, sessionId, reason: 'SESSION_NOT_FOUND' };
    db.run("UPDATE sessions SET title = ?, title_source = 'manual' WHERE id = ?", title, sessionId);
    this.broadcast('sessions.changed', { projectId, sessionIds: [sessionId], change: 'renamed' });
    return { ok: true, projectId, sessionId, title };
  }

  private archive(p: Record<string, unknown>): Record<string, unknown> {
    const sessionId = this.sessionIdArg(p);
    if (!sessionId) return { ok: false, reason: 'SESSION_ID_REQUIRED' };
    const archived = p.archived !== false;
    const projectId = this.projectFor(p, sessionId);
    if (!projectId) return { ok: false, sessionId, reason: 'SESSION_NOT_FOUND' };
    const db = this.options.projects.openProjectDb(projectId);
    if (db.query('SELECT 1 FROM sessions WHERE id = ?', sessionId).length === 0) return { ok: false, projectId, sessionId, reason: 'SESSION_NOT_FOUND' };
    db.run('UPDATE sessions SET archived_at = ? WHERE id = ?', archived ? this.now() : null, sessionId);
    this.broadcast('sessions.changed', { projectId, sessionIds: [sessionId], change: archived ? 'archived' : 'unarchived' });
    return { ok: true, projectId, sessionId, archived };
  }

  /** Sessions selected by id list or by last activity before `olderThan` (ms). */
  private select(db: Db, p: Record<string, unknown>): SessionRow[] | string {
    const base = `SELECT s.id, s.agent_id, s.title, s.archived_at,
        COALESCE((SELECT ts FROM messages WHERE session_id = s.id ORDER BY seq DESC LIMIT 1), s.last_message_at, s.started_at, 0) AS last_at,
        (SELECT COUNT(*) FROM messages WHERE session_id = s.id) AS messages
      FROM sessions s`;
    if (Array.isArray(p.sessionIds)) {
      const ids = [...new Set(p.sessionIds.filter((x): x is string => typeof x === 'string' && x.length > 0))];
      if (ids.length === 0) return 'SESSION_IDS_REQUIRED';
      if (ids.length > MAX_CHATS_PER_REQUEST) return 'TOO_MANY_SESSIONS';
      return db.query<SessionRow>(`${base} WHERE s.id IN (${ids.map(() => '?').join(', ')}) ORDER BY last_at DESC`, ...ids);
    }
    const olderThan = Number(p.olderThan);
    if (!Number.isFinite(olderThan) || olderThan <= 0) return 'SELECTION_REQUIRED';
    return db.query<SessionRow>(`SELECT * FROM (${base}) WHERE last_at < ? ORDER BY last_at DESC LIMIT ?`, olderThan, MAX_CHATS_PER_REQUEST);
  }

  private async describe(projectId: string, row: SessionRow): Promise<ChatPreview> {
    let work: ChatBranchWork | null = null;
    try {
      work = (await this.options.sessionWork?.(projectId, row.id)) ?? null;
    } catch {
      work = null;
    }
    return {
      sessionId: row.id,
      agentId: row.agent_id,
      title: row.title ?? '',
      messages: Number(row.messages) || 0,
      lastMessageAt: Number(row.last_at) || 0,
      archived: row.archived_at !== null && row.archived_at !== undefined,
      busy: this.options.isBusy(row.id),
      work,
    };
  }

  private async preview(p: Record<string, unknown>): Promise<Record<string, unknown>> {
    const firstId = Array.isArray(p.sessionIds) && typeof p.sessionIds[0] === 'string' ? p.sessionIds[0] : undefined;
    const projectId = this.projectFor(p, firstId);
    if (!projectId) return { ok: false, reason: 'PROJECT_NOT_FOUND' };
    const rows = this.select(this.options.projects.openProjectDb(projectId), p);
    if (typeof rows === 'string') return { ok: false, projectId, reason: rows };
    const sessions: ChatPreview[] = [];
    for (const row of rows) sessions.push(await this.describe(projectId, row));
    const totals = {
      sessions: sessions.length,
      messages: sessions.reduce((n, s) => n + s.messages, 0),
      branches: sessions.filter((s) => s.work).length,
      commits: sessions.reduce((n, s) => n + (s.work?.ahead ?? 0), 0),
      uncommitted: sessions.reduce((n, s) => n + (s.work?.dirty ?? 0), 0),
      busy: sessions.filter((s) => s.busy).length,
    };
    return { ok: true, projectId, ...(typeof p.olderThan === 'number' ? { olderThan: p.olderThan } : {}), sessions, totals };
  }

  private async delete(p: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (p.confirm !== true) return { ok: false, reason: 'CONFIRMATION_REQUIRED', message: 'deleting a chat cannot be undone' };
    if (!Array.isArray(p.sessionIds)) return { ok: false, reason: 'SESSION_IDS_REQUIRED' };
    const firstId = typeof p.sessionIds[0] === 'string' ? p.sessionIds[0] : undefined;
    const projectId = this.projectFor(p, firstId);
    if (!projectId) return { ok: false, reason: 'SESSION_NOT_FOUND' };
    const db = this.options.projects.openProjectDb(projectId);
    const rows = this.select(db, { sessionIds: p.sessionIds });
    if (typeof rows === 'string') return { ok: false, projectId, reason: rows };
    const found = new Set(rows.map((r) => r.id));
    const deleted: string[] = [];
    const failed: Array<{ sessionId: string; reason: string }> = [];
    for (const id of p.sessionIds) {
      if (typeof id === 'string' && id && !found.has(id)) failed.push({ sessionId: id, reason: 'SESSION_NOT_FOUND' });
    }
    for (const row of rows) {
      if (this.options.isBusy(row.id)) { failed.push({ sessionId: row.id, reason: 'SESSION_BUSY' }); continue; }
      try {
        // Branch first: a branch that cannot be removed keeps the chat that explains it.
        await this.options.dropWork?.(projectId, row.id);
      } catch (e) {
        failed.push({ sessionId: row.id, reason: `BRANCH_NOT_REMOVED: ${errorText(e).slice(0, 200)}` });
        continue;
      }
      db.transaction(() => {
        db.run('DELETE FROM session_compactions WHERE session_id = ?', row.id);
        db.run('DELETE FROM session_context WHERE session_id = ?', row.id);
        db.run('DELETE FROM session_tool_results WHERE session_id = ?', row.id);
        db.run('DELETE FROM turn_trace WHERE session_id = ?', row.id);
        db.run('DELETE FROM messages WHERE session_id = ?', row.id);
        db.run('DELETE FROM session_worktrees WHERE session_id = ?', row.id);
        db.run('DELETE FROM sessions WHERE id = ?', row.id);
      });
      deleted.push(row.id);
    }
    if (deleted.length > 0) this.broadcast('sessions.changed', { projectId, sessionIds: deleted, change: 'deleted' });
    return { ok: failed.length === 0, projectId, deleted, failed };
  }
}
