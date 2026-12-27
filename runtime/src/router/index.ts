import { streamWithFallback, type ModelGroup, type ModelGroupStreamOptions, type AgentModelConfig } from './model-groups.ts';
import { ProviderError, type ChatMessage, type StreamEvent } from './client.ts';
import { applyModelGroupOrder, validateModelGroupsConfig, MODEL_GROUPS_CONFIG_KEY } from '../config/model-groups.js';
import { resolveModelGroup } from './model-groups.ts';
import { resolveApiKey } from './keys.ts';
export { canonicalModelGroup, streamWithFallback, resolveModelGroup, withModelOverrides, AllCandidatesFailedError, circuitImpact, describeRouteFailure } from './model-groups.ts';
export type { ModelCandidate, ModelGroup, AgentModelConfig, ModelGroupStreamOptions, CandidateFailure } from './model-groups.ts';
export type { StreamEvent, AssistantToolCall } from './client.ts';
import type { Db } from '../db/index.js';

export type RouteTarget =
  | { kind: 'api_provider'; provider: string; model: string }
  | { kind: 'cli_agent'; adapterId: string; version: string; config: Record<string, unknown> }
  | { kind: 'model_group'; group: string };

export const SUPPORTED_API_PROVIDERS = ['gemini', 'anthropic', 'groq', 'openrouter', 'opencode', 'kilo', 'nvidia'] as const;
export type SupportedApiProvider = (typeof SUPPORTED_API_PROVIDERS)[number];

const DEFAULT_COOLDOWN_MS = 60_000;
const DEFAULT_MAX_FAILURES = 3;
const DEFAULT_FLUSH_DEBOUNCE_MS = 25;

type RouteKind = 'api_provider' | 'cli_agent';

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

export interface RouterConfig {
  db?: Db;
  cooldownMs?: number;
  maxFailures?: number;
  /**
   * How long to wait before coalescing dirty route rows into one SQLite
   * transaction. Defaults to 25 ms so a burst of record* calls in one turn
   * collapses into a single commit. Set to 0 to flush on the next macrotask.
   */
  flushDebounceMs?: number;
}

export interface CircuitState {
  failCount: number;
  cooldownUntil: number;
  tokensUsedToday: number;
  day: string;
  isOpen: boolean;
}

export interface RouterCacheStats {
  /** Statements executed against SQLite while loading route state. */
  diskReads: number;
  /** Number of batched transactions committed to SQLite. */
  flushBatches: number;
  /** Route rows currently held in memory. */
  cachedRoutes: number;
  /** Route rows with unflushed changes. */
  dirtyRoutes: number;
}

interface RouterStateRow {
  route_kind: RouteKind;
  provider: string;
  model: string;
  cooldown_until: number;
  fail_count: number;
  tokens_used_today: number;
  day: string;
}

interface CachedRouteState {
  row: RouterStateRow;
  dirty: boolean;
  cachedAt: number;
}

const UPSERT_ROUTE_STATE = `INSERT INTO router_state
  (route_kind, provider, model, cooldown_until, fail_count, tokens_used_today, day)
  VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(route_kind, provider, model) DO UPDATE SET
    cooldown_until = excluded.cooldown_until,
    fail_count = excluded.fail_count,
    tokens_used_today = excluded.tokens_used_today,
    day = excluded.day`;

export class Router {
  private routes: RouteTarget[] = [];
  private db?: Db;
  private cooldownMs: number;
  private maxFailures: number;
  private flushDebounceMs: number;

  private stateCache = new Map<string, CachedRouteState>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private diskReads = 0;
  private flushBatches = 0;

  constructor(config: RouterConfig = {}) {
    this.db = config.db;
    this.cooldownMs = config.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.maxFailures = config.maxFailures ?? DEFAULT_MAX_FAILURES;
    this.flushDebounceMs = config.flushDebounceMs ?? DEFAULT_FLUSH_DEBOUNCE_MS;
  }

  streamWithFallback(group: ModelGroup | string, messages: ChatMessage[], options: ModelGroupStreamOptions = {}): AsyncGenerator<StreamEvent> {
    let resolved = resolveModelGroup(group);
    if (resolved.id === '@fast' || resolved.id === '@reasoning') {
      const saved = this.db?.query<{ value_json: string }>('SELECT value_json FROM app_config WHERE key = ?', MODEL_GROUPS_CONFIG_KEY)[0]?.value_json;
      if (saved) {
        try { resolved = applyModelGroupOrder(resolved, validateModelGroupsConfig(JSON.parse(saved))); }
        catch { throw new ProviderError('router', null, 'Invalid model group order configuration'); }
      }
    }
    return streamWithFallback(resolved, messages, {
      ...options,
      router: this,
      resolveApiKey: options.resolveApiKey ?? (provider => resolveApiKey(provider, this.db)),
    });
  }

  /** Execute the model selection from an agent's configuration. */
  streamForAgent(agent: AgentModelConfig, messages: ChatMessage[], options: ModelGroupStreamOptions = {}): AsyncGenerator<StreamEvent> {
    const selection = agent.model;
    const group = typeof selection === 'string' || 'candidates' in selection
      ? selection
      : { id: `${selection.provider}/${selection.model}`, name: selection.model, candidates: [selection] };
    return this.streamWithFallback(group, messages, options);
  }

  register(r: RouteTarget): void {
    this.routes.push(r);
  }

  list(): RouteTarget[] {
    return this.routes;
  }

  private static cacheKey(routeKind: RouteKind, provider: string, model: string): string {
    return `${routeKind}\u0000${provider}\u0000${model}`;
  }

  /**
   * Read the cached route row, loading it from SQLite at most once per route.
   * A missing row is materialised in memory and marked dirty so the INSERT is
   * folded into the next coalesced flush.
   */
  private loadState(routeKind: RouteKind, provider: string, model: string): CachedRouteState {
    const key = Router.cacheKey(routeKind, provider, model);
    const cached = this.stateCache.get(key);
    if (cached) {
      this.applyRollover(cached);
      return cached;
    }

    const rows = this.db?.query<RouterStateRow>(
      'SELECT route_kind, provider, model, cooldown_until, fail_count, tokens_used_today, day FROM router_state WHERE route_kind = ? AND provider = ? AND model = ?',
      routeKind,
      provider,
      model,
    ) ?? [];
    if (this.db) this.diskReads++;

    const row: RouterStateRow = rows[0]
      ? { ...rows[0] }
      : {
          route_kind: routeKind,
          provider,
          model,
          cooldown_until: 0,
          fail_count: 0,
          tokens_used_today: 0,
          day: todayIso(),
        };
    const entry: CachedRouteState = { row, dirty: rows.length === 0, cachedAt: Date.now() };
    this.stateCache.set(key, entry);
    // A row written on an earlier day rolls over as soon as it is loaded.
    this.applyRollover(entry);
    if (entry.dirty) this.scheduleFlush();
    return entry;
  }

  /** Reset the daily counters in memory when the cached row is from an earlier day. */
  private applyRollover(entry: CachedRouteState): void {
    const today = todayIso();
    if (entry.row.day === today) return;
    entry.row.tokens_used_today = 0;
    entry.row.fail_count = 0;
    entry.row.day = today;
    this.markDirty(entry);
  }

  private markDirty(entry: CachedRouteState): void {
    entry.dirty = true;
    entry.cachedAt = Date.now();
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (!this.db || this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      try {
        this.flushDirty();
      } catch {
        // Flush failures are retried on the next dirty write or explicit flush.
      }
    }, this.flushDebounceMs);
    // Never keep the Node process alive just to write circuit-breaker counters.
    this.flushTimer.unref?.();
  }

  /**
   * Commit every dirty route row in one transaction (one fsync). Safe to call
   * at any time; returns the number of rows written. Pass `force` to flush
   * synchronously (SIGTERM, sleep handoff, tests).
   */
  flushDirty(force = false): number {
    if (this.flushTimer && !force) return 0;
    if (!this.db) return 0;
    const dirty: CachedRouteState[] = [];
    for (const entry of this.stateCache.values()) {
      if (entry.dirty) dirty.push(entry);
    }
    if (dirty.length === 0) return 0;
    this.db.transaction(() => {
      for (const entry of dirty) {
        const r = entry.row;
        this.db!.run(
          UPSERT_ROUTE_STATE,
          r.route_kind,
          r.provider,
          r.model,
          r.cooldown_until,
          r.fail_count,
          r.tokens_used_today,
          r.day,
        );
      }
    });
    for (const entry of dirty) entry.dirty = false;
    this.flushBatches++;
    return dirty.length;
  }

  /**
   * Drop a cached route (or all of them) after an out-of-band SQLite change so
   * the next read reloads from disk. The caller's DB write is treated as the
   * source of truth: pending in-memory counters for the dropped row are
   * discarded. Call `flushDirty(true)` first when they must be persisted.
   */
  invalidate(routeKind?: RouteKind, provider?: string, model?: string): void {
    if (routeKind === undefined) {
      this.stateCache.clear();
      return;
    }
    this.stateCache.delete(Router.cacheKey(routeKind, provider ?? '', model ?? ''));
  }

  cacheStats(): RouterCacheStats {
    let dirtyRoutes = 0;
    for (const entry of this.stateCache.values()) if (entry.dirty) dirtyRoutes++;
    return {
      diskReads: this.diskReads,
      flushBatches: this.flushBatches,
      cachedRoutes: this.stateCache.size,
      dirtyRoutes,
    };
  }

  /** Flush pending writes and release the debounce timer (SIGTERM / sleep handoff). */
  close(): void {
    this.flushDirty(true);
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.stateCache.clear();
  }

  getCircuitState(routeKind: RouteKind, provider: string, model: string): CircuitState {
    const now = Date.now();
    const { row } = this.loadState(routeKind, provider, model);
    return {
      failCount: row.fail_count,
      cooldownUntil: row.cooldown_until,
      tokensUsedToday: row.tokens_used_today,
      day: row.day,
      isOpen: row.fail_count >= this.maxFailures && now < row.cooldown_until,
    };
  }

  isHealthy(routeKind: RouteKind, provider: string, model: string): boolean {
    return !this.getCircuitState(routeKind, provider, model).isOpen;
  }

  recordSuccess(routeKind: RouteKind, provider: string, model: string): void {
    const entry = this.loadState(routeKind, provider, model);
    entry.row.fail_count = 0;
    entry.row.cooldown_until = 0;
    this.markDirty(entry);
  }

  /** A changed credential permits immediate recovery without resetting usage. */
  resetProviderHealth(provider: string): void {
    this.db?.run(
      "UPDATE router_state SET fail_count = 0, cooldown_until = 0 WHERE route_kind = 'api_provider' AND provider = ?",
      provider,
    );
    for (const entry of this.stateCache.values()) {
      if (entry.row.route_kind !== 'api_provider' || entry.row.provider !== provider) continue;
      entry.row.fail_count = 0;
      entry.row.cooldown_until = 0;
      this.markDirty(entry);
    }
  }

  recordFailure(routeKind: RouteKind, provider: string, model: string, trip = false): void {
    const entry = this.loadState(routeKind, provider, model);
    const newFailCount = Math.max(entry.row.fail_count + 1, trip ? this.maxFailures : 0);
    entry.row.fail_count = newFailCount;
    entry.row.cooldown_until = newFailCount >= this.maxFailures ? Date.now() + this.cooldownMs : 0;
    this.markDirty(entry);
  }

  recordTokensUsed(routeKind: RouteKind, provider: string, model: string, tokens: number): void {
    const entry = this.loadState(routeKind, provider, model);
    entry.row.tokens_used_today += Math.max(0, Math.floor(tokens));
    this.markDirty(entry);
  }

  getRemainingTokensToday(provider: string, model: string, dailyQuota: number): number {
    if (!this.db) return Math.max(0, dailyQuota);
    const entry = this.loadState('api_provider', provider, model);
    return Math.max(0, dailyQuota - entry.row.tokens_used_today);
  }

  dispatch(target: RouteTarget, hostCapabilities: string[]): RouteTarget {
    const registered = this.routes.find((r) => {
      if (r.kind !== target.kind) return false;
      if (r.kind === 'api_provider' && target.kind === 'api_provider') {
        return r.provider === target.provider && r.model === target.model;
      }
      if (r.kind === 'cli_agent' && target.kind === 'cli_agent') {
        return r.adapterId === target.adapterId && r.version === target.version;
      }
      return false;
    });

    if (target.kind === 'cli_agent') {
      if (!registered) {
        const err = new Error('CLI_ROUTE_UNSUPPORTED: adapter not registered') as Error & { code: string };
        err.code = 'CLI_ROUTE_UNSUPPORTED';
        throw err;
      }
      const required = (registered.config?.requiredCapabilities as string[] ?? [registered.adapterId]);
      for (const cap of required) {
        if (!hostCapabilities.includes(cap)) {
          const err = new Error('CLI_ROUTE_UNSUPPORTED: missing host capability ' + cap) as Error & { code: string };
          err.code = 'CLI_ROUTE_UNSUPPORTED';
          throw err;
        }
      }
      return registered;
    }

    return registered ?? target;
  }

  dispatchWithFallback(
    primary: RouteTarget,
    fallbacks: RouteTarget[],
    hostCapabilities: string[] = [],
  ): RouteTarget | { status: 'all_circuits_open' } {
    const candidates: RouteTarget[] = [primary, ...fallbacks];
    for (const candidate of candidates) {
      if (candidate.kind === 'cli_agent') {
        try {
          return this.dispatch(candidate, hostCapabilities);
        } catch {
          continue;
        }
      }
      if (
        candidate.kind === 'api_provider' &&
        this.isHealthy('api_provider', candidate.provider, candidate.model)
      ) {
        return candidate;
      }
      // model_group targets are consumed by streamForAgent, not dispatched here.
    }
    return { status: 'all_circuits_open' };
  }
}
