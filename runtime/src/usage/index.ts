import type { Db } from '../db/index.js';

export type UsagePurpose =
  | 'chat'
  | 'job'
  | 'sub_agent'
  | 'embedding'
  | 'other'
  | 'cli_agent'
  | 'tool_round'
  | 'summary'
  | 'compaction'
  | 'tool'
  | 'assist';

export const USAGE_PURPOSES: UsagePurpose[] = [
  'chat',
  'job',
  'sub_agent',
  'embedding',
  'other',
  'cli_agent',
  'tool_round',
  'summary',
  'compaction',
  'tool',
  'assist',
];

export type RouteKind = 'api_provider' | 'cli_agent' | 'mcp';

export interface UsageRecord {
  provider: string;
  model: string;
  purpose: UsagePurpose;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  routeKind?: RouteKind;
  projectId?: string;
  agentId?: string;
}

export interface UsageEvent {
  ts: number;
  projectId: string;
  agentId: string;
  sessionId: string;
  turnId: string;
  round: number;
  routeKind: RouteKind;
  provider: string;
  model: string;
  purpose: UsagePurpose;
  tokensIn: number;
  tokensOut: number;
  tokensCached: number;
  tokensReasoning: number;
  estimated: 0 | 1;
  costUsdMicros: number;
  free: 0 | 1;
  latencyMs: number;
  ok: 0 | 1;
  errorCode?: string;
  stopReason?: string;
}

export interface PurposeBreakdown {
  purpose: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface ProviderBreakdown {
  provider: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface ModelBreakdown {
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface AgentBreakdown {
  agentId: string;
  agentName: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface UsageSummary {
  periodDays: number;
  totalCalls: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number;
  byPurpose: PurposeBreakdown[];
  byProvider: ProviderBreakdown[];
}

export interface UsageSummaryV2 {
  groupBy: string;
  totals: {
    turns: number;
    latencyMs: number;
    calls: number;
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
    freeShare: number;
    estimatedShare: number;
  };
  previousTotals: {
    turns: number;
    latencyMs: number;
    calls: number;
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
  };
  series: Array<{
    bucket: string;
    turns: number;
    latencyMs: number;
    calls: number;
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
  }>;
  breakdown: Array<{
    key: string;
    label: string;
    turns: number;
    latencyMs: number;
    calls: number;
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
    share: number;
  }>;
  budgetStatus: {
    spendTodayUsd: number;
    dailyLimitUsd: number | null;
    spendMonthUsd: number;
    isHardCapExceeded: boolean;
  };
  freeShare: number;
  estimatedShare: number;
}

export interface BudgetStatus {
  spendTodayUsd: number;
  dailyLimitUsd: number | null;
  spendMonthUsd: number;
  isHardCapExceeded: boolean;
}

export interface UsageEventRow {
  id: number;
  ts: number;
  project_id: string;
  agent_id: string;
  session_id: string;
  turn_id: string;
  round: number;
  route_kind: string;
  provider: string;
  model: string;
  purpose: string;
  tokens_in: number;
  tokens_out: number;
  tokens_cached: number;
  tokens_reasoning: number;
  estimated: number;
  cost_usd_micros: number;
  free: number;
  latency_ms: number;
  ok: number;
  error_code: string | null;
  stop_reason: string | null;
}

export interface UsageEventsResult {
  rows: Array<UsageEventRow & { agentName?: string }>;
  nextCursor: number | null;
}

export interface UsageTurnResult {
  rows: Array<UsageEventRow & { agentName?: string }>;
}

/** One activity-table row: all rounds of a turn grouped (U2). */
export interface UsageTurnSummaryRow {
  turnId: string;
  agentId: string;
  agentName: string;
  sessionId: string;
  provider: string;
  model: string;
  tokensIn: number;
  tokensOut: number;
  tokensCached: number;
  costUsd: number;
  requestCount: number;
  freeCount: number;
  estimatedCount: number;
  ok: number;
  stopReason: string | null;
  errorCode: string | null;
  latencyMs: number;
  lastTs: number;
}

export interface UsageTurnsResult {
  rows: UsageTurnSummaryRow[];
  nextCursor: string | null;
}

/** Row of the `budgets` table (U2 budget frames). */
export interface BudgetRow {
  scope: 'project' | 'agent';
  scopeId: string;
  kind: 'tokens_day' | 'tokens_job' | 'cost_day' | 'wall_clock_ms' | 'tokens_turn';
  limitValue: number;
  updatedAt: number;
}

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function monthStartIso(): string {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), 1).toISOString().slice(0, 10);
}

function toPurpose(value: unknown): UsagePurpose {
  if (typeof value === 'string' && USAGE_PURPOSES.includes(value as UsagePurpose)) {
    return value as UsagePurpose;
  }
  return 'other';
}

function toRollupPurpose(purpose: UsagePurpose): string {
  const rollupMap: Record<string, string> = {
    tool_round: 'chat',
    summary: 'chat',
    compaction: 'chat',
    sub_agent: 'job',
    embedding: 'other',
    cli_agent: 'cli_agent',
    tool: 'other',
    assist: 'other',
  };
  return rollupMap[purpose] ?? purpose;
}

function dayFromTs(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

function hourBucketFromTs(ts: number): string {
  const d = new Date(ts);
  return d.toISOString().slice(0, 13); // YYYY-MM-DDTHH
}

interface UsageRow {
  day: string;
  provider: string;
  model: string;
  purpose: string;
  tokens_in: number;
  tokens_out: number;
  requests: number;
  cost_usd_micros: number;
}

export class UsageManager {
  private db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  recordUsage(input: UsageRecord): void {
    const day = todayIso();
    const purpose = toPurpose(input.purpose);
    const inputTokens = Math.max(0, Math.floor(input.inputTokens));
    const outputTokens = Math.max(0, Math.floor(input.outputTokens));
    const costMicros = Math.max(0, Math.round(input.costUsd * 1_000_000));

    const projectId = input.projectId ?? '';
    const agentId = input.agentId ?? '';

    this.db.run(
      `INSERT INTO usage (day, route_kind, provider, model, purpose, tokens_in, tokens_out, requests, cost_usd_micros, project_id, agent_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(day, route_kind, provider, model, purpose, project_id, agent_id) DO UPDATE SET
         tokens_in = tokens_in + excluded.tokens_in,
         tokens_out = tokens_out + excluded.tokens_out,
         requests = requests + excluded.requests,
         cost_usd_micros = cost_usd_micros + excluded.cost_usd_micros`,
      day,
      input.routeKind === 'cli_agent' ? 'cli_agent' : 'api_provider',
      input.provider,
      input.model,
      purpose,
      inputTokens,
      outputTokens,
      1,
      costMicros,
      projectId,
      agentId,
    );
  }

  recordEvent(input: UsageEvent): void {
    const day = dayFromTs(input.ts);
    const purpose = toPurpose(input.purpose);
    const inputTokens = Math.max(0, Math.floor(input.tokensIn));
    const outputTokens = Math.max(0, Math.floor(input.tokensOut));
    const tokensCached = Math.max(0, Math.floor(input.tokensCached));
    const tokensReasoning = Math.max(0, Math.floor(input.tokensReasoning));
    const costMicros = Math.max(0, Math.floor(input.costUsdMicros));
    const latencyMs = Math.max(0, Math.floor(input.latencyMs));

    const projectId = input.projectId ?? '';
    const agentId = input.agentId ?? '';
    const sessionId = input.sessionId ?? '';
    const turnId = input.turnId ?? '';

    this.db.transaction(() => {
      this.db.run(
        `INSERT INTO usage_events (ts, project_id, agent_id, session_id, turn_id, round, route_kind, provider, model, purpose,
                                    tokens_in, tokens_out, tokens_cached, tokens_reasoning, estimated, cost_usd_micros, free, latency_ms, ok, error_code, stop_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        input.ts,
        projectId,
        agentId,
        sessionId,
        turnId,
        input.round,
        input.routeKind,
        input.provider,
        input.model,
        purpose,
        inputTokens,
        outputTokens,
        tokensCached,
        tokensReasoning,
        input.estimated,
        costMicros,
        input.free,
        latencyMs,
        input.ok,
        input.errorCode ?? null,
        input.stopReason ?? null,
      );

      const rollupPurpose = toRollupPurpose(purpose);
      this.db.run(
        `INSERT INTO usage (day, route_kind, provider, model, purpose, tokens_in, tokens_out, requests, cost_usd_micros, project_id, agent_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(day, route_kind, provider, model, purpose, project_id, agent_id) DO UPDATE SET
           tokens_in = tokens_in + excluded.tokens_in,
           tokens_out = tokens_out + excluded.tokens_out,
           requests = requests + excluded.requests,
           cost_usd_micros = cost_usd_micros + excluded.cost_usd_micros`,
        day,
        input.routeKind === 'cli_agent' ? 'cli_agent' : 'api_provider',
        input.provider,
        input.model,
        rollupPurpose,
        inputTokens,
        outputTokens,
        1,
        costMicros,
        projectId,
        agentId,
      );
    });
  }

  getSummary(opts: { days?: number } = {}): UsageSummary {
    const days = opts.days ?? 30;
    const now = new Date();
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (days - 1)));
    const startIso = start.toISOString().slice(0, 10);

    const rows = this.db.query<UsageRow>(
      `SELECT purpose,
              SUM(tokens_in) AS tokens_in,
              SUM(tokens_out) AS tokens_out,
              SUM(requests) AS requests,
              SUM(cost_usd_micros) AS cost_usd_micros
       FROM usage
       WHERE day >= ?
       GROUP BY purpose`,
      startIso,
    );

    const byPurpose: PurposeBreakdown[] = [];
    let totalCalls = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCostUsd = 0;

    for (const row of rows) {
      const calls = row.requests ?? 0;
      const inputTokens = row.tokens_in ?? 0;
      const outputTokens = row.tokens_out ?? 0;
      const costUsd = (row.cost_usd_micros ?? 0) / 1_000_000;
      byPurpose.push({
        purpose: row.purpose,
        calls,
        inputTokens,
        outputTokens,
        costUsd,
      });
      totalCalls += calls;
      totalInputTokens += inputTokens;
      totalOutputTokens += outputTokens;
      totalCostUsd += costUsd;
    }

    const providerRows = this.db.query<UsageRow>(
      `SELECT provider,
              SUM(tokens_in) AS tokens_in,
              SUM(tokens_out) AS tokens_out,
              SUM(requests) AS requests,
              SUM(cost_usd_micros) AS cost_usd_micros
       FROM usage
       WHERE day >= ?
       GROUP BY provider
       ORDER BY provider ASC`,
      startIso,
    );

    const byProvider: ProviderBreakdown[] = providerRows.map((row) => ({
      provider: row.provider,
      calls: row.requests ?? 0,
      inputTokens: row.tokens_in ?? 0,
      outputTokens: row.tokens_out ?? 0,
      costUsd: (row.cost_usd_micros ?? 0) / 1_000_000,
    }));

    return {
      periodDays: days,
      totalCalls,
      totalInputTokens,
      totalOutputTokens,
      totalCostUsd,
      byPurpose,
      byProvider,
    };
  }

  getSummaryV2(opts: {
    range?: 'today' | '7d' | '30d' | '90d' | { from: number; to: number };
    groupBy?: 'day' | 'hour' | 'model' | 'provider' | 'agent' | 'purpose';
    filter?: { agentId?: string; provider?: string; model?: string; projectId?: string; purpose?: string };
  } = {}): UsageSummaryV2 {
    const { range = '7d', groupBy = 'day', filter = {} } = opts;
    const now = Date.now();
    let fromTs: number;
    let toTs = now;

    if (typeof range === 'object') {
      fromTs = range.from;
      toTs = range.to;
    } else {
      const days = range === 'today' ? 1 : range === '7d' ? 7 : range === '30d' ? 30 : 90;
      const midnight = new Date(now);
      midnight.setHours(0, 0, 0, 0);
      fromTs = range === 'today' ? midnight.getTime() : now - days * 86_400_000;
    }

    const prevFromTs = fromTs - (toTs - fromTs);
    const prevToTs = fromTs;

    const whereClauses: string[] = ['ts >= ? AND ts <= ?'];
    const params: unknown[] = [fromTs, toTs];

    if (filter.agentId) {
      whereClauses.push('agent_id = ?');
      params.push(filter.agentId);
    }
    if (filter.provider) {
      whereClauses.push('provider = ?');
      params.push(filter.provider);
    }
    if (filter.model) {
      whereClauses.push('model = ?');
      params.push(filter.model);
    }
    if (filter.projectId) {
      whereClauses.push('project_id = ?');
      params.push(filter.projectId);
    }
    if (filter.purpose) {
      whereClauses.push('purpose = ?');
      params.push(filter.purpose);
    }

    const whereSql = whereClauses.join(' AND ');

    const currentEvents = this.db.query<UsageEventRow>(
      `SELECT * FROM usage_events WHERE ${whereSql}`,
      ...params,
    );

    const filterParams = params.slice(2);
    const prevParams: unknown[] = [prevFromTs, prevToTs, ...filterParams];
    const prevWhereSql = whereClauses.slice(1).join(' AND ');
    const prevEvents = this.db.query<UsageEventRow>(
      `SELECT * FROM usage_events WHERE ts >= ? AND ts < ? ${prevWhereSql ? 'AND ' + prevWhereSql : ''}`,
      ...prevParams,
    );

    const computeTotals = (events: UsageEventRow[]) => {
      let calls = 0;
      let inputTokens = 0;
      let outputTokens = 0;
      let costUsdMicros = 0;
      let freeCount = 0;
      let estimatedCount = 0;
      for (const e of events) {
        calls++;
        inputTokens += e.tokens_in;
        outputTokens += e.tokens_out;
        costUsdMicros += e.cost_usd_micros;
        if (e.free) freeCount++;
        if (e.estimated) estimatedCount++;
      }
      return {
        turns: new Set(events.map(e => e.turn_id)).size,
        latencyMs: calls ? events.reduce((sum, e) => sum + e.latency_ms, 0) / calls : 0,
        calls,
        inputTokens,
        outputTokens,
        costUsd: costUsdMicros / 1_000_000,
        freeShare: calls > 0 ? freeCount / calls : 0,
        estimatedShare: calls > 0 ? estimatedCount / calls : 0,
      };
    };

    const currentTotals = computeTotals(currentEvents);
    const previousTotals = computeTotals(prevEvents);

    let bucketKey: string;
    if (groupBy === 'hour') {
      bucketKey = 'hourBucketFromTs(ts)';
    } else if (groupBy === 'model') {
      bucketKey = 'model';
    } else if (groupBy === 'provider') {
      bucketKey = 'provider';
    } else if (groupBy === 'agent') {
      bucketKey = 'agent_id';
    } else if (groupBy === 'purpose') {
      bucketKey = 'purpose';
    } else {
      bucketKey = 'dayFromTs(ts)';
    }

    const seriesGroupBy = groupBy === 'hour' ? "strftime('%Y-%m-%dT%H', ts/1000, 'unixepoch', 'localtime')" : groupBy === 'day' ? "date(ts/1000, 'unixepoch', 'localtime')" : groupBy === 'agent' ? 'agent_id' : groupBy;
    const seriesRows = this.db.query<{ bucket: string; turns: number; latencyMs: number; calls: number; inputTokens: number; outputTokens: number; costUsdMicros: number }>(
      `SELECT ${seriesGroupBy} AS bucket,
              COUNT(*) AS calls,
              SUM(tokens_in) AS inputTokens,
              SUM(tokens_out) AS outputTokens,
              SUM(cost_usd_micros) AS costUsdMicros,
              COUNT(DISTINCT turn_id) AS turns, AVG(latency_ms) AS latencyMs
       FROM usage_events WHERE ${whereSql}
       GROUP BY bucket
       ORDER BY bucket ASC`,
      ...params,
    );

    const series = seriesRows.map((row) => ({
      bucket: row.bucket,
      turns: row.turns,
      latencyMs: row.latencyMs,
      calls: row.calls,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      costUsd: row.costUsdMicros / 1_000_000,
    }));

    const breakdownGroupBy = groupBy === 'day' ? "date(ts/1000, 'unixepoch', 'localtime')" : groupBy === 'hour' ? "strftime('%Y-%m-%dT%H', ts/1000, 'unixepoch', 'localtime')" : groupBy === 'agent' ? 'agent_id' : groupBy;
    const breakdownRows = this.db.query<{ key: string; turns: number; latencyMs: number; calls: number; inputTokens: number; outputTokens: number; costUsdMicros: number }>(
      `SELECT ${breakdownGroupBy} AS key,
              COUNT(*) AS calls,
              SUM(tokens_in) AS inputTokens,
              SUM(tokens_out) AS outputTokens,
              SUM(cost_usd_micros) AS costUsdMicros,
              COUNT(DISTINCT turn_id) AS turns, AVG(latency_ms) AS latencyMs
       FROM usage_events WHERE ${whereSql}
       GROUP BY key
       ORDER BY calls DESC`,
      ...params,
    );

    const totalTokens = currentTotals.inputTokens + currentTotals.outputTokens;
    const breakdown = breakdownRows.map((row) => ({
      key: row.key,
      turns: row.turns,
      latencyMs: row.latencyMs,
      label: row.key,
      calls: row.calls,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      costUsd: row.costUsdMicros / 1_000_000,
      share: totalTokens > 0 ? (row.inputTokens + row.outputTokens) / totalTokens : 0,
    }));

    const budgetStatus = this.getBudgetStatus({
      strictScope: true,
      projectId: filter.projectId,
      agentId: filter.agentId,
    });

    return {
      groupBy,
      totals: {
        turns: currentTotals.turns,
        latencyMs: currentTotals.latencyMs,
        calls: currentTotals.calls,
        inputTokens: currentTotals.inputTokens,
        outputTokens: currentTotals.outputTokens,
        costUsd: currentTotals.costUsd,
        freeShare: currentTotals.freeShare,
        estimatedShare: currentTotals.estimatedShare,
      },
      previousTotals: {
        turns: previousTotals.turns,
        latencyMs: previousTotals.latencyMs,
        calls: previousTotals.calls,
        inputTokens: previousTotals.inputTokens,
        outputTokens: previousTotals.outputTokens,
        costUsd: previousTotals.costUsd,
      },
      series,
      breakdown,
      budgetStatus,
      freeShare: currentTotals.freeShare,
      estimatedShare: currentTotals.estimatedShare,
    };
  }

  finishTurn(turnId: string, stopReason: string, ok: boolean): void {
    this.db.run('UPDATE usage_events SET stop_reason = ?, ok = ? WHERE id = (SELECT MAX(id) FROM usage_events WHERE turn_id = ?)', stopReason, ok ? 1 : 0, turnId);
  }

  filterOptions(): { agents: Array<{id: string; name: string}>; models: string[]; providers: string[] } {
    return {
      agents: this.db.query<{id: string; name: string}>('SELECT id, name FROM agents ORDER BY name'),
      models: this.db.query<{model: string}>('SELECT DISTINCT model FROM usage_events ORDER BY model').map(r => r.model),
      providers: this.db.query<{provider: string}>('SELECT DISTINCT provider FROM usage_events ORDER BY provider').map(r => r.provider),
    };
  }

  queryEvents(opts: {
    filter?: { agentId?: string; provider?: string; model?: string; projectId?: string; purpose?: string };
    range?: { from: number; to: number };
    cursor?: number;
    limit?: number;
  } = {}): UsageEventsResult {
    const { filter = {}, range, cursor, limit = 50 } = opts;
const whereClauses: string[] = [];
    const params: unknown[] = [];

    if (range) {
      whereClauses.push('ts >= ?');
      whereClauses.push('ts <= ?');
      params.push(range.from, range.to);
    }

    if (filter.agentId) {
      whereClauses.push('agent_id = ?');
      params.push(filter.agentId);
    }
    if (filter.provider) {
      whereClauses.push('provider = ?');
      params.push(filter.provider);
    }
    if (filter.model) {
      whereClauses.push('model = ?');
      params.push(filter.model);
    }
    if (filter.projectId) {
      whereClauses.push('project_id = ?');
      params.push(filter.projectId);
    }
    if (filter.purpose) {
      whereClauses.push('purpose = ?');
      params.push(filter.purpose);
    }
    if (cursor) {
      whereClauses.push('id < ?');
      params.push(cursor);
    }

    const whereSql = whereClauses.length > 0 ? 'WHERE ' + whereClauses.join(' AND ') : '';

    const rows = this.db.query<UsageEventRow>(
      `SELECT * FROM usage_events ${whereSql} ORDER BY id DESC LIMIT ?`,
      ...params,
      limit + 1,
    );

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor = hasMore ? page[page.length - 1].id : null;

    const agentNames = new Map<string, string>();
    for (const row of page) {
      if (row.agent_id && !agentNames.has(row.agent_id)) {
        const agent = this.db.query<{ name: string }>(
          'SELECT name FROM agents WHERE id = ?',
          row.agent_id,
        );
        agentNames.set(row.agent_id, agent[0]?.name ?? row.agent_id);
      }
    }

    return {
      rows: page.map((row) => ({ ...row, agentName: agentNames.get(row.agent_id) })),
      nextCursor,
    };
  }

  queryTurn(turnId: string): UsageTurnResult {
    const rows = this.db.query<UsageEventRow>(
      `SELECT * FROM usage_events WHERE turn_id = ? ORDER BY round ASC`,
      turnId,
    );

    const agentNames = new Map<string, string>();
    for (const row of rows) {
      if (row.agent_id && !agentNames.has(row.agent_id)) {
        const agent = this.db.query<{ name: string }>(
          'SELECT name FROM agents WHERE id = ?',
          row.agent_id,
        );
        agentNames.set(row.agent_id, agent[0]?.name ?? row.agent_id);
      }
    }

    return {
      rows: rows.map((row) => ({ ...row, agentName: agentNames.get(row.agent_id) })),
    };
  }

  /**
   * Activity-table source: one row per turn (all rounds grouped), newest
   * first, cursor-paged. `ok = MIN(ok)` keeps a turn visibly failed when any
   * round errored; `stopReason`/`errorCode` come from the turn's round 0.
   */
  queryTurns(opts: {
    filter?: { agentId?: string; provider?: string; model?: string; projectId?: string; purpose?: string };
    range?: { from: number; to: number };
    cursor?: string;
    limit?: number;
  } = {}): UsageTurnsResult {
    const { filter = {}, range, cursor, limit = 50 } = opts;
    if (limit > 100) throw new Error('USAGE_LIMIT_EXCEEDED');
    const whereClauses: string[] = [];
    const whereParams: unknown[] = [];
    if (range) {
      whereClauses.push('ts >= ?');
      whereClauses.push('ts <= ?');
      whereParams.push(range.from, range.to);
    }
    if (filter.agentId) {
      whereClauses.push('agent_id = ?');
      whereParams.push(filter.agentId);
    }
    if (filter.provider) {
      whereClauses.push('provider = ?');
      whereParams.push(filter.provider);
    }
    if (filter.model) {
      whereClauses.push('model = ?');
      whereParams.push(filter.model);
    }
    if (filter.projectId) {
      whereClauses.push('project_id = ?');
      whereParams.push(filter.projectId);
    }
    if (filter.purpose) {
      whereClauses.push('purpose = ?');
      whereParams.push(filter.purpose);
    }

    const havingClauses: string[] = [];
    const havingParams: unknown[] = [];
    if (cursor !== undefined && cursor !== null) {
      if (typeof cursor !== 'string') throw new Error('USAGE_CURSOR_INVALID');
      // Cursor = `lastTs|turnId` of the previous page's last row.
      const sep = cursor.indexOf('|');
      const cursorTs = Number(cursor.slice(0, sep));
      const cursorTurn = cursor.slice(sep + 1);
      if (sep < 1 || !/^\d+$/.test(cursor.slice(0, sep)) || !Number.isSafeInteger(cursorTs) || !cursorTurn.trim()) {
        throw new Error('USAGE_CURSOR_INVALID');
      }
      havingClauses.push('(MAX(ts) < ? OR (MAX(ts) = ? AND turn_id < ?))');
      havingParams.push(cursorTs, cursorTs, cursorTurn);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
    const havingSql = havingClauses.length > 0 ? `HAVING ${havingClauses.join(' AND ')}` : '';

    const rows = this.db.query<Record<string, unknown>>(
      `SELECT turn_id AS turnId,
              agent_id AS agentId,
              session_id AS sessionId,
              MAX(provider) AS provider,
              MAX(model) AS model,
              COUNT(*) AS requestCount,
              SUM(tokens_in) AS tokensIn,
              SUM(tokens_out) AS tokensOut,
              SUM(tokens_cached) AS tokensCached,
              SUM(cost_usd_micros) AS costUsd,
              SUM(estimated) AS estimatedCount,
              SUM(free) AS freeCount,
              MIN(ok) AS ok,
              (SELECT stop_reason FROM usage_events latest WHERE latest.turn_id = usage_events.turn_id ORDER BY id DESC LIMIT 1) AS stopReason,
              MAX(CASE WHEN round = 0 THEN error_code ELSE NULL END) AS errorCode,
              AVG(latency_ms) AS latencyMs,
              MAX(ts) AS lastTs
       FROM usage_events ${whereSql}
       GROUP BY turn_id, agent_id, session_id ${havingSql}
       ORDER BY lastTs DESC, turn_id DESC
       LIMIT ?`,
      ...whereParams,
      ...havingParams,
      limit + 1,
    );
    if (rows.length === 0) return { rows: [], nextCursor: null };
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor: string | null =
      hasMore && page.length > 0
        ? `${page[page.length - 1].lastTs}|${page[page.length - 1].turnId}`
        : null;

    const agentNames = new Map<string, string>();
    for (const row of page) {
      const agentId = String(row.agentId ?? '');
      if (agentId && !agentNames.has(agentId)) {
        const agent = this.db.query<{ name: string }>('SELECT name FROM agents WHERE id = ?', agentId);
        agentNames.set(agentId, agent[0]?.name ?? agentId);
      }
    }

    return {
      rows: page.map((row) => ({
        turnId: String(row.turnId ?? ''),
        agentId: String(row.agentId ?? ''),
        agentName: agentNames.get(String(row.agentId ?? '')) ?? String(row.agentId ?? ''),
        sessionId: String(row.sessionId ?? ''),
        provider: String(row.provider ?? ''),
        model: String(row.model ?? ''),
        requestCount: Number(row.requestCount ?? 0),
        tokensIn: Number(row.tokensIn ?? 0),
        tokensOut: Number(row.tokensOut ?? 0),
        tokensCached: Number(row.tokensCached ?? 0),
        costUsd: Number(row.costUsd ?? 0) / 1_000_000,
        freeCount: Number(row.freeCount ?? 0),
        estimatedCount: Number(row.estimatedCount ?? 0),
        ok: Number(row.ok ?? 1),
        stopReason: (row.stopReason as string | null) ?? null,
        errorCode: (row.errorCode as string | null) ?? null,
        latencyMs: Math.round(Number(row.latencyMs ?? 0)),
        lastTs: Number(row.lastTs ?? 0),
      })),
      nextCursor,
    };
  }

  /** Every stored budget row (U2 limits sheet). Rows are not merged with defaults. */
  listBudgets(scope?: 'project' | 'agent', scopeId?: string): BudgetRow[] {
    if (scopeId !== undefined && scope === undefined) throw new Error('BUDGET_SCOPE_REQUIRED');
    const whereClauses: string[] = [];
    const params: unknown[] = [];
    if (scope) {
      whereClauses.push('scope = ?');
      params.push(scope);
    }
    if (scopeId !== undefined) {
      whereClauses.push('scope_id = ?');
      params.push(scopeId);
    }
    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
    const rows = this.db.query<{ scope: string; scope_id: string; kind: string; limit_value: number; updated_at: number }>(
      `SELECT scope, scope_id, kind, limit_value, updated_at FROM budgets ${whereSql} ORDER BY updated_at DESC`,
      ...params,
    );
    return rows.map((row) => ({
      scope: row.scope as BudgetRow['scope'],
      scopeId: row.scope_id,
      kind: row.kind as BudgetRow['kind'],
      limitValue: row.limit_value,
      updatedAt: row.updated_at,
    }));
  }

  /**
   * Upsert or delete one budget row. `limit <= 0` (or null/undefined limit)
   * deletes the row; setting an identical value is a no-op. The scope/kind
   * pair is validated against the table's own CHECK constraints.
   */
  setBudget(p: {
    scope: 'project' | 'agent';
    scopeId: string;
    kind: 'tokens_day' | 'tokens_job' | 'cost_day' | 'wall_clock_ms' | 'tokens_turn';
    limit?: number | null;
  }): { removed: boolean; row: BudgetRow | null } {
    if (!p || !p.scopeId || typeof p.scopeId !== 'string') throw new Error('BUDGET_SCOPE_ID_REQUIRED');
    if (!['project', 'agent'].includes(p.scope)) throw new Error('BUDGET_SCOPE_INVALID');
    if (!['tokens_day', 'tokens_job', 'cost_day', 'wall_clock_ms', 'tokens_turn'].includes(p.kind)) {
      throw new Error('BUDGET_KIND_INVALID');
    }
    const now = Date.now();
    const existing = this.db.query<{ limit_value: number }>(
      'SELECT limit_value FROM budgets WHERE scope = ? AND scope_id = ? AND kind = ?',
      p.scope,
      p.scopeId,
      p.kind,
    );
    const del = () => this.db.run('DELETE FROM budgets WHERE scope = ? AND scope_id = ? AND kind = ?', p.scope, p.scopeId, p.kind);
    if (p.limit === null || p.limit === undefined || p.limit <= 0) {
      if (existing.length === 0) return { removed: true, row: null };
      del();
      return { removed: true, row: null };
    }
    if (typeof p.limit !== 'number' || !Number.isFinite(p.limit)) throw new Error('BUDGET_LIMIT_INVALID');
    const newLimit = Math.floor(p.limit);
    if (existing.length > 0 && existing[0].limit_value === newLimit) {
      return { removed: false, row: this.rowOf(p.scope, p.scopeId, p.kind) };
    }
    const id = `budget:${p.scope}:${p.scopeId}:${p.kind}`;
    del();
    this.db.run(
      'INSERT INTO budgets (id, scope, scope_id, kind, limit_value, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      id,
      p.scope,
      p.scopeId,
      p.kind,
      newLimit,
      now,
    );
    return { removed: false, row: this.rowOf(p.scope, p.scopeId, p.kind) };
  }

  private rowOf(scope: string, scopeId: string, kind: string): BudgetRow {
    const row = this.db.query<{ scope: string; scope_id: string; kind: string; limit_value: number; updated_at: number }>(
      'SELECT scope, scope_id, kind, limit_value, updated_at FROM budgets WHERE scope = ? AND scope_id = ? AND kind = ?',
      scope,
      scopeId,
      kind,
    )[0];
    return {
      scope: row.scope as BudgetRow['scope'],
      scopeId: row.scope_id,
      kind: row.kind as BudgetRow['kind'],
      limitValue: row.limit_value,
      updatedAt: row.updated_at,
    };
  }

  getBudgetStatus(scope?: { projectId?: string; agentId?: string; strictScope?: boolean }): BudgetStatus {
    const today = todayIso();
    const monthStart = monthStartIso();

    const spendTodayUsd = this.sumCost(today, scope) / 1_000_000;
    const spendMonthUsd = this.sumCost(monthStart, scope) / 1_000_000;

    let dailyLimitUsd: number | null = null;
    let budgetRows: { limit_value: number }[] = [];
    if (scope?.agentId) {
      budgetRows = this.db.query<{ limit_value: number }>(
        `SELECT limit_value FROM budgets WHERE kind = 'cost_day' AND scope = 'agent' AND scope_id = ? LIMIT 1`,
        scope.agentId,
      );
    }
    if (budgetRows.length === 0 && scope?.projectId) {
      budgetRows = this.db.query<{ limit_value: number }>(
        `SELECT limit_value FROM budgets WHERE kind = 'cost_day' AND scope = 'project' AND scope_id = ? LIMIT 1`,
        scope.projectId,
      );
    }
    if (budgetRows.length === 0 && !scope?.strictScope) {
      budgetRows = this.db.query<{ limit_value: number }>(
        `SELECT limit_value FROM budgets WHERE kind = 'cost_day' LIMIT 1`,
      );
    }
    if (budgetRows.length > 0) {
      dailyLimitUsd = budgetRows[0].limit_value / 1_000_000;
    }

    const isHardCapExceeded = dailyLimitUsd !== null && spendTodayUsd >= dailyLimitUsd;

    return {
      spendTodayUsd,
      dailyLimitUsd,
      spendMonthUsd,
      isHardCapExceeded,
    };
  }

  private sumCost(dayFrom: string, scope?: { projectId?: string; agentId?: string; strictScope?: boolean }): number {
    if (scope?.strictScope) {
      const clauses = ['day >= ?'];
      const params: string[] = [dayFrom];
      if (scope.projectId) { clauses.push('project_id = ?'); params.push(scope.projectId); }
      if (scope.agentId) { clauses.push('agent_id = ?'); params.push(scope.agentId); }
      return this.db.query<{cost_usd_micros: number}>(
        `SELECT COALESCE(SUM(cost_usd_micros), 0) AS cost_usd_micros FROM usage WHERE ${clauses.join(' AND ')}`, ...params,
      )[0]?.cost_usd_micros ?? 0;
    }
    if (scope?.agentId) {
      const row = this.db.query<{ cost_usd_micros: number }>(
        `SELECT COALESCE(SUM(cost_usd_micros), 0) AS cost_usd_micros FROM usage WHERE day >= ? AND agent_id = ?`,
        dayFrom,
        scope.agentId,
      );
      if (row[0]?.cost_usd_micros > 0) return row[0].cost_usd_micros;
    }
    if (scope?.projectId) {
      const row = this.db.query<{ cost_usd_micros: number }>(
        `SELECT COALESCE(SUM(cost_usd_micros), 0) AS cost_usd_micros FROM usage WHERE day >= ? AND project_id = ?`,
        dayFrom,
        scope.projectId,
      );
      if (row[0]?.cost_usd_micros > 0) return row[0].cost_usd_micros;
    }
    const row = this.db.query<{ cost_usd_micros: number }>(
      `SELECT COALESCE(SUM(cost_usd_micros), 0) AS cost_usd_micros FROM usage WHERE day >= ?`,
      dayFrom,
    );
    return row[0]?.cost_usd_micros ?? 0;
  }
}