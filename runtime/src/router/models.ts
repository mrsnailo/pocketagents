/**
 * Provider model catalog for per-agent model selection (B7 §3.8).
 *
 * Models come from each provider's OpenAI-compatible `/models` endpoint, never
 * from free-text owner input. Keyless gateways (opencode, kilo) are always
 * listed; keyed providers only when a key is available in runtime memory.
 * Successful listings are cached for 10 minutes per provider.
 */
import { createHash } from 'node:crypto';
import { PROVIDER_ENDPOINTS } from './client.ts';

/** Non-reversible cache key component for a credential; the key itself is never stored. */
function keyFingerprint(key: string | undefined): string {
  return key ? createHash('sha256').update(key).digest('hex').slice(0, 16) : 'none';
}

export const KEYLESS_PROVIDERS = ['opencode', 'kilo'] as const;
export const MODEL_CATALOG_TTL_MS = 10 * 60_000;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_MODELS_PER_PROVIDER = 500;

const PROVIDER_NAMES: Record<string, string> = {
  opencode: 'OpenCode Zen',
  kilo: 'Kilo Gateway',
  gemini: 'Google Gemini',
  groq: 'Groq',
  nvidia: 'NVIDIA NIM',
  openrouter: 'OpenRouter',
};

export interface CatalogModel {
  id: string;
  name: string;
  free: boolean;
  /** Context window in tokens, when the provider's listing states it. */
  contextWindow?: number;
}

export interface CatalogProvider {
  id: string;
  name: string;
  keyless: boolean;
  hasKey: boolean;
  models: CatalogModel[];
  error?: string;
}

export interface ModelCatalogOptions {
  fetch?: typeof fetch;
  now?: () => number;
  ttlMs?: number;
}

/** `/models` endpoint for a provider, derived from its chat endpoint. */
export function modelsEndpoint(provider: string): string | undefined {
  const chat = PROVIDER_ENDPOINTS[provider];
  return chat ? chat.replace(/\/chat\/completions$/, '/models') : undefined;
}

function isFreeModel(id: string, entry: Record<string, unknown>): boolean {
  if (/(:free$|-free$|\/free$)/i.test(id)) return true;
  const pricing = entry.pricing as { prompt?: unknown; completion?: unknown } | undefined;
  if (pricing && Number(pricing.prompt) === 0 && Number(pricing.completion) === 0) return true;
  return false;
}

/** Context window a `/models` entry states: OpenRouter-style `context_length`, Groq's `context_window`, Gemini's `inputTokenLimit`. */
function listedContextWindow(entry: Record<string, unknown>): number | undefined {
  const top = entry.top_provider && typeof entry.top_provider === 'object' ? (entry.top_provider as Record<string, unknown>).context_length : undefined;
  for (const value of [entry.context_length, entry.context_window, entry.inputTokenLimit, entry.max_input_tokens, top]) {
    const tokens = Number(value);
    if (typeof value !== 'boolean' && value !== null && Number.isFinite(tokens) && tokens >= 1_000 && tokens <= 100_000_000) return Math.floor(tokens);
  }
  return undefined;
}

/** Normalise a provider `/models` body (`{data:[{id,name?,pricing?}]}`) into catalog rows. */
export function parseModelsResponse(provider: string, body: unknown): CatalogModel[] {
  const data = body && typeof body === 'object' ? (body as { data?: unknown }).data : undefined;
  if (!Array.isArray(data)) throw new Error('MODELS_RESPONSE_INVALID');
  const seen = new Set<string>();
  const models: CatalogModel[] = [];
  for (const raw of data) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as Record<string, unknown>;
    let id = typeof entry.id === 'string' ? entry.id.trim() : '';
    // Gemini's OpenAI-compatible listing prefixes ids with `models/`.
    if (provider === 'gemini') id = id.replace(/^models\//, '');
    if (!id || id.length > 200 || seen.has(id)) continue;
    seen.add(id);
    const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : id;
    const contextWindow = listedContextWindow(entry);
    models.push({ id, name, free: isFreeModel(id, entry), ...(contextWindow ? { contextWindow } : {}) });
    if (models.length >= MAX_MODELS_PER_PROVIDER) break;
  }
  return models;
}

export class ModelCatalog {
  private fetchImpl: typeof fetch;
  private now: () => number;
  private ttlMs: number;
  /** Keyed by `provider:keyFingerprint` so a changed key never serves a stale listing. */
  private cache = new Map<string, { at: number; models: CatalogModel[] }>();
  private inflight = new Map<string, Promise<CatalogModel[]>>();

  constructor(options: ModelCatalogOptions = {}) {
    this.fetchImpl = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? MODEL_CATALOG_TTL_MS;
  }

  /** Providers that have a `/models` endpoint the runtime can route to. */
  static providers(): string[] {
    const ordered = [...KEYLESS_PROVIDERS, ...Object.keys(PROVIDER_ENDPOINTS).filter((p) => !(KEYLESS_PROVIDERS as readonly string[]).includes(p))];
    return ordered.filter((p) => PROVIDER_ENDPOINTS[p]);
  }

  /**
   * List providers and their models. `resolveKey` returns the in-memory key or
   * undefined; it is never logged or returned. Keyed providers without a key
   * are omitted. A failed provider listing returns `error` with no models.
   */
  async list(
    resolveKey: (provider: string) => string | undefined,
    filter?: string,
  ): Promise<CatalogProvider[]> {
    const ids = ModelCatalog.providers().filter((p) => !filter || p === filter);
    const results = await Promise.all(ids.map(async (id): Promise<CatalogProvider | null> => {
      const keyless = (KEYLESS_PROVIDERS as readonly string[]).includes(id);
      const key = resolveKey(id);
      const hasKey = typeof key === 'string' && key.length > 0;
      if (!keyless && !hasKey) return null;
      const base: CatalogProvider = { id, name: PROVIDER_NAMES[id] ?? id, keyless, hasKey, models: [] };
      try {
        return { ...base, models: await this.modelsFor(id, hasKey ? key : undefined) };
      } catch (error) {
        const message = error instanceof Error ? error.message : 'MODELS_FETCH_FAILED';
        return { ...base, error: /^[A-Z_0-9: ]+$/.test(message) ? message : 'MODELS_FETCH_FAILED' };
      }
    }));
    return results.filter((r): r is CatalogProvider => r !== null);
  }

  /**
   * Context window from any listing of this provider fetched so far, however old: a model's
   * window does not change with the key or the hour. Undefined until a listing has it.
   */
  knownContextWindow(provider: string, model: string): number | undefined {
    for (const [cacheKey, entry] of this.cache) {
      if (!cacheKey.startsWith(`${provider}:`)) continue;
      const found = entry.models.find((m) => m.id === model)?.contextWindow;
      if (found) return found;
    }
    return undefined;
  }

  private async modelsFor(provider: string, key: string | undefined): Promise<CatalogModel[]> {
    const cacheKey = `${provider}:${keyFingerprint(key)}`;
    const cached = this.cache.get(cacheKey);
    if (cached && this.now() - cached.at < this.ttlMs) return cached.models;
    // Concurrent requests for the same provider+key share one fetch.
    const pending = this.inflight.get(cacheKey);
    if (pending) return pending;
    const request = this.fetchModels(provider, key).then((models) => {
      this.cache.set(cacheKey, { at: this.now(), models });
      return models;
    }).finally(() => this.inflight.delete(cacheKey));
    this.inflight.set(cacheKey, request);
    return request;
  }

  private async fetchModels(provider: string, key: string | undefined): Promise<CatalogModel[]> {
    const url = modelsEndpoint(provider);
    if (!url) throw new Error('UNSUPPORTED_PROVIDER');
    const response = await this.fetchImpl(url, {
      method: 'GET',
      headers: key ? { Authorization: `Bearer ${key}`, Accept: 'application/json' } : { Accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`MODELS_HTTP_${response.status}`);
    return parseModelsResponse(provider, await response.json());
  }
}

/**
 * Validate `config_json.model`: `null`, or exactly `{ provider, model }` with a
 * routable provider and a bounded model id. Returns the canonical value or
 * throws. Unknown fields are rejected.
 */
export function validateAgentModel(value: unknown): { provider: string; model: string } | null {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('INVALID_AGENT_MODEL');
  const keys = Object.keys(value);
  if (keys.some((k) => k !== 'provider' && k !== 'model')) throw new Error('INVALID_AGENT_MODEL');
  const { provider, model } = value as { provider?: unknown; model?: unknown };
  if (typeof provider !== 'string' || !PROVIDER_ENDPOINTS[provider]) throw new Error('INVALID_AGENT_MODEL');
  if (typeof model !== 'string') throw new Error('INVALID_AGENT_MODEL');
  const trimmed = model.trim();
  // eslint-disable-next-line no-control-regex
  if (!trimmed || trimmed.length > 200 || /[\s\u0000-\u001f]/.test(trimmed)) throw new Error('INVALID_AGENT_MODEL');
  return { provider, model: trimmed };
}
