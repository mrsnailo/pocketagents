/**
 * R6 self-setup: jobs an agent sets up for itself — work it does by itself in the background
 * (R4 scheduled runs). Three modes: once at a time, recurring on a timetable, continuous (run,
 * wait a delay after the run ends, run again). Creating or stopping a job asks the owner every
 * time; the ask shows the mode, timing, stop condition, notifications and the whole task.
 */
import {
  cronTooFrequent, MAX_JOB_DELAY_MS, MAX_JOB_RUNS, MIN_JOB_DELAY_MS, SCHEDULE_PROMPT_MAX, SCHEDULE_TITLE_MAX,
  type JobMode, type NotifyPolicy, type Schedule, type ScheduleManager,
} from '../scheduler/index.js';
import type { SetupChange, SetupChangeStore } from './changes.ts';
import type { SetupTool } from './index.ts';

export interface JobsAccess {
  /** Every project's job store. */
  scopes(): Array<{ projectId: string; manager: ScheduleManager }>;
  projectOfSession(sessionId: string): string | undefined;
  projectName(projectId: string): string | undefined;
  /** Tell the supervisor (alarms) and the Jobs screen that jobs changed. */
  sync(): void;
}

export interface JobsDeps {
  jobs: JobsAccess;
  changes: SetupChangeStore;
  onChange?: (change: SetupChange) => void;
  now?: () => number;
}

const ERROR = (code: string, message: string) => ({ ok: false, error: code, message });
const pad = (n: number) => String(n).padStart(2, '0');

/** Local time as `2026-11-14 18:00` (no locale data needed). */
export function localTime(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Plain words for a timetable the job tools create; other cron expressions are shown as they are. */
export function describeCron(cron: string): string {
  const [m, h, dom, mon, dow] = cron.trim().split(/\s+/);
  const daily = /^\d+$/.test(m) && /^\d+$/.test(h) && dom === '*' && mon === '*';
  if (daily && dow === '*') return `Every day at ${pad(+h)}:${pad(+m)}`;
  if (daily && dow === '1-5') return `Weekdays at ${pad(+h)}:${pad(+m)}`;
  const everyMin = m.match(/^\*\/(\d+)$/);
  if (everyMin && h === '*' && dom === '*' && mon === '*' && dow === '*') return `Every ${everyMin[1]} minutes`;
  const everyHour = h.match(/^\*\/(\d+)$/);
  if (/^\d+$/.test(m) && everyHour && dom === '*' && mon === '*' && dow === '*') return `Every ${everyHour[1]} hours`;
  if (m === '0' && h === '*' && dom === '*' && mon === '*' && dow === '*') return 'Every hour';
  return `On the timetable "${cron}"`;
}

export interface JobSpec {
  title: string;
  prompt: string;
  mode: JobMode;
  cronExpr: string | null;
  runAt: number | null;
  delayMs: number | null;
  notifyPolicy: NotifyPolicy;
  maxRuns: number | null;
  untilAt: number | null;
  agentCanEnd: boolean;
}

/** Parse a local date-time the agent gave (`2026-11-14T18:00`, with or without an offset). */
function parseTime(raw: unknown, dateOnly: 'end-of-day' | 'refuse' = 'refuse'): number | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const t = raw.trim();
  const day = t.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  // A bare date is a local day: "until 2026-12-01" means to the end of that day.
  if (day) return dateOnly === 'end-of-day' ? new Date(+day[1], +day[2] - 1, +day[3], 23, 59).getTime() : NaN;
  if (!/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2})?)?(Z|[+-]\d{2}:?\d{2})?$/.test(t)) return NaN;
  const ms = Date.parse(t.includes('T') || t.length <= 10 ? t : t.replace(' ', 'T'));
  return Number.isFinite(ms) ? ms : NaN;
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** Build a job from the agent's arguments, or say what is wrong in words it can act on. */
export function jobSpecFrom(args: Record<string, unknown>, now: number): { spec: JobSpec } | { fault: string } {
  const prompt = typeof args.task === 'string' ? args.task.trim() : '';
  if (!prompt) return { fault: 'task is required: what the agent does on each run' };
  if (prompt.length > SCHEDULE_PROMPT_MAX) return { fault: `task is longer than ${SCHEDULE_PROMPT_MAX} characters` };
  const title = (typeof args.title === 'string' && args.title.trim() ? args.title.trim() : prompt.split(/[.\n]/)[0]).replace(/\s+/g, ' ').slice(0, SCHEDULE_TITLE_MAX);
  const mode = args.mode;
  if (mode !== 'once' && mode !== 'recurring' && mode !== 'continuous') return { fault: 'mode must be "once", "recurring" or "continuous"' };
  const policy = args.notify ?? 'changes';
  if (policy !== 'always' && policy !== 'changes' && policy !== 'never') return { fault: 'notify must be "always", "changes" or "never"' };
  const maxRuns = num(args.max_runs);
  if (args.max_runs !== undefined && (maxRuns === undefined || !Number.isInteger(maxRuns) || maxRuns < 1 || maxRuns > MAX_JOB_RUNS)) return { fault: `max_runs must be a whole number from 1 to ${MAX_JOB_RUNS}` };
  const until = parseTime(args.until, 'end-of-day');
  if (until !== null && (Number.isNaN(until) || until <= now)) return { fault: 'until must be a future date or time like 2026-12-01 or 2026-12-01T18:00' };
  const agentCanEnd = args.stop_when_done !== false;

  let cronExpr: string | null = null;
  let runAt: number | null = null;
  let delayMs: number | null = null;
  if (mode === 'once') {
    const at = parseTime(args.at);
    if (at === null || Number.isNaN(at)) return { fault: 'a "once" job needs at, a local time like 2026-11-14T18:00' };
    if (at <= now) return { fault: 'at is in the past' };
    runAt = at;
  } else if (mode === 'recurring') {
    const every = num(args.every_minutes);
    const daily = typeof args.daily_at === 'string' ? args.daily_at.trim() : '';
    if (typeof args.cron === 'string' && args.cron.trim()) {
      cronExpr = args.cron.trim().replace(/\s+/g, ' ');
    } else if (daily) {
      const m = daily.match(/^(\d{1,2}):(\d{2})$/);
      if (!m || +m[1] > 23 || +m[2] > 59) return { fault: 'daily_at must be a time like 08:00' };
      cronExpr = `${+m[2]} ${+m[1]} * * ${args.weekdays_only === true ? '1-5' : '*'}`;
    } else if (every !== undefined) {
      if (!Number.isInteger(every) || every < 5) return { fault: 'every_minutes must be a whole number of at least 5' };
      if (every < 60 && 60 % every === 0) cronExpr = `*/${every} * * * *`;
      else if (every % 60 === 0 && 24 % (every / 60) === 0) cronExpr = every === 60 ? '0 * * * *' : `0 */${every / 60} * * *`;
      else return { fault: 'every_minutes must divide an hour (5, 10, 15, 20, 30) or a day in whole hours (60, 120, 180, 240, 360, 480, 720); otherwise give a cron timetable' };
    } else {
      return { fault: 'a "recurring" job needs daily_at (with weekdays_only), every_minutes or cron' };
    }
    try {
      if (cronTooFrequent(cronExpr, now)) return { fault: 'a job may run at most every 5 minutes' };
    } catch (e) {
      return { fault: `cron is not valid: ${e instanceof Error ? e.message : String(e)}` };
    }
  } else {
    const delay = num(args.delay_minutes);
    if (delay === undefined) return { fault: 'a "continuous" job needs delay_minutes: how long to wait after each run ends' };
    delayMs = Math.round(delay * 60_000);
    if (delayMs < MIN_JOB_DELAY_MS || delayMs > MAX_JOB_DELAY_MS) return { fault: `delay_minutes must be from ${MIN_JOB_DELAY_MS / 60_000} to ${MAX_JOB_DELAY_MS / 60_000}` };
    const start = parseTime(args.at);
    if (start !== null && (Number.isNaN(start) || start <= now)) return { fault: 'at (the first run) must be a future local time' };
    runAt = start;
  }
  return { spec: { title, prompt, mode, cronExpr, runAt, delayMs, notifyPolicy: policy, maxRuns: maxRuns ?? null, untilAt: until, agentCanEnd } };
}

export function timingText(s: Pick<JobSpec, 'mode' | 'cronExpr' | 'runAt' | 'delayMs'>): string {
  if (s.mode === 'once') return `Once, ${s.runAt ? localTime(s.runAt) : 'at its time'}`;
  if (s.mode === 'continuous') {
    const m = Math.round((s.delayMs ?? 0) / 60_000);
    return `Keep going: ${m >= 120 && m % 60 === 0 ? `${m / 60} hours` : `${m} min`} after each run ends${s.runAt ? `, first ${localTime(s.runAt)}` : ', first run now'}`;
  }
  return s.cronExpr ? describeCron(s.cronExpr) : 'Recurring';
}

export function stopText(s: Pick<JobSpec, 'mode' | 'maxRuns' | 'untilAt' | 'agentCanEnd'>): string {
  if (s.mode === 'once') return 'After its one run';
  const parts = [
    ...(s.agentCanEnd ? ['when the agent says the goal is reached'] : []),
    ...(s.maxRuns ? [`after ${s.maxRuns} run${s.maxRuns === 1 ? '' : 's'}`] : []),
    ...(s.untilAt ? [`on ${localTime(s.untilAt)}`] : []),
  ];
  return parts.length ? parts.join(', or ').replace(/^./, (c) => c.toUpperCase()) : 'Only when you turn it off';
}

export const NOTIFY_TEXT: Record<NotifyPolicy, string> = {
  always: 'After every run. Failures always.',
  changes: 'Only when something changed or needs you. Failures always.',
  never: 'Only when a run fails.',
};

function jobView(s: Schedule, projectName?: string) {
  return {
    jobId: s.id, title: s.title, mode: s.mode, timing: timingText(s), stops: stopText(s), notify: s.notifyPolicy,
    enabled: s.enabled, nextRun: s.enabled ? localTime(s.nextRun) : null, runs: s.runCount, lastStatus: s.lastStatus,
    endedReason: s.endedReason, project: projectName ?? s.projectId, madeByYou: s.createdBy !== null,
  };
}

export function jobTools(deps: JobsDeps): SetupTool[] {
  const now = () => deps.now?.() ?? Date.now();
  const find = (id: string) => {
    for (const scope of deps.jobs.scopes()) {
      const s = scope.manager.get(id);
      if (s) return { scope, s };
    }
    return undefined;
  };
  deps.changes.registerUndo('job_create', (change) => {
    const hit = change.targetId ? find(change.targetId) : undefined;
    if (hit) hit.scope.manager.delete(hit.s.id);
    deps.jobs.sync();
  });
  deps.changes.registerUndo('job_stop', (change) => {
    const hit = change.targetId ? find(change.targetId) : undefined;
    if (!hit) throw new Error('JOB_NOT_FOUND');
    hit.scope.manager.update({ id: hit.s.id, enabled: true });
    deps.jobs.sync();
  });

  return [
    {
      kind: 'setup_job_create',
      definition: {
        name: 'job_create',
        description: 'Propose a job you run by yourself in the background: once at a time, recurring, or continuous (again a delay after each run ends). The owner approves.',
        inputSchema: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'Short name' },
            task: { type: 'string', description: 'What to do on each run, written to yourself' },
            mode: { type: 'string', enum: ['once', 'recurring', 'continuous'] },
            at: { type: 'string', description: 'once: local time 2026-11-14T18:00; continuous: optional first run' },
            daily_at: { type: 'string', description: 'recurring: time like 08:00' },
            weekdays_only: { type: 'boolean', description: 'recurring with daily_at: Monday to Friday' },
            every_minutes: { type: 'integer', description: 'recurring: interval, e.g. 120' },
            cron: { type: 'string', description: 'recurring: 5-field cron instead' },
            delay_minutes: { type: 'number', description: 'continuous: wait after each run ends (at least 5)' },
            notify: { type: 'string', enum: ['always', 'changes', 'never'], description: 'Default changes' },
            max_runs: { type: 'integer' },
            until: { type: 'string', description: 'Stop after this local date or time' },
            stop_when_done: { type: 'boolean', description: 'Default true: you may end the job by replying JOB_DONE' },
            why: { type: 'string' },
          },
          required: ['task', 'mode'],
        },
      },
      prepare(args, ctx) {
        const parsed = jobSpecFrom(args, now());
        // Times are the phone's local time; the model may not know the clock, so faults carry it.
        if ('fault' in parsed) return { error: `INVALID_ARGUMENT: ${parsed.fault} (it is now ${localTime(now())} on this phone)` };
        const spec = parsed.spec;
        const projectId = (ctx.sessionId && deps.jobs.projectOfSession(ctx.sessionId)) || deps.jobs.scopes()[0]?.projectId;
        if (!projectId || !deps.jobs.scopes().some((s) => s.projectId === projectId)) return { error: 'JOBS_UNAVAILABLE: jobs cannot be created here' };
        const facts = [
          { label: 'Mode', value: timingText(spec) },
          { label: 'Stops', value: stopText(spec) },
          { label: 'Tells you', value: NOTIFY_TEXT[spec.notifyPolicy] },
          { label: 'Project', value: deps.jobs.projectName(projectId) ?? projectId },
        ];
        return {
          summary: `${ctx.agentName ?? 'Your agent'} wants to start the job ${spec.title}`,
          payload: { ...spec, projectId, title: spec.title, prompt: spec.prompt, facts },
        };
      },
      apply(payload, ctx) {
        const projectId = String(payload.projectId);
        const scope = deps.jobs.scopes().find((s) => s.projectId === projectId);
        if (!scope) return ERROR('PROJECT_NOT_FOUND', 'The project of this job is gone; nothing was created.');
        const p = payload as unknown as JobSpec;
        const job = scope.manager.create({
          agentId: ctx.agentId, title: p.title, prompt: p.prompt, mode: p.mode, cronExpr: p.cronExpr, runAt: p.runAt,
          delayMs: p.delayMs, notifyPolicy: p.notifyPolicy, maxRuns: p.maxRuns, untilAt: p.untilAt, agentCanEnd: p.agentCanEnd,
          createdBy: ctx.agentId, wakePolicy: 'wake_and_ask',
        });
        deps.jobs.sync();
        const change = deps.changes.record({
          agentId: ctx.agentId, sessionId: ctx.sessionId, projectId, approvalId: ctx.approvalId,
          kind: 'job_create', targetId: job.id, title: `Started job “${job.title ?? 'Job'}”`, detail: { projectId, mode: job.mode },
        });
        deps.onChange?.(change);
        return { ok: true, job: jobView(job, deps.jobs.projectName(projectId)), text: `The job "${job.title}" is on. Next run ${localTime(job.nextRun)}. Each run happens without the owner watching; changes ask the owner by notification.` };
      },
    },
    {
      definition: {
        name: 'job_list',
        description: 'List your jobs: timing, next run, runs so far and how each stops.',
        inputSchema: { type: 'object', properties: {} },
      },
      read(_args, ctx) {
        const jobs = deps.jobs.scopes().flatMap((scope) => scope.manager.list().filter((s) => s.agentId === ctx.agentId).map((s) => jobView(s, deps.jobs.projectName(scope.projectId))));
        return { count: jobs.length, jobs };
      },
    },
    {
      kind: 'setup_job_stop',
      definition: {
        name: 'job_stop',
        description: 'Propose stopping one of your jobs (by jobId from job_list). The owner approves.',
        inputSchema: { type: 'object', properties: { job_id: { type: 'string' }, why: { type: 'string' } }, required: ['job_id'] },
      },
      prepare(args, ctx) {
        const id = typeof args.job_id === 'string' ? args.job_id.trim() : '';
        const hit = id ? find(id) : undefined;
        if (!hit || hit.s.agentId !== ctx.agentId) return { error: `JOB_NOT_FOUND: you have no job "${id.slice(0, 60)}"; see job_list` };
        if (!hit.s.enabled) return { error: 'JOB_NOT_RUNNING: this job is already off' };
        return {
          summary: `${ctx.agentName ?? 'Your agent'} wants to stop the job ${hit.s.title ?? id}`,
          payload: { scheduleId: hit.s.id, projectId: hit.scope.projectId, title: hit.s.title, facts: [{ label: 'Runs', value: timingText(hit.s) }] },
        };
      },
      apply(payload, ctx) {
        const hit = find(String(payload.scheduleId));
        if (!hit) return ERROR('JOB_NOT_FOUND', 'The job was deleted meanwhile.');
        hit.scope.manager.end(hit.s.id, 'stopped');
        deps.jobs.sync();
        const change = deps.changes.record({
          agentId: ctx.agentId, sessionId: ctx.sessionId, projectId: hit.scope.projectId, approvalId: ctx.approvalId,
          kind: 'job_stop', targetId: hit.s.id, title: `Stopped job “${hit.s.title ?? 'Job'}”`, detail: { projectId: hit.scope.projectId },
        });
        deps.onChange?.(change);
        return { ok: true, text: `Stopped the job "${hit.s.title}".` };
      },
    },
  ];
}
