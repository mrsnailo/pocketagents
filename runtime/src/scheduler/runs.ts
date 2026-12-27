/**
 * R4 background agents: run history of scheduled turns, and the rules a scheduled (unattended)
 * turn follows.
 *
 * A scheduled run is a headless turn through the TurnEngine: no socket, written to the schedule's
 * own chat. It differs from an owner turn in three ways, all decided here:
 * - interactive-only tools (the browser, which needs the owner's screen) are not offered;
 * - a change that needs approval becomes a pending approval with a notification. Nobody answering
 *   within the schedule's window means "denied"; `auto_reject` denies without asking;
 * - the agent may finish silently: a reply that is exactly {@link SILENT_REPLY} (or a schedule with
 *   notify off) produces history but no notification.
 */
import { randomUUID } from 'node:crypto';
import type { Db } from '../db/index.js';
import { DEFAULT_APPROVAL_WINDOW_MS, type Schedule } from './index.js';

export type ScheduleRunStatus = 'running' | 'completed' | 'silent' | 'failed' | 'stopped' | 'paused' | 'skipped';
export type ScheduleRunTrigger = 'alarm' | 'manual';

export interface ScheduleRun {
  id: string;
  scheduleId: string;
  sessionId: string | null;
  agentId: string;
  trigger: ScheduleRunTrigger;
  status: ScheduleRunStatus;
  summary: string | null;
  errorCode: string | null;
  approvalsAsked: number;
  approvalsDenied: number;
  notified: boolean;
  startedAt: number;
  finishedAt: number | null;
}

/** The reply an agent gives when a scheduled run found nothing worth telling the owner. */
export const SILENT_REPLY = 'NOTHING_TO_REPORT';
/** R6: a line the agent ends its reply with when the job's goal is reached; the job stops. */
export const JOB_DONE = 'JOB_DONE';
const JOB_DONE_LINE = /^[\s`*_"'>-]*JOB_DONE[\s`*_"'.!]*$/m;

/** R6: whether a reply ends the job, and the reply without the marker line. */
export function jobDoneMarker(text: string): { done: boolean; text: string } {
  if (!JOB_DONE_LINE.test(text)) return { done: false, text };
  return { done: true, text: text.replace(new RegExp(JOB_DONE_LINE.source, 'gm'), '').replace(/\n{3,}/g, '\n\n').trim() };
}
/** Longest run summary kept in history and sent in a notification. */
export const RUN_SUMMARY_MAX = 280;
/** Runs kept per schedule; older ones are deleted when a new run starts. */
export const RUNS_KEPT_PER_SCHEDULE = 50;

/** Tools a scheduled turn never gets: they need the owner's screen (browser live view, takeover). */
export function isInteractiveOnlyTool(tool: string): boolean {
  return tool.startsWith('browser_');
}

/** True when a scheduled run's reply says there is nothing to report. */
export function isSilentReply(text: string): boolean {
  const t = text.trim().replace(/^[`*_"'\s]+|[`*_"'.!\s]+$/g, '');
  return t === SILENT_REPLY;
}

/** One-paragraph summary of a reply for history and the notification (Markdown markers removed). */
export function runSummary(text: string): string {
  const plain = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_`>~]+/g, '')
    .replace(/^\s*[-+]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > RUN_SUMMARY_MAX ? `${plain.slice(0, RUN_SUMMARY_MAX - 1).trimEnd()}…` : plain;
}

/** How an unattended run treats a change that needs approval. */
export interface UnattendedPolicy {
  /** 0 = deny without asking. */
  approvalWindowMs: number;
}

export function unattendedPolicy(schedule: Pick<Schedule, 'wakePolicy' | 'approvalWindowMs'>): UnattendedPolicy {
  if (schedule.wakePolicy === 'auto_reject') return { approvalWindowMs: 0 };
  return { approvalWindowMs: schedule.approvalWindowMs ?? DEFAULT_APPROVAL_WINDOW_MS };
}

/**
 * System note at the start of every scheduled turn: what the run is and how it may end. It has no
 * timestamp (the environment block carries the date), so it is the same on every run.
 */
export function scheduledTurnNote(schedule: Pick<Schedule, 'title' | 'notify'> & Partial<Pick<Schedule, 'mode' | 'delayMs' | 'agentCanEnd'>>, policy: UnattendedPolicy): string {
  const minutes = Math.round(policy.approvalWindowMs / 60_000);
  const approvals = policy.approvalWindowMs === 0
    ? 'Changes that need the owner\'s approval are denied in this run; describe what you would have done instead.'
    : `Changes that need the owner's approval are sent to them as a notification; if they do not approve within ${minutes} minute${minutes === 1 ? '' : 's'}, the change is denied. Describe a denied change in your answer instead of retrying it.`;
  return [
    `This is a scheduled run${schedule.title ? ` ("${schedule.title}")` : ''}. The owner is not watching; nobody can answer questions during the run.`,
    'The browser is not available in scheduled runs.',
    approvals,
    `Your answer is what the owner reads${schedule.notify ? ' in the notification and' : ''} in this chat: lead with what matters, and say so when you could not do the task or a step of it.`,
    `Only when the task is a check that found nothing new this time (no change, nothing matching), reply exactly ${SILENT_REPLY} and nothing else. Never use it when the task asked for an answer or something to be done.`,
    ...(schedule.mode === 'continuous' && schedule.delayMs ? [`This job runs again ${Math.round(schedule.delayMs / 60_000)} minutes after this run ends. The task message carries a summary of the previous run, so say what changed since then.`] : []),
    ...(schedule.agentCanEnd ? [`When the goal of this job has been reached and it should not run again, end your answer with a line that says only ${JOB_DONE}. The job then stops. Do not use it otherwise.`] : []),
  ].join('\n');
}

interface RunRow {
  id: string;
  schedule_id: string;
  session_id: string | null;
  agent_id: string;
  trigger: string;
  status: string;
  summary: string | null;
  error_code: string | null;
  approvals_asked: number;
  approvals_denied: number;
  notified: number;
  started_at: number;
  finished_at: number | null;
}

function toRun(r: RunRow): ScheduleRun {
  return {
    id: r.id,
    scheduleId: r.schedule_id,
    sessionId: r.session_id,
    agentId: r.agent_id,
    trigger: r.trigger === 'manual' ? 'manual' : 'alarm',
    status: r.status as ScheduleRunStatus,
    summary: r.summary,
    errorCode: r.error_code,
    approvalsAsked: r.approvals_asked,
    approvalsDenied: r.approvals_denied,
    notified: r.notified === 1,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
  };
}

/** Run history in a project database. */
export class ScheduleRunStore {
  constructor(private db: Db) {}

  start(input: { scheduleId: string; agentId: string; trigger: ScheduleRunTrigger; sessionId?: string | null; now?: number }): ScheduleRun {
    const id = randomUUID();
    const now = input.now ?? Date.now();
    this.db.run(
      `INSERT INTO schedule_runs (id, schedule_id, session_id, agent_id, trigger, status, started_at) VALUES (?, ?, ?, ?, ?, 'running', ?)`,
      id, input.scheduleId, input.sessionId ?? null, input.agentId, input.trigger, now,
    );
    this.db.run(
      `DELETE FROM schedule_runs WHERE schedule_id = ? AND id NOT IN (SELECT id FROM schedule_runs WHERE schedule_id = ? ORDER BY started_at DESC LIMIT ?)`,
      input.scheduleId, input.scheduleId, RUNS_KEPT_PER_SCHEDULE,
    );
    return this.get(id)!;
  }

  setSession(runId: string, sessionId: string): void {
    this.db.run('UPDATE schedule_runs SET session_id = ? WHERE id = ?', sessionId, runId);
  }

  countApproval(runId: string, denied: boolean): void {
    this.db.run(
      `UPDATE schedule_runs SET approvals_asked = approvals_asked + 1, approvals_denied = approvals_denied + ? WHERE id = ?`,
      denied ? 1 : 0, runId,
    );
  }

  finish(runId: string, outcome: { status: Exclude<ScheduleRunStatus, 'running'>; summary?: string | null; errorCode?: string | null; notified: boolean; now?: number }): ScheduleRun {
    this.db.run(
      `UPDATE schedule_runs SET status = ?, summary = ?, error_code = ?, notified = ?, finished_at = ? WHERE id = ?`,
      outcome.status, outcome.summary ?? null, outcome.errorCode ?? null, outcome.notified ? 1 : 0, outcome.now ?? Date.now(), runId,
    );
    return this.get(runId)!;
  }

  get(runId: string): ScheduleRun | undefined {
    const row = this.db.query<RunRow>('SELECT * FROM schedule_runs WHERE id = ?', runId)[0];
    return row ? toRun(row) : undefined;
  }

  /** Newest first; one schedule's runs, or every run of the project. */
  list(opts: { scheduleId?: string; limit?: number } = {}): ScheduleRun[] {
    const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 20)));
    const rows = opts.scheduleId
      ? this.db.query<RunRow>('SELECT * FROM schedule_runs WHERE schedule_id = ? ORDER BY started_at DESC LIMIT ?', opts.scheduleId, limit)
      : this.db.query<RunRow>('SELECT * FROM schedule_runs ORDER BY started_at DESC LIMIT ?', limit);
    return rows.map(toRun);
  }

  /** Runs a stopped runtime left `running`: they are marked failed (the turn itself is an orphan the TurnEngine handles). */
  failInterrupted(now = Date.now()): number {
    const result = this.db.run(
      `UPDATE schedule_runs SET status = 'failed', error_code = 'INTERRUPTED', finished_at = ? WHERE status = 'running'`, now,
    );
    return Number(result.changes ?? 0);
  }
}

/** How a finished scheduled turn is recorded and whether the owner is told. */
export function runOutcome(input: {
  turnStatus: 'completed' | 'failed' | 'stopped' | 'paused';
  text: string;
  errorCode?: string | null;
  errorMessage?: string | null;
  notify: boolean;
  /** R6: `always` also tells the owner when a run found nothing; `never` only on failure. */
  policy?: 'always' | 'changes' | 'never';
}): { status: Exclude<ScheduleRunStatus, 'running' | 'skipped'>; summary: string | null; notify: boolean } {
  if (input.turnStatus === 'completed' && isSilentReply(input.text)) {
    return input.policy === 'always'
      ? { status: 'silent', summary: 'Nothing new this time.', notify: true }
      : { status: 'silent', summary: null, notify: false };
  }
  if (input.turnStatus === 'failed') {
    // A failure is always worth a notification: the owner expected a result.
    const why = input.errorMessage ? runSummary(input.errorMessage) : input.errorCode ?? 'The run failed.';
    return { status: 'failed', summary: why, notify: true };
  }
  const summary = input.text.trim() ? runSummary(input.text) : null;
  const notify = input.policy === undefined ? input.notify : input.policy !== 'never';
  return { status: input.turnStatus, summary, notify: notify && (summary !== null || input.turnStatus !== 'completed') };
}
