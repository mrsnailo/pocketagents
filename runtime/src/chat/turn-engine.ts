/**
 * R2 TurnEngine: owns the life of chat turns apart from any one socket.
 *
 * - A turn writes every frame to SQLite (`turn_events`) before any socket sees it, and the turn
 *   itself is a row in `turns` while it runs.
 * - A turn never stops because a socket closed. Its frames go to every socket attached to the
 *   chat: the one that sent the message, one that reconnects with `hello {resumeFromSeq}`, or one
 *   that asks for the chat's history (`chat.resync`).
 * - Sockets replay by sequence number: frames still in the bridge's memory come from there, older
 *   ones (after a restart) from `turn_events`.
 * - A turn that was still `running` when the runtime stopped is an orphan. At start-up a recent
 *   orphan is resumed in the background as a Continue of the same chat; an old one is marked
 *   `interrupted`.
 *
 * The wire protocol is unchanged: frames keep their types and payloads, `chat.history` gains an
 * additive `active` flag.
 */
import { randomUUID } from 'node:crypto';
import type { Db } from '../db/index.js';
import { logEvent } from '../logger.js';

/** What a turn writes to: shaped like the part of a WebSocket the turn code used. */
export interface TurnSink {
  readonly readyState: number;
  send(data: string): void;
}

/** A socket a turn can deliver to. */
export interface TurnSocket {
  readonly readyState: number;
  send(data: string): void;
}

const OPEN = 1;

/** Orphans younger than this are resumed at start-up; older ones are marked interrupted. */
export const ORPHAN_RESUME_WINDOW_MS = 30 * 60_000;
/** Stored frames are kept this long after their turn ended. */
export const TURN_EVENTS_RETENTION_MS = 60 * 60_000;
/** Most stored frames one reconnect replays. */
export const REPLAY_FROM_DB_MAX = 5_000;

/** How a turn was started, enough to start it again. */
export interface TurnRequest {
  agentId: string;
  route?: unknown;
  skill?: string;
  /** R4: a scheduled (headless) run: resumed as one, with the same run record. */
  scheduleId?: string;
  runId?: string;
}

/** Who started a turn: the owner, a schedule, or start-up resuming an orphan. */
export type TurnKind = 'chat' | 'schedule' | 'resume';

/** One running turn, as reported in `turns.activity` (R4: the supervisor keeps the phone awake for it). */
export interface TurnActivity {
  sessionId: string;
  agentId: string;
  kind: TurnKind;
  startedAt: number;
}

export interface OrphanTurn {
  turnId: string;
  sessionId: string;
  agentId: string;
  request: TurnRequest;
  startedAt: number;
  updatedAt: number;
}

interface ActiveTurn {
  turnId: string;
  sessionId: string;
  agentId: string;
  kind: TurnKind;
  startedAt: number;
  controller: AbortController;
  db?: Db;
  sockets: Set<TurnSocket>;
}

export class TurnEngine {
  private active = new Map<string, ActiveTurn>();

  /** `onChange` runs after a turn starts or ends (R4: `turns.activity`). */
  constructor(private onChange?: () => void) {}

  /** Running turns, oldest first. */
  activity(): TurnActivity[] {
    return [...this.active.values()]
      .map((t) => ({ sessionId: t.sessionId, agentId: t.agentId, kind: t.kind, startedAt: t.startedAt }))
      .sort((a, b) => a.startedAt - b.startedAt);
  }

  private changed(): void {
    try { this.onChange?.(); } catch { /* a listener must not break a turn */ }
  }

  /** Session ids with a running turn. */
  sessions(): string[] {
    return [...this.active.keys()];
  }

  isActive(sessionId: string): boolean {
    return this.active.has(sessionId);
  }

  get size(): number {
    return this.active.size;
  }

  turnIdOf(sessionId: string): string | undefined {
    return this.active.get(sessionId)?.turnId;
  }

  agentOf(sessionId: string): string | undefined {
    return this.active.get(sessionId)?.agentId;
  }

  /**
   * Register a running turn. The returned sink stores each frame, then sends it to every open
   * attached socket. `origin` (the sender) is attached at once.
   */
  begin(input: { sessionId: string; agentId: string; db?: Db; origin?: TurnSocket; request: TurnRequest; turnId?: string; kind?: TurnKind }): {
    turnId: string;
    signal: AbortSignal;
    controller: AbortController;
    sink: TurnSink;
  } {
    const turnId = input.turnId ?? randomUUID();
    const controller = new AbortController();
    const turn: ActiveTurn = {
      turnId, sessionId: input.sessionId, agentId: input.agentId, controller, db: input.db,
      kind: input.kind ?? 'chat', startedAt: Date.now(),
      sockets: new Set(input.origin ? [input.origin] : []),
    };
    this.active.set(input.sessionId, turn);
    const now = Date.now();
    try {
      input.db?.run(
        `INSERT OR REPLACE INTO turns (id, session_id, agent_id, status, request_json, started_at, updated_at) VALUES (?, ?, ?, 'running', ?, ?, ?)`,
        turnId, input.sessionId, input.agentId, JSON.stringify(input.request), now, now,
      );
    } catch { /* a database without the table: the turn still runs, it just cannot be resumed */ }
    const sink: TurnSink = {
      readyState: OPEN,
      send: (data: string) => this.emit(turn, data),
    };
    this.changed();
    return { turnId, signal: controller.signal, controller, sink };
  }

  /** Mark a turn ended. Only the turn that is still registered for the chat is removed. */
  finish(sessionId: string, turnId: string, status: 'completed' | 'failed' | 'stopped' | 'paused'): void {
    const turn = this.active.get(sessionId);
    const removed = turn?.turnId === turnId;
    if (removed) this.active.delete(sessionId);
    const db = turn?.db;
    try {
      db?.run('UPDATE turns SET status = ?, updated_at = ? WHERE id = ?', status, Date.now(), turnId);
      db?.run('DELETE FROM turn_events WHERE created_at < ? AND turn_id IN (SELECT id FROM turns WHERE status != \'running\')', Date.now() - TURN_EVENTS_RETENTION_MS);
    } catch { /* best effort */ }
    if (removed) this.changed();
  }

  /** Abort the running turn of a chat (owner stop, agent deleted). */
  cancel(sessionId: string, agentId?: string): boolean {
    const turn = this.active.get(sessionId);
    if (!turn || (agentId !== undefined && agentId !== turn.agentId)) return false;
    turn.controller.abort();
    return true;
  }

  cancelAgent(agentId: string): void {
    for (const turn of this.active.values()) if (turn.agentId === agentId) turn.controller.abort();
  }

  /** Deliver the frames of a chat's running turn to this socket from now on. */
  attach(sessionId: string, socket: TurnSocket): boolean {
    const turn = this.active.get(sessionId);
    if (!turn) return false;
    turn.sockets.add(socket);
    return true;
  }

  /** Attach a socket to every running turn (a client that reconnected). */
  attachAll(socket: TurnSocket): void {
    for (const turn of this.active.values()) turn.sockets.add(socket);
  }

  detach(socket: TurnSocket): void {
    for (const turn of this.active.values()) turn.sockets.delete(socket);
  }

  private emit(turn: ActiveTurn, data: string): void {
    // Stored first: a frame no socket received can still be replayed.
    try {
      const env = JSON.parse(data) as { seq?: unknown; type?: unknown };
      if (typeof env.seq === 'number') {
        turn.db?.run(
          'INSERT OR REPLACE INTO turn_events (seq, turn_id, session_id, type, envelope_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          env.seq, turn.turnId, turn.sessionId, String(env.type ?? ''), data, Date.now(),
        );
      }
      turn.db?.run('UPDATE turns SET updated_at = ? WHERE id = ?', Date.now(), turn.turnId);
    } catch { /* storage failure must not stop delivery */ }
    for (const socket of turn.sockets) {
      if (socket.readyState !== OPEN) continue;
      try { socket.send(data); } catch { /* a socket closing mid-send */ }
    }
  }
}

/** Highest stored frame sequence, so a restarted bridge keeps numbering after it. */
export function lastStoredSeq(db: Db | undefined): number {
  try {
    return Number(db?.query<{ max: number }>('SELECT COALESCE(MAX(seq), 0) AS max FROM turn_events')[0]?.max ?? 0);
  } catch {
    return 0;
  }
}

/** Stored frames after `afterSeq` and below `beforeSeq` (exclusive), oldest first, as sent. */
export function storedFramesAfter(db: Db | undefined, afterSeq: number, beforeSeq = Number.MAX_SAFE_INTEGER): string[] {
  try {
    return (db?.query<{ envelope_json: string }>(
      'SELECT envelope_json FROM turn_events WHERE seq > ? AND seq < ? AND created_at > ? ORDER BY seq LIMIT ?',
      afterSeq, beforeSeq, Date.now() - TURN_EVENTS_RETENTION_MS, REPLAY_FROM_DB_MAX,
    ) ?? []).map((r) => r.envelope_json);
  } catch {
    return [];
  }
}

/**
 * Turns left `running` by a runtime that stopped. Recent ones are returned for resuming and
 * marked `resumed`; older ones are marked `interrupted`.
 */
export function takeOrphanTurns(db: Db | undefined, now = Date.now()): OrphanTurn[] {
  if (!db) return [];
  try {
    const rows = db.query<{ id: string; session_id: string; agent_id: string; request_json: string; started_at: number; updated_at: number }>(
      `SELECT id, session_id, agent_id, request_json, started_at, updated_at FROM turns WHERE status = 'running' ORDER BY started_at`,
    );
    const orphans: OrphanTurn[] = [];
    const seen = new Set<string>();
    for (const r of rows) {
      const recent = now - r.updated_at <= ORPHAN_RESUME_WINDOW_MS && !seen.has(r.session_id);
      db.run('UPDATE turns SET status = ?, updated_at = ? WHERE id = ?', recent ? 'resumed' : 'interrupted', now, r.id);
      if (!recent) continue;
      seen.add(r.session_id);
      let request: TurnRequest = { agentId: r.agent_id };
      try { request = { ...JSON.parse(r.request_json), agentId: r.agent_id }; } catch { /* default request */ }
      orphans.push({ turnId: r.id, sessionId: r.session_id, agentId: r.agent_id, request, startedAt: r.started_at, updatedAt: r.updated_at });
    }
    if (rows.length > 0) logEvent({ level: 'info', msg: 'turns.orphans', found: rows.length, resumed: orphans.length });
    return orphans;
  } catch {
    return [];
  }
}
