import { randomUUID } from 'crypto';
import type { Db } from '../db/index.js';

export type WakePolicy = 'wake_and_ask' | 'scoped_preauth' | 'auto_reject';
/** R6: once at a time, recurring on a timetable, or continuous (again a delay after each run ends). */
export type JobMode = 'once' | 'recurring' | 'continuous';
/** R6: when a run tells the owner. Failures always notify. */
export type NotifyPolicy = 'always' | 'changes' | 'never';
/** R6: why a job stopped on its own. */
export type JobEndReason = 'done' | 'max_runs' | 'until' | 'stopped';

export interface Schedule {
  id: string;
  projectId: string;
  agentId: string;
  cronExpr: string | null;
  runAt: number | null;
  nextRun: number;
  enabled: boolean;
  wakePolicy: WakePolicy;
  preauthJson: string | null;
  lastRunAt: number | null;
  lastStatus: string | null;
  createdAt: number;
  /** R4: the owner's name for the schedule (also the name of the chat its runs go to). */
  title: string | null;
  /** R4: what the agent is asked on each run; null = a schedule from before R4 (never runs a model). */
  prompt: string | null;
  /** R4: false = the run finishes silently (history only). Approvals still notify. */
  notify: boolean;
  /** R4: the chat the runs are written to, set on the first run. */
  sessionId: string | null;
  /** R4: how long an unattended run waits for an approval from the notification; null = default. */
  approvalWindowMs: number | null;
  /** R4: built-in template the schedule came from, if any. */
  template: string | null;
  /** R6 job fields. */
  mode: JobMode;
  /** Continuous: wait after a run ends before the next starts. */
  delayMs: number | null;
  notifyPolicy: NotifyPolicy;
  maxRuns: number | null;
  untilAt: number | null;
  /** Runs started so far (counts toward maxRuns). */
  runCount: number;
  endedReason: JobEndReason | null;
  /** The agent may end the job by replying JOB_DONE. */
  agentCanEnd: boolean;
  /** Agent that created the job through self-setup (approved by the owner); null = the owner. */
  createdBy: string | null;
}

/** Fields R4 and R6 added to a schedule; all optional on input. */
export interface ScheduleTaskFields {
  title?: string | null;
  prompt?: string | null;
  notify?: boolean;
  approvalWindowMs?: number | null;
  template?: string | null;
  mode?: JobMode | null;
  delayMs?: number | null;
  notifyPolicy?: NotifyPolicy | null;
  maxRuns?: number | null;
  untilAt?: number | null;
  agentCanEnd?: boolean;
  createdBy?: string | null;
}

export interface ScheduleInput extends ScheduleTaskFields {
  id?: string;
  /** Optional: the manager is already scoped to a project on construction. */
  projectId?: string;
  agentId: string;
  cronExpr?: string | null;
  runAt?: number | null;
  nextRun?: number;
  enabled?: boolean;
  wakePolicy?: WakePolicy;
  preauthJson?: string | null;
}

export interface SchedulePatch extends ScheduleTaskFields {
  id: string;
  agentId?: string;
  cronExpr?: string | null;
  runAt?: number | null;
  nextRun?: number;
  enabled?: boolean;
  wakePolicy?: WakePolicy;
  preauthJson?: string | null;
}

export interface ScheduleMirrorEntry {
  id: string;
  projectId: string;
  agentId: string;
  cronExpr?: string | null;
  runAt?: number | null;
  nextRun: number;
  enabled: boolean;
  wakePolicy?: WakePolicy;
  title?: string | null;
  prompt?: string | null;
  notify?: boolean;
  sessionId?: string | null;
  approvalWindowMs?: number | null;
  template?: string | null;
  lastRunAt?: number | null;
  lastStatus?: string | null;
  mode?: JobMode;
  delayMs?: number | null;
  notifyPolicy?: NotifyPolicy;
  maxRuns?: number | null;
  untilAt?: number | null;
  runCount?: number;
  endedReason?: JobEndReason | null;
  agentCanEnd?: boolean;
  createdBy?: string | null;
}

/** Longest prompt a schedule may carry. */
export const SCHEDULE_PROMPT_MAX = 4_000;
/** Longest schedule title. */
export const SCHEDULE_TITLE_MAX = 80;
/** Default time an unattended run waits for an approval from the notification. */
export const DEFAULT_APPROVAL_WINDOW_MS = 15 * 60_000;
/** Bounds of a schedule's approval window (0 = deny every change without asking). */
export const MAX_APPROVAL_WINDOW_MS = 60 * 60_000;
/** R6: shortest gap between two runs of a job (continuous delay, or recurring interval). */
export const MIN_JOB_DELAY_MS = 5 * 60_000;
/** R6: longest continuous delay. */
export const MAX_JOB_DELAY_MS = 7 * 24 * 60 * 60_000;
export const MAX_JOB_RUNS = 1_000;
/**
 * R6: while a continuous run is under way its next run is parked this far after the delay, so an
 * alarm during a long run (or a runtime that died mid-run) never starts a second run on top of it.
 * When the run finishes the next run is set to its end plus the delay.
 */
export const CONTINUOUS_RUN_GUARD_MS = 60 * 60_000;

const MODES: JobMode[] = ['once', 'recurring', 'continuous'];
const POLICIES: NotifyPolicy[] = ['always', 'changes', 'never'];

function cleanMode(value: unknown, cronExpr: string | null): JobMode {
  if (value === undefined || value === null) return cronExpr ? 'recurring' : 'once';
  if (!MODES.includes(value as JobMode)) throw new Error(`Invalid job mode: ${String(value)}`);
  return value as JobMode;
}

function cleanPolicy(value: unknown): NotifyPolicy | null {
  if (value === undefined || value === null) return null;
  if (!POLICIES.includes(value as NotifyPolicy)) throw new Error(`Invalid notify policy: ${String(value)}`);
  return value as NotifyPolicy;
}

function cleanDelay(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < MIN_JOB_DELAY_MS || value > MAX_JOB_DELAY_MS) {
    throw new Error(`delay must be between ${MIN_JOB_DELAY_MS / 60_000} minutes and ${MAX_JOB_DELAY_MS / 86_400_000} days`);
  }
  return Math.floor(value);
}

function cleanMaxRuns(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_JOB_RUNS) throw new Error(`maxRuns must be between 1 and ${MAX_JOB_RUNS}`);
  return value;
}

function cleanUntil(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new Error('untilAt must be a time');
  return Math.floor(value);
}

/** R6: a recurring timetable may not run more often than every MIN_JOB_DELAY_MS. */
export function cronTooFrequent(cronExpr: string, from = Date.now()): boolean {
  let at = from;
  let prev: number | null = null;
  for (let i = 0; i < 12; i++) {
    const next = computeNextCron(cronExpr, at);
    if (next === null) return false;
    if (prev !== null && next - prev < MIN_JOB_DELAY_MS) return true;
    prev = next;
    at = next;
  }
  return false;
}

/** Check that a job's timing fits its mode. Throws with a reason. */
export function checkJobTiming(mode: JobMode, timing: { cronExpr: string | null; runAt: number | null; delayMs: number | null }): void {
  if (mode === 'continuous' && timing.delayMs === null) throw new Error('A continuous job needs a delay');
  if (mode === 'recurring' && !timing.cronExpr) throw new Error('A recurring job needs a timetable');
  if (mode === 'once' && timing.runAt === null && !timing.cronExpr) throw new Error('A one-time job needs a time');
}

function cleanText(value: unknown, max: number, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new Error(`${field} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > max) throw new Error(`${field} is longer than ${max} characters`);
  return trimmed;
}

function cleanWindow(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_APPROVAL_WINDOW_MS) {
    throw new Error(`approvalWindowMs must be between 0 and ${MAX_APPROVAL_WINDOW_MS}`);
  }
  return Math.floor(value);
}

const WAKE_POLICIES: WakePolicy[] = ['wake_and_ask', 'scoped_preauth', 'auto_reject'];

function isWakePolicy(value: unknown): value is WakePolicy {
  return typeof value === 'string' && WAKE_POLICIES.includes(value as WakePolicy);
}

interface ScheduleRow {
  id: string;
  project_id: string;
  agent_id: string;
  cron_expr: string | null;
  run_at: number | null;
  next_run: number;
  enabled: number;
  wake_policy: string;
  preauth_json: string | null;
  last_run_at: number | null;
  last_status: string | null;
  created_at: number;
  title?: string | null;
  prompt?: string | null;
  notify?: number | null;
  session_id?: string | null;
  approval_window_ms?: number | null;
  template?: string | null;
  mode?: string | null;
  delay_ms?: number | null;
  notify_policy?: string | null;
  max_runs?: number | null;
  until_at?: number | null;
  run_count?: number | null;
  ended_reason?: string | null;
  agent_can_end?: number | null;
  created_by?: string | null;
}

function toSchedule(row: ScheduleRow): Schedule {
  const notify = row.notify !== 0;
  return {
    id: row.id,
    projectId: row.project_id,
    agentId: row.agent_id,
    cronExpr: row.cron_expr,
    runAt: row.run_at,
    nextRun: row.next_run,
    enabled: row.enabled === 1,
    wakePolicy: row.wake_policy as WakePolicy,
    preauthJson: row.preauth_json,
    lastRunAt: row.last_run_at,
    lastStatus: row.last_status,
    createdAt: row.created_at,
    title: row.title ?? null,
    prompt: row.prompt ?? null,
    notify,
    sessionId: row.session_id ?? null,
    approvalWindowMs: row.approval_window_ms ?? null,
    template: row.template ?? null,
    mode: MODES.includes(row.mode as JobMode) ? row.mode as JobMode : (row.cron_expr ? 'recurring' : 'once'),
    delayMs: row.delay_ms ?? null,
    notifyPolicy: POLICIES.includes(row.notify_policy as NotifyPolicy) ? row.notify_policy as NotifyPolicy : (notify ? 'changes' : 'never'),
    maxRuns: row.max_runs ?? null,
    untilAt: row.until_at ?? null,
    runCount: row.run_count ?? 0,
    endedReason: (row.ended_reason as JobEndReason | null | undefined) ?? null,
    agentCanEnd: row.agent_can_end === 1,
    createdBy: row.created_by ?? null,
  };
}

/** Parse a single cron field (e.g. "0", star-slash-five, ranges, lists, steps) into allowed values. */
function parseCronField(field: string, min: number, max: number): Set<number> {
  const result = new Set<number>();
  const parts = field.split(',');
  for (const part of parts) {
    if (part === '') continue;
    let step = 1;
    let base = part;
    if (part.includes('/')) {
      const [b, s] = part.split('/');
      step = parseInt(s, 10);
      base = b;
      if (!Number.isInteger(step) || step <= 0) {
        throw new Error(`Invalid cron step in field: ${part}`);
      }
    }
    let start: number;
    let end: number;
    if (base === '*') {
      start = min;
      end = max;
    } else if (base.includes('-')) {
      const [a, b] = base.split('-');
      start = parseInt(a, 10);
      end = parseInt(b, 10);
    } else {
      start = end = parseInt(base, 10);
    }
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) {
      throw new Error(`Invalid cron range in field: ${part}`);
    }
    for (let i = start; i <= end; i += step) {
      result.add(i);
    }
  }
  return result;
}

function fieldIsAll(field: string, min: number, max: number): boolean {
  return parseCronField(field, min, max).size === max - min + 1;
}

/** Compute the next run timestamp strictly after `fromTime` for a 5-part cron expression. */
function computeNextCron(cronExpr: string, fromTime: number): number | null {
  const parts = cronExpr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`Cron expression must have exactly 5 fields: ${cronExpr}`);
  const minutes = parseCronField(parts[0], 0, 59);
  const hours = parseCronField(parts[1], 0, 23);
  const doms = parseCronField(parts[2], 1, 31);
  const months = parseCronField(parts[3], 1, 12);
  const dows = parseCronField(parts[4], 0, 6);

  const domAll = doms.size === 31;
  const dowAll = dows.size === 7;

  // Start at the next minute boundary strictly after fromTime.
  let start = Math.ceil(fromTime / 60000) * 60000;
  if (start <= fromTime) start += 60000;

  const maxIter = 5 * 365 * 24 * 60; // ~5 years of minutes
  for (let i = 0; i < maxIter; i++) {
    const date = new Date(start);
    const minute = date.getMinutes();
    const hour = date.getHours();
    const dom = date.getDate();
    const month = date.getMonth() + 1;
    const dow = date.getDay();

    if (!months.has(month)) {
      const d = new Date(start);
      d.setMonth(d.getMonth() + 1, 1);
      d.setHours(0, 0, 0, 0);
      start = d.getTime();
      continue;
    }

    let dayMatch: boolean;
    if (domAll && dowAll) dayMatch = true;
    else if (domAll) dayMatch = dows.has(dow);
    else if (dowAll) dayMatch = doms.has(dom);
    else dayMatch = doms.has(dom) || dows.has(dow);

    if (!dayMatch) {
      const d = new Date(start);
      d.setDate(d.getDate() + 1);
      d.setHours(0, 0, 0, 0);
      start = d.getTime();
      continue;
    }

    if (!hours.has(hour)) {
      const d = new Date(start);
      d.setHours(hour + 1, 0, 0, 0);
      start = d.getTime();
      continue;
    }

    if (!minutes.has(minute)) {
      start += 60000;
      continue;
    }

    return start;
  }
  return null;
}

/**
 * Compute the next run timestamp strictly after `fromTime`.
 * - One-time schedule (cronExpr null): nextRun is `runAt` if `runAt > fromTime`, else null.
 * - Cron schedule: next occurrence strictly after `fromTime`.
 */
export function computeNextRun(
  schedule: { cronExpr: string | null; runAt: number | null; mode?: JobMode; delayMs?: number | null },
  fromTime: number
): number | null {
  // R6 continuous: the first run starts at runAt (or now); later ones are set when a run ends.
  if (schedule.mode === 'continuous') return schedule.runAt != null && schedule.runAt > fromTime ? schedule.runAt : fromTime;
  if (schedule.cronExpr) return computeNextCron(schedule.cronExpr, fromTime);
  if (schedule.runAt != null && schedule.runAt > fromTime) return schedule.runAt;
  return null;
}

export class ScheduleManager {
  private db: Db;
  private projectId: string;

  constructor(db: Db, projectId: string) {
    this.db = db;
    this.projectId = projectId;
  }

  /** The database this manager writes (R4: run history lives beside the schedules). */
  get database(): Db {
    return this.db;
  }

  get project(): string {
    return this.projectId;
  }

  create(input: ScheduleInput): Schedule {
    const id = input.id ?? randomUUID();
    const now = Date.now();
    const cronExpr = input.cronExpr ?? null;
    const runAt = input.runAt ?? null;
    const enabled = input.enabled ?? true;
    const wakePolicy = input.wakePolicy ?? 'wake_and_ask';
    if (!isWakePolicy(wakePolicy)) throw new Error(`Invalid wake policy: ${wakePolicy}`);
    if (cronExpr) computeNextCron(cronExpr, now); // reject a malformed expression before storing it
    const title = cleanText(input.title, SCHEDULE_TITLE_MAX, 'title');
    const prompt = cleanText(input.prompt, SCHEDULE_PROMPT_MAX, 'prompt');
    const approvalWindowMs = cleanWindow(input.approvalWindowMs);
    const template = cleanText(input.template, 40, 'template');
    const mode = cleanMode(input.mode, cronExpr);
    const delayMs = cleanDelay(input.delayMs);
    checkJobTiming(mode, { cronExpr, runAt, delayMs });
    if (cronExpr && mode === 'recurring' && input.createdBy && cronTooFrequent(cronExpr, now)) throw new Error('A job may run at most every 5 minutes');
    const policy = cleanPolicy(input.notifyPolicy) ?? (input.notify === false ? 'never' : 'changes');
    const maxRuns = cleanMaxRuns(input.maxRuns);
    const untilAt = cleanUntil(input.untilAt);
    const nextRun =
      input.nextRun ?? computeNextRun({ cronExpr, runAt, mode, delayMs }, now) ?? (runAt ?? now);

    this.db.run(
      `INSERT INTO schedules (id, project_id, agent_id, cron_expr, run_at, next_run, enabled, wake_policy, preauth_json, last_run_at, last_status, created_at,
                              title, prompt, notify, session_id, approval_window_ms, template,
                              mode, delay_ms, notify_policy, max_runs, until_at, run_count, agent_can_end, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      id,
      this.projectId,
      input.agentId,
      cronExpr,
      runAt,
      nextRun,
      enabled ? 1 : 0,
      wakePolicy,
      input.preauthJson ?? null,
      now,
      title,
      prompt,
      policy === 'never' ? 0 : 1,
      approvalWindowMs,
      template,
      mode,
      delayMs,
      policy,
      maxRuns,
      untilAt,
      input.agentCanEnd ? 1 : 0,
      input.createdBy ?? null,
    );
    return this.get(id)!;
  }

  upsert(input: ScheduleInput): Schedule {
    if (!input.id) return this.create(input);
    const existing = this.get(input.id);
    if (!existing) return this.create(input);
    return this.update({ id: input.id, ...input } as SchedulePatch);
  }

  get(id: string): Schedule | undefined {
    const rows = this.db.query<ScheduleRow>('SELECT * FROM schedules WHERE id = ?', id);
    const row = rows[0];
    return row ? toSchedule(row) : undefined;
  }

  list(opts?: { enabledOnly?: boolean }): Schedule[] {
    const sql = opts?.enabledOnly
      ? 'SELECT * FROM schedules WHERE project_id = ? AND enabled = 1 ORDER BY next_run ASC'
      : 'SELECT * FROM schedules WHERE project_id = ? ORDER BY next_run ASC';
    return this.db.query<ScheduleRow>(sql, this.projectId).map(toSchedule);
  }

  update(patch: SchedulePatch): Schedule {
    const existing = this.get(patch.id);
    if (!existing) throw new Error(`Schedule not found: ${patch.id}`);
    const cronExpr = patch.cronExpr !== undefined ? patch.cronExpr : existing.cronExpr;
    const runAt = patch.runAt !== undefined ? patch.runAt : existing.runAt;
    const agentId = patch.agentId ?? existing.agentId;
    const enabled = patch.enabled ?? existing.enabled;
    const wakePolicy = patch.wakePolicy ?? existing.wakePolicy;
    const preauthJson = patch.preauthJson !== undefined ? patch.preauthJson : existing.preauthJson;
    if (!isWakePolicy(wakePolicy)) throw new Error(`Invalid wake policy: ${wakePolicy}`);
    if (cronExpr) computeNextCron(cronExpr, Date.now());
    const title = patch.title !== undefined ? cleanText(patch.title, SCHEDULE_TITLE_MAX, 'title') : existing.title;
    const prompt = patch.prompt !== undefined ? cleanText(patch.prompt, SCHEDULE_PROMPT_MAX, 'prompt') : existing.prompt;
    const approvalWindowMs = patch.approvalWindowMs !== undefined ? cleanWindow(patch.approvalWindowMs) : existing.approvalWindowMs;
    const template = patch.template !== undefined ? cleanText(patch.template, 40, 'template') : existing.template;
    const mode = patch.mode !== undefined && patch.mode !== null ? cleanMode(patch.mode, cronExpr) : (patch.cronExpr !== undefined || patch.runAt !== undefined) && existing.mode !== 'continuous' ? cleanMode(null, cronExpr) : existing.mode;
    const delayMs = patch.delayMs !== undefined ? cleanDelay(patch.delayMs) : existing.delayMs;
    checkJobTiming(mode, { cronExpr, runAt, delayMs });
    const policy = patch.notifyPolicy !== undefined && patch.notifyPolicy !== null ? cleanPolicy(patch.notifyPolicy)!
      : patch.notify !== undefined ? (patch.notify ? (existing.notifyPolicy === 'never' ? 'changes' : existing.notifyPolicy) : 'never')
      : existing.notifyPolicy;
    const notify = policy !== 'never';
    const maxRuns = patch.maxRuns !== undefined ? cleanMaxRuns(patch.maxRuns) : existing.maxRuns;
    const untilAt = patch.untilAt !== undefined ? cleanUntil(patch.untilAt) : existing.untilAt;
    const agentCanEnd = patch.agentCanEnd ?? existing.agentCanEnd;
    // Turning a job back on clears why it ended; a job that ended on its count starts counting again.
    const restarted = enabled && !existing.enabled;
    const endedReason = restarted ? null : existing.endedReason;
    const runCount = restarted && existing.endedReason === 'max_runs' ? 0 : existing.runCount;
    // A one-time schedule that already ran keeps its old next_run unless it is given a new time.
    // An edited continuous job keeps its place in the cycle (an edit is not a reason to run now).
    const keepCycle = mode === 'continuous' && existing.mode === 'continuous' && existing.enabled && !restarted && delayMs === existing.delayMs;
    const nextRun = patch.nextRun ?? (keepCycle ? existing.nextRun : computeNextRun({ cronExpr, runAt, mode, delayMs }, Date.now())) ?? existing.nextRun;
    // Another agent means another chat: the next run starts a new one.
    const sessionId = agentId === existing.agentId ? existing.sessionId : null;

    this.db.run(
      `UPDATE schedules SET agent_id=?, cron_expr=?, run_at=?, next_run=?, enabled=?, wake_policy=?, preauth_json=?,
                            title=?, prompt=?, notify=?, approval_window_ms=?, template=?, session_id=?,
                            mode=?, delay_ms=?, notify_policy=?, max_runs=?, until_at=?, agent_can_end=?, ended_reason=?, run_count=? WHERE id=?`,
      agentId,
      cronExpr,
      runAt,
      nextRun,
      enabled ? 1 : 0,
      wakePolicy,
      preauthJson,
      title,
      prompt,
      notify ? 1 : 0,
      approvalWindowMs,
      template,
      sessionId,
      mode,
      delayMs,
      policy,
      maxRuns,
      untilAt,
      agentCanEnd ? 1 : 0,
      endedReason,
      runCount,
      patch.id
    );
    return this.get(patch.id)!;
  }

  delete(id: string): boolean {
    const result = this.db.run('DELETE FROM schedules WHERE id = ?', id);
    try { this.db.run('DELETE FROM schedule_runs WHERE schedule_id = ?', id); } catch { /* a database before R4 */ }
    return (result.changes ?? 0) > 0;
  }

  /** Remember the chat a schedule's runs are written to. */
  setSession(id: string, sessionId: string): void {
    this.db.run('UPDATE schedules SET session_id = ? WHERE id = ?', sessionId, id);
  }

  /** Record how the latest run ended (shown on the Schedules screen). */
  setLastStatus(id: string, status: string): void {
    this.db.run('UPDATE schedules SET last_status = ? WHERE id = ?', status, id);
  }

  /**
   * "Run now" (R4): record the manual firing; the caller starts the run. The schedule's own
   * timetable (next_run, enabled) is left as it was, so a manual run never skips the next one.
   */
  runNow(id: string, now = Date.now()): Schedule {
    const existing = this.get(id);
    if (!existing) throw new Error(`Schedule not found: ${id}`);
    this.db.run('UPDATE schedules SET last_run_at = ?, last_status = ? WHERE id = ?', now, 'manual', id);
    return this.get(id)!;
  }

  /**
   * Advance due schedules and return the ones to run now. Recurring jobs move to their next time,
   * one-time jobs turn off, continuous jobs are parked (CONTINUOUS_RUN_GUARD_MS) until their run
   * ends (`finishRun`). A job past its end date stops without running; a job's last allowed run
   * still runs and then stops.
   */
  advanceDueSchedules(now = Date.now()): Schedule[] {
    const due = this.list({ enabledOnly: true }).filter((s) => s.nextRun <= now);
    const run: Schedule[] = [];
    for (const s of due) {
      if (s.untilAt !== null && s.untilAt < now) {
        this.end(s.id, 'until');
        continue;
      }
      const count = s.runCount + 1;
      const last = s.maxRuns !== null && count >= s.maxRuns;
      if (s.mode === 'continuous') {
        this.db.run(
          'UPDATE schedules SET last_run_at = ?, next_run = ?, last_status = ?, run_count = ? WHERE id = ?',
          now, now + (s.delayMs ?? MIN_JOB_DELAY_MS) + CONTINUOUS_RUN_GUARD_MS, 'due', count, s.id,
        );
      } else if (s.cronExpr) {
        const next = computeNextRun({ cronExpr: s.cronExpr, runAt: null }, now);
        const pastEnd = s.untilAt !== null && next !== null && next > s.untilAt;
        this.db.run(
          'UPDATE schedules SET last_run_at = ?, next_run = ?, last_status = ?, run_count = ? WHERE id = ?',
          now,
          next ?? (now + 86400000),
          'due',
          count,
          s.id,
        );
        if (last) this.end(s.id, 'max_runs');
        else if (pastEnd) this.end(s.id, 'until');
      } else {
        // One-time runAt schedule: disable after due
        this.db.run(
          'UPDATE schedules SET last_run_at = ?, enabled = 0, last_status = ?, run_count = ? WHERE id = ?',
          now,
          'due',
          count,
          s.id,
        );
      }
      run.push(this.get(s.id) ?? s);
    }
    return run;
  }

  /**
   * R6: a run of this job ended at `now`. A continuous job's next run is `now + delay`; the agent
   * ending the job (`done`), its run count or its end date turn it off.
   */
  finishRun(id: string, outcome: { done?: boolean }, now = Date.now()): Schedule | undefined {
    const s = this.get(id);
    if (!s) return undefined;
    if (outcome.done && s.agentCanEnd && s.enabled) return this.end(id, 'done');
    if (s.mode !== 'continuous' || !s.enabled) return s;
    if (s.maxRuns !== null && s.runCount >= s.maxRuns) return this.end(id, 'max_runs');
    const next = now + (s.delayMs ?? MIN_JOB_DELAY_MS);
    if (s.untilAt !== null && next > s.untilAt) return this.end(id, 'until');
    this.db.run('UPDATE schedules SET next_run = ? WHERE id = ?', next, id);
    return this.get(id);
  }

  /** Turn a job off and remember why. */
  end(id: string, reason: JobEndReason): Schedule | undefined {
    this.db.run('UPDATE schedules SET enabled = 0, ended_reason = ? WHERE id = ?', reason, id);
    return this.get(id);
  }

  /** Return the mirrored entries for the supervisor Room mirror and the Jobs screen. */
  getSyncPayload(): ScheduleMirrorEntry[] {
    return this.list().map((s) => ({
      id: s.id,
      projectId: s.projectId,
      agentId: s.agentId,
      cronExpr: s.cronExpr,
      runAt: s.runAt,
      nextRun: s.nextRun,
      enabled: s.enabled,
      wakePolicy: s.wakePolicy,
      title: s.title,
      prompt: s.prompt,
      notify: s.notify,
      sessionId: s.sessionId,
      approvalWindowMs: s.approvalWindowMs,
      template: s.template,
      lastRunAt: s.lastRunAt,
      lastStatus: s.lastStatus,
      mode: s.mode,
      delayMs: s.delayMs,
      notifyPolicy: s.notifyPolicy,
      maxRuns: s.maxRuns,
      untilAt: s.untilAt,
      runCount: s.runCount,
      endedReason: s.endedReason,
      agentCanEnd: s.agentCanEnd,
      createdBy: s.createdBy,
    }));
  }

  /** Earliest next_run among enabled schedules, or null when none are enabled. */
  getEarliestNextRun(): number | null {
    const entries = this.list({ enabledOnly: true });
    if (entries.length === 0) return null;
    return Math.min(...entries.map((e) => e.nextRun));
  }
}
