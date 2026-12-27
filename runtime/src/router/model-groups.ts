import { logEvent } from '../logger.ts';
import { Router } from './index.ts';
import { ProviderError, streamChatCompletions, type ChatMessage, type StreamClientOptions, type StreamEvent } from './client.ts';
import { ProviderKeyMissingError, resolveApiKey } from './keys.ts';

export interface ModelCandidate {
  provider: string;
  model: string;
  tier?: 'fast' | 'reasoning';
  isFree?: boolean;
  baseUrl?: string;
}

export interface ModelGroup {
  id: string;
  name: string;
  candidates: ModelCandidate[];
}

/** Agent configuration may select one provider/model, a preset ID, or a custom group. */
export interface AgentModelConfig {
  model: ModelCandidate | ModelGroup | string;
}

/** Accept UI labels while keeping persisted/internal group IDs stable. */
export function canonicalModelGroup(value: unknown): '@fast' | '@reasoning' | undefined {
  if (typeof value !== 'string') return undefined;
  const name = value.trim().toLowerCase().replace(/^@/, '');
  return name === 'fast' ? '@fast' : name === 'pro' || name === 'reasoning' ? '@reasoning' : undefined;
}

// Return fresh objects so changing one agent's group never changes another's presets.
export function resolveModelGroup(group: ModelGroup | string): ModelGroup {
  if (typeof group !== 'string') {
    return { ...group, candidates: group.candidates.map(candidate => ({ ...candidate })) };
  }
  const canonical = canonicalModelGroup(group);
  const tier = canonical === '@fast' ? 'fast' : canonical === '@reasoning' ? 'reasoning' : undefined;
  if (!tier) throw new Error(`Unknown model group: ${group}`);
  return {
    id: canonical!,
    name: tier === 'fast' ? 'Fast' : 'Pro',
    // OmniRoute-style explicit tier fallback (PRD §20.1): free daily-allowance
    // gateways first (opencode zen / kilo auto-free), then the user's own
    // cheap API keys (gemini / nvidia NIM), then OpenRouter's free pool.
    // Models verified live 2026-11-04; retired IDs (gemini-2.0-flash,
    // meta/llama-3.1-70b-instruct) must never be restored.
    candidates: [
      {
        provider: 'opencode',
        model: tier === 'fast' ? 'nemotron-3.5-lightning-free' : 'deepseek-v4.1-flash-free',
        tier, isFree: true,
      },
      {
        provider: 'kilo',
        model: tier === 'fast' ? 'kilo-auto/free' : 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
        tier, isFree: true,
      },
      // Rolling aliases track the currently stable flash/pro model so a model
      // retirement (gemini-2.0-flash 404s) cannot silently break the tier.
      { provider: 'gemini', model: tier === 'fast' ? 'gemini-flash-latest' : 'gemini-pro-latest', tier },
      {
        provider: 'nvidia',
        model: tier === 'fast'
          ? 'nvidia/nemotron-3.5-lightning-30b-a3b'
          : 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
        tier,
      },
      { provider: 'groq', model: 'llama-3.3-70b-versatile', tier },
      { provider: 'openrouter', model: 'openrouter/free', tier, isFree: true },
    ],
  };
}

export interface CandidateFailure {
  candidate: ModelCandidate;
  error: Error;
}

export class AllCandidatesFailedError extends AggregateError {
  readonly failures: CandidateFailure[];
  readonly groupId: string;

  constructor(group: ModelGroup, failures: CandidateFailure[]) {
    super(failures.map(failure => failure.error), `All candidates failed for model group ${group.id}`);
    this.name = 'AllCandidatesFailedError';
    this.groupId = group.id;
    this.failures = failures;
  }
}

export interface ModelGroupStreamOptions extends StreamClientOptions {
  router?: Router;
  /**
   * Safety bound across all candidates, stream included. Default 15 minutes: slow providers are
   * caught by the per-request connect and idle timeouts, so this only stops a runaway stream.
   */
  totalTimeoutMs?: number;
  /** Resolve keys in memory; defaults to the provider environment key. */
  resolveApiKey?: (provider: string) => string;
  /**
   * Called exactly once per turn with the candidate that produced the streamed
   * answer (first emitted chunk, or successful completion with zero chunks).
   * The caller records usage / used-provider from this, not from an index.
   */
  onCandidateUsed?: (candidate: ModelCandidate) => void;
  /**
   * DR5 continuation pinning: for a follow-up model request in the same turn
   * (e.g. after a tool result), the candidate that produced the tool call is
   * tried first so fresh `streamWithFallback` selection does not restart from
   * the group head. Other candidates remain as failover before any content.
   */
  pinCandidate?: { provider: string; model: string };
  /** Wait used for retry delays; tests replace it. Rejects when `signal` aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** Longest `retry-after` the same candidate is waited for; a longer one fails over at once. */
export const RETRY_AFTER_MAX_WAIT_MS = 15_000;
/** Delay before the one extra pass over rate-limited or failing candidates that sent no `retry-after`. */
export const RETRY_PASS_DELAY_MS = 2_000;

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const onAbort = () => { clearTimeout(timer); reject(signal!.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** A failure worth asking the same provider again after a wait: rate limit or server trouble. */
function isTransient(error: Error): boolean {
  return error instanceof ProviderError && (error.status === 429 || (error.status !== null && error.status >= 500));
}

/**
 * Apply per-provider model overrides (from app_config rows like
 * `provider.nvidia.model`) on top of a resolved group's preset models.
 * Unknown providers in the override map are ignored.
 */
export function withModelOverrides(group: ModelGroup, overrides?: Record<string, string>): ModelGroup {
  if (!overrides || Object.keys(overrides).length === 0) return group;
  return {
    ...group,
    candidates: group.candidates.map((candidate) => {
      const override = overrides[candidate.provider];
      return override ? { ...candidate, model: override } : candidate;
    }),
  };
}

/**
 * What one failed request says about the route:
 * - `trip`: it will keep failing until something changes (rejected key, no credit, unknown model),
 *   so later turns skip it for the cooldown. Saving a key resets the provider's circuit.
 * - `count`: possibly transient (rate limit, server error, timeout, dropped stream). The circuit
 *   opens only after repeated failures; a success in between clears the count.
 * - `none`: the provider is fine and refused this particular request (too long, bad parameter).
 */
export function circuitImpact(error: Error): 'trip' | 'count' | 'none' {
  if (error instanceof ProviderKeyMissingError) return 'none';
  const status = error instanceof ProviderError ? error.status : null;
  if (status === null || status === 408 || status === 429 || status >= 500) return 'count';
  if (status === 401 || status === 402 || status === 403 || status === 404) return 'trip';
  return 'none';
}

/**
 * One owner-readable line saying why no candidate answered, e.g.
 * "groq: HTTP 429: rate_limit_exceeded: Rate limit reached; gemini: no API key saved".
 * Built from messages that are already scrubbed (ProviderError) or fixed text.
 */
export function describeRouteFailure(error: unknown, maxChars = 320): string {
  const failures: Array<{ provider: string; error: Error }> = error instanceof AllCandidatesFailedError
    ? error.failures.map((f) => ({ provider: f.candidate.provider, error: f.error }))
    : error instanceof ProviderError || error instanceof ProviderKeyMissingError
    ? [{ provider: error.provider, error }]
    : [];
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const { provider, error: cause } of failures) {
    const reason = cause instanceof ProviderKeyMissingError ? 'no API key saved'
      : cause.message === 'Route circuit is open' ? 'paused after repeated failures'
      : cause.message;
    const line = `${provider}: ${reason}`;
    if (!seen.has(line)) { seen.add(line); parts.push(line); }
  }
  const text = parts.join('; ');
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

let defaultRouter: Router | undefined;

/**
 * Fail over before the first content chunk. Once output is visible, propagate
 * failures instead of appending an unrelated second completion to that output.
 * Caller cancellation never penalizes a provider or starts another request.
 */
export async function* streamWithFallback(
  group: ModelGroup | string,
  messages: ChatMessage[],
  options: ModelGroupStreamOptions = {},
): AsyncGenerator<StreamEvent> {
  const groupArg = group;
  const deadline = AbortSignal.timeout(options.totalTimeoutMs ?? 15 * 60_000);
  options = { ...options, signal: options.signal ? AbortSignal.any([options.signal, deadline]) : deadline };
  const resolved = (() => {
    const group = resolveModelGroup(groupArg);
    if (!options.pinCandidate) return group;
    const { provider, model } = options.pinCandidate;
    const pinned = group.candidates.find((c) => c.provider === provider && c.model === model);
    if (!pinned) return group;
    return { ...group, candidates: [pinned, ...group.candidates.filter((c) => c !== pinned)] };
  })();
  const router = options.router ?? (defaultRouter ??= new Router());
  const failures: CandidateFailure[] = [];
  const sleep = options.sleep ?? abortableSleep;
  /**
   * Candidates are tried in order. Before any content is emitted a candidate is asked again
   * once when it returned an empty response, or when it named a short `retry-after`. When every
   * candidate failed and some failures were transient, those candidates get one more pass after
   * a delay (their `retry-after` when sent).
   */
  let pass = resolved.candidates;
  for (let round = 0; round < 2 && pass.length > 0; round++) {
    const again: ModelCandidate[] = [];
    let passDelay: number | undefined;
    for (const candidate of pass) {
      options.signal?.throwIfAborted();
      const { provider, model } = candidate;
      if (!router.isHealthy('api_provider', provider, model)) {
        failures.push({ candidate, error: new ProviderError(provider, null, 'Route circuit is open') });
        continue;
      }
      let key = '';
      try {
        key = (options.resolveApiKey ?? resolveApiKey)(provider);
      } catch (keyErr) {
        if (candidate.isFree || provider === 'opencode' || provider === 'kilo') {
          key = '';
        } else {
          const failure = keyErr instanceof ProviderKeyMissingError ? keyErr : new ProviderKeyMissingError(provider);
          // No request was made: a newly saved key should work immediately.
          failures.push({ candidate, error: failure });
          continue;
        }
      }
      for (let attempt = 0; ; attempt++) {
        let emitted = false;
        let notifiedUsed = false;
        try {
          for await (const event of streamChatCompletions(provider, model, messages, key, {
            ...options,
            baseUrl: candidate.baseUrl ?? options.baseUrl,
            includeUsage: true,
          })) {
            options.signal?.throwIfAborted();
            if (event.type === 'text') {
              emitted = true;
              if (!notifiedUsed) {
                notifiedUsed = true;
                options.onCandidateUsed?.(candidate);
              }
              yield event;
            } else if (event.type === 'complete') {
              // A response with tool_calls (even with zero text) is a valid completion.
              // If the provider returned neither text nor tool calls, the candidate was empty;
              // fail closed before yielding complete so fallback can try the next candidate
              // without emitting multiple terminal completions.
              if (!emitted && event.toolCalls.length === 0) {
                throw new ProviderError(provider, null, 'Provider returned no content', { empty: true });
              }
              emitted = true;
              if (!notifiedUsed) {
                notifiedUsed = true;
                options.onCandidateUsed?.(candidate);
              }
              yield event;
            } else {
              yield event;
            }
          }
          options.signal?.throwIfAborted();
          if (!emitted) throw new ProviderError(provider, null, 'Provider returned no content', { empty: true });
          router.recordSuccess('api_provider', provider, model);
          if (!notifiedUsed) {
            notifiedUsed = true;
            options.onCandidateUsed?.(candidate);
          }
          return;
        } catch (error: unknown) {
          options.signal?.throwIfAborted();
          // Raw fetch/reader errors may contain request details; do not retain them.
          const failure = error instanceof ProviderError || error instanceof ProviderKeyMissingError
            ? error : new ProviderError(provider, null, 'Provider network failure');
          const retryAfterMs = failure instanceof ProviderError ? failure.retryAfterMs : undefined;
          const empty = failure instanceof ProviderError && failure.empty;
          const shortWait = isTransient(failure) && retryAfterMs !== undefined && retryAfterMs <= RETRY_AFTER_MAX_WAIT_MS;
          if (!emitted && attempt === 0 && round === 0 && (empty || shortWait)) {
            logEvent({
              level: 'info', ts: Date.now(), pid: process.pid,
              msg: 'route.candidate.retry', provider, model,
              reason: empty ? 'empty_response' : 'retry_after', waitMs: empty ? 0 : retryAfterMs,
              status: failure instanceof ProviderError ? failure.status : null,
            });
            if (!empty) await sleep(retryAfterMs!, options.signal);
            continue;
          }
          // Every upstream failure fails over to the next candidate: a 401 on one tier must not stop a
          // healthy tier from serving the turn. What it does to the circuit depends on the failure.
          const impact = circuitImpact(failure);
          // The second pass repeats a request that already counted against the circuit.
          if (impact !== 'none' && round === 0) router.recordFailure('api_provider', provider, model, impact === 'trip');
          logEvent({
            level: 'info', ts: Date.now(), pid: process.pid,
            msg: 'route.candidate.failed', provider, model, emitted,
            status: failure instanceof ProviderError ? failure.status : null, message: failure.message,
          });
          if (emitted) {
            // Content was already streamed: fail visibly instead of appending an
            // unrelated second completion to the delivered output.
            throw failure;
          }
          // One entry per candidate: the second pass replaces what the first recorded.
          const earlier = failures.findIndex((f) => f.candidate === candidate);
          if (earlier >= 0) failures[earlier] = { candidate, error: failure };
          else failures.push({ candidate, error: failure });
          // A transient failure not already retried here earns a place in the second pass.
          if (round === 0 && attempt === 0 && isTransient(failure) && (retryAfterMs === undefined || retryAfterMs <= RETRY_AFTER_MAX_WAIT_MS)) {
            again.push(candidate);
            const wait = retryAfterMs ?? RETRY_PASS_DELAY_MS;
            passDelay = passDelay === undefined ? wait : Math.min(passDelay, wait);
          }
          break;
        }
      }
    }
    pass = again;
    if (round === 0 && pass.length > 0) {
      logEvent({
        level: 'info', ts: Date.now(), pid: process.pid,
        msg: 'route.retry_pass', candidates: pass.length, waitMs: passDelay ?? RETRY_PASS_DELAY_MS,
      });
      await sleep(passDelay ?? RETRY_PASS_DELAY_MS, options.signal);
    }
  }
  throw new AllCandidatesFailedError(resolved, failures);
}
