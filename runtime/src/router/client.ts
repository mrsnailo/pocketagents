import { scrubSecrets } from '../git/scrub.ts';

export interface AssistantToolCall {
  callId: string;
  name: string;
  /** Accumulated raw arguments string for the call. */
  arguments: string;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCalls?: AssistantToolCall[];
  toolCallId?: string;
}

/** One SSE-delivered chunk of a streaming provider response. */
export interface TextDelta {
  type: 'text';
  delta: string;
}
/** One SSE-delivered chunk of a single tool_call (tracked by its stream index). */
export interface ToolCallDelta {
  type: 'tool_call';
  index: number;
  callId: string | null;
  name: string | null;
  /** Incremental arguments chunk for this index (may be empty). */
  arguments: string;
}
/** Signalled once the stream completed validly; carries the assembled tool calls. */
export interface StreamComplete {
  type: 'complete';
  finishReason: string | null;
  toolCalls: AssistantToolCall[];
  usage?: ProviderUsage;
}
export type StreamEvent = TextDelta | ToolCallDelta | StreamComplete;

export class StreamParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StreamParseError';
  }
}

/** OpenAI-shaped ask for the tools body parameter (model-group `tools`). */
export interface OpenAIToolDefinition {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters?: unknown;
  };
}

export interface ProviderUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens?: number;
  reasoningTokens?: number;
  totalTokens: number;
  costUsd?: number;
}

export interface StreamClientOptions {
  /** OpenAI-compatible base URL (or full chat/completions endpoint). */
  baseUrl?: string;
  providerBaseUrls?: Readonly<Record<string, string>>;
  temperature?: number;
  maxTokens?: number;
  /** Executable tool descriptors offered to the model (DR1: provider-native tool calls). */
  tools?: OpenAIToolDefinition[];
  signal?: AbortSignal;
  /** Time allowed until the provider sends response headers. Default 30 s. */
  connectTimeoutMs?: number;
  /** Longest silence allowed between two stream chunks. Default 60 s. */
  idleTimeoutMs?: number;
  /** How long to wait for the usage chunk and `[DONE]` once the answer is complete. Default 3 s. */
  usageGraceMs?: number;
  /** Optional deadline for the whole request, stream included. No default: a long answer is not a failure. */
  timeoutMs?: number;
  /** Request provider usage in the final SSE chunk (OpenAI-compatible). */
  includeUsage?: boolean;
}

/**
 * Map library transcript messages onto the OpenAI wire anatomy:
 * assistant `tool_calls` carry id/name/arguments, and `tool` messages carry
 * `tool_call_id`. Plain role/content messages pass through unchanged.
 * Empty system messages are dropped to prevent OpenAI-compatible gateways
 * (like Kilo) from rejecting the request with HTTP 400.
 */
export function toWireMessages(messages: ChatMessage[]): unknown[] {
  return messages
    .filter((m) => !(m.role === 'system' && (!m.content || m.content.trim().length === 0)))
    .map((m) => {
      if (m.role === 'tool') {
        return { role: 'tool', content: m.content, tool_call_id: m.toolCallId ?? '' };
      }
      if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
        return {
          role: 'assistant',
          content: m.content || null,
          tool_calls: m.toolCalls.map((t) => ({
            id: t.callId,
            type: 'function',
            function: { name: t.name, arguments: t.arguments },
          })),
        };
      }
      return { role: m.role, content: m.content };
    });
}

/**
 * Prompt tokens the provider served from its cache, in whichever field it reports them:
 * `prompt_tokens_details.cached_tokens` (OpenAI, OpenRouter, Gemini, Groq),
 * `cache_read_input_tokens` (Anthropic passed through) or `prompt_cache_hit_tokens` (DeepSeek).
 * Undefined when the provider reports none of them.
 */
export function cachedTokensOf(usage: Record<string, unknown>): number | undefined {
  const details = usage.prompt_tokens_details;
  const candidates = [
    details && typeof details === 'object' ? (details as Record<string, unknown>).cached_tokens : undefined,
    usage.cache_read_input_tokens,
    usage.prompt_cache_hit_tokens,
  ];
  for (const value of candidates) {
    const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return details && typeof details === 'object' ? 0 : undefined;
}

/**
 * True for the routes whose prompt cache needs explicit breakpoints: Anthropic models reached
 * through OpenRouter. Every other provider here caches by prefix on its own or not at all, and
 * some reject the field. (A native Anthropic provider would qualify too; none is configured.)
 */
export function usesCacheBreakpoints(provider: string, model: string): boolean {
  return provider === 'openrouter' && /^anthropic\//i.test(model);
}

/**
 * Mark two cache breakpoints on wire messages: the last system message (the fixed head) and
 * the last message (the whole transcript so far). The marked message's text moves into one
 * text part carrying `cache_control`; the text itself is unchanged.
 */
function withCacheBreakpoints(wire: unknown[]): unknown[] {
  const messages = wire as Array<{ role: string; content: unknown }>;
  const mark = new Set<number>();
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'system') { mark.add(i); break; }
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if ((m.role === 'user' || m.role === 'tool') && typeof m.content === 'string' && m.content.length > 0) { mark.add(i); break; }
    if (m.role !== 'assistant') break;
  }
  return messages.map((m, i) => (mark.has(i) && typeof m.content === 'string' && m.content.length > 0
    ? { ...m, content: [{ type: 'text', text: m.content, cache_control: { type: 'ephemeral' } }] }
    : m));
}

/**
 * The JSON body of one chat-completions request. Key order is fixed and nothing in it depends
 * on the time or on call order, so equal inputs give equal bytes and a transcript that only
 * grew gives a body whose messages start with the previous request's messages.
 */
export function buildRequestBody(
  provider: string,
  model: string,
  messages: ChatMessage[],
  options: Pick<StreamClientOptions, 'temperature' | 'maxTokens' | 'tools' | 'includeUsage'> = {},
): Record<string, unknown> {
  const wire = toWireMessages(messages);
  return {
    model,
    messages: usesCacheBreakpoints(provider, model) ? withCacheBreakpoints(wire) : wire,
    stream: true,
    temperature: options.temperature ?? 0.7,
    ...(options.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {}),
    ...(options.tools && options.tools.length > 0 ? { tools: options.tools, tool_choice: 'auto' } : {}),
    ...(options.includeUsage ? { stream_options: { include_usage: true } } : {}),
  };
}

/**
 * ProviderError carries the upstream HTTP status so the Router can trip the
 * circuit breaker on 429/5xx and fall back to the next tier.
 */
export class ProviderError extends Error {
  readonly provider: string;
  readonly status: number | null;
  /** Wait the provider asked for (`retry-after` / `retry-after-ms`), when it sent one. */
  readonly retryAfterMs?: number;
  /** The request completed but carried neither text nor a tool call. */
  readonly empty: boolean;

  constructor(provider: string, status: number | null, message: string, extra: { retryAfterMs?: number; empty?: boolean } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.provider = provider;
    this.status = status;
    if (extra.retryAfterMs !== undefined) this.retryAfterMs = extra.retryAfterMs;
    this.empty = extra.empty === true;
  }
}

/**
 * The wait a response asks for: `retry-after-ms` (milliseconds), else `retry-after` as
 * seconds or an HTTP date. Undefined when absent or unreadable.
 */
export function parseRetryAfter(headers: { get(name: string): string | null } | undefined, now: number = Date.now()): number | undefined {
  if (!headers) return undefined;
  const ms = headers.get('retry-after-ms');
  if (ms !== null && ms.trim() !== '') {
    const value = Number(ms);
    if (Number.isFinite(value) && value >= 0) return Math.round(value);
  }
  const raw = headers.get('retry-after');
  if (raw === null || raw.trim() === '') return undefined;
  const secs = Number(raw);
  if (Number.isFinite(secs)) return secs >= 0 ? Math.round(secs * 1000) : undefined;
  const at = Date.parse(raw);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/** Minimal set of providers ported from OmniRoute (PRD §20.1). */
export const PROVIDER_ENDPOINTS: Record<string, string> = {
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
  groq: 'https://api.groq.com/openai/v1/chat/completions',
  nvidia: 'https://integrate.api.nvidia.com/v1/chat/completions',
  kilo: 'https://ai-gateway.kilo.ai/api/v1/chat/completions',
  opencode: 'https://opencode.ai/zen/v1/chat/completions',
  openrouter: 'https://openrouter.ai/api/v1/chat/completions',
};

const ENDPOINT_FOR = (provider: string): string => {
  const endpoint = PROVIDER_ENDPOINTS[provider];
  if (!endpoint) throw new ProviderError(provider, null, `Unsupported provider: ${provider}`);
  return endpoint;
};

/** Parse a single SSE `data:` line into a structured event, '[DONE]', or null. */
function parseDataLine(line: string): { kind: 'done' } | { kind: 'event'; obj: unknown } | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('data:')) return null;
  const payload = trimmed.slice(5).trimStart();
  if (payload === '[DONE]') return { kind: 'done' };
  try {
    const obj = JSON.parse(payload);
    if (obj?.error) throw new ProviderError('upstream', null, 'Provider returned a streaming error');
    return { kind: 'event', obj };
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    return null;
  }
}

/** Assemble per-index tool_call buffers into the final transcript calls. */
function assembleToolCalls(index: Map<number, { callId: string | null; name: string | null; arguments: string }>): AssistantToolCall[] {
  return [...index.values()]
    .filter((b) => b.callId !== null && b.name !== null)
    .map((b) => ({ callId: b.callId!, name: b.name!, arguments: b.arguments }));
}

function processParsedEvent(
  obj: unknown,
  toolCallIndex: Map<number, { callId: string | null; name: string | null; arguments: string }>,
): { text: string | null; finishReason: string | null } {
  const delta = obj && typeof obj === 'object' && 'choices' in obj ? (obj as { choices?: unknown }).choices : undefined;
  const first = Array.isArray(delta) ? delta[0] : undefined;
  const d = first && typeof first === 'object' && 'delta' in first ? (first as { delta?: unknown }).delta : undefined;
  const content = d && typeof d === 'object' && typeof (d as { content?: unknown }).content === 'string' ? (d as { content: string }).content : null;

  const tcs = d && typeof d === 'object' && Array.isArray((d as { tool_calls?: unknown }).tool_calls) ? (d as { tool_calls: unknown[] }).tool_calls : [];
  if (tcs.length) {
    const seen = new Set<number>();
    for (const tc of tcs) {
      if (!tc || typeof tc !== 'object') continue;
      const t = tc as { index?: unknown; id?: unknown; function?: unknown };
      const idx = Number(t.index);
      if (!Number.isFinite(idx)) continue;
      if (seen.has(idx)) throw new StreamParseError(`duplicate tool_call index ${idx} in one SSE delta`);
      seen.add(idx);
      let buf = toolCallIndex.get(idx);
      if (!buf) { buf = { callId: null, name: null, arguments: '' }; toolCallIndex.set(idx, buf); }
      if (t.id !== undefined && t.id !== null) {
        if (buf.callId !== null && buf.callId !== t.id) throw new StreamParseError(`conflicting callId for tool_call index ${idx}`);
        buf.callId = String(t.id);
      }
      const fn = t.function && typeof t.function === 'object' ? t.function : null;
      if (fn && typeof (fn as { name?: unknown }).name === 'string') buf.name = (fn as { name: string }).name;
      const argsChunk = fn && typeof (fn as { arguments?: unknown }).arguments === 'string' ? (fn as { arguments: string }).arguments : '';
      if (argsChunk) buf.arguments += argsChunk;
    }
  }

  const fr = first && typeof first === 'object' && typeof (first as { finish_reason?: unknown }).finish_reason === 'string' ? (first as { finish_reason: string }).finish_reason : null;
  return { text: content, finishReason: fr };
}

const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
const USAGE_GRACE_MS = 3_000;

const seconds = (ms: number) => (ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`);

/**
 * The provider's own reason for a failed request (`error.code`, `error.message`), with credentials
 * removed and length bounded. Bodies that are not the usual JSON error shape are not quoted: a
 * gateway's HTML page or an echoed request helps nobody and may carry request data.
 */
export function providerErrorDetail(body: string, apiKey = ''): string {
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { return ''; }
  const root = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!root || typeof root !== 'object') return '';
  const error = (root as Record<string, unknown>).error;
  const source = (error && typeof error === 'object' ? error : root) as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === 'string' || typeof value === 'number' ? String(value) : '');
  const code = text(source.code) || text(source.type) || text(source.status);
  const message = text(source.message) || (typeof error === 'string' ? error : '');
  const detail = [code, message].filter((part, i, all) => part && all.indexOf(part) === i).join(': ');
  return scrubSecrets(detail, apiKey ? [apiKey] : [])
    .replace(/\b(?:(?:sk|pk|rk|gsk|nvapi)[-_]|AIza)[A-Za-z0-9_-]{12,}/g, '***')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

/**
 * Stream an OpenAI-compatible `POST /v1/chat/completions` (stream: true)
 * response, yielding `StreamEvent`s until validated completion.
 *
 * Tool calls are accumulated per stream `index`; duplicate or conflicting
 * indices raise a StreamParseError. Tool calls are only delivered in the
 * terminal `complete` event after validated completion (`data: [DONE]` or a
 * `finish_reason`). A stream that ends without validated completion (EOF,
 * truncated arguments) delivers no tool calls — EOF alone flips nothing.
 *
 * Zero dependencies: native Node 24 `fetch`, `ReadableStream`, and
 * `TextDecoder` only. Response chunks are buffered and split on `\n\n` so
 * events split across TCP boundaries are reassembled correctly.
 */
export async function* streamChatCompletions(
  provider: string,
  model: string,
  messages: ChatMessage[],
  apiKey: string,
  options: StreamClientOptions = {},
): AsyncGenerator<StreamEvent> {
  const temperature = options.temperature ?? 0.7;
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  // Aborted by the timers below with a ProviderError, so a slow provider fails over like any other
  // provider failure. A caller's signal or total deadline keeps its own abort reason.
  const stall = new AbortController();
  const signal = AbortSignal.any([
    stall.signal,
    ...(options.signal ? [options.signal] : []),
    ...(options.timeoutMs !== undefined ? [AbortSignal.timeout(options.timeoutMs)] : []),
  ]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (ms: number, message: string) => {
    clearTimeout(timer);
    timer = setTimeout(() => stall.abort(new ProviderError(provider, null, message)), ms);
  };
  arm(connectTimeoutMs, `No response within ${seconds(connectTimeoutMs)}`);

  const override = options.baseUrl ?? options.providerBaseUrls?.[provider];
  const endpoint = override
    ? `${override.replace(/\/+$/, '')}${/\/chat\/completions\/?$/.test(override) ? '' : '/chat/completions'}`
    : ENDPOINT_FOR(provider);
  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify(buildRequestBody(provider, model, messages, { ...options, temperature })),
      signal,
    });

    if (!res.ok) {
      let detail = '';
      try {
        detail = await res.text();
      } catch {
        // Body unreadable: report status only.
      }
      const reason = providerErrorDetail(detail, apiKey);
      throw new ProviderError(provider, res.status, `HTTP ${res.status}${reason ? ': ' + reason : ''}`, {
        retryAfterMs: parseRetryAfter(res.headers),
      });
    }
  } catch (error) {
    clearTimeout(timer);
    throw error;
  }

  const body = res.body;
  if (!body) {
    clearTimeout(timer);
    throw new ProviderError(provider, null, 'Provider returned an empty response body');
  }
  const stalled = `Stream stalled for ${seconds(idleTimeoutMs)}`;

  const decoder = new TextDecoder();
  let buffer = '';
  let finished = false;
  let finishReason: string | null = null;
  let usage: ProviderUsage | null = null;
  const toolCallIndex = new Map<number, { callId: string | null; name: string | null; arguments: string }>();
  const reader = body.getReader();
  // A read is raced against the signal: not every body rejects a pending read when its request aborts.
  const aborted = new Promise<never>((_resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  aborted.catch(() => { /* observed through the race */ });
  try {
    outer: while (true) {
      // After finish_reason only the usage chunk and [DONE] can follow: wait briefly for them.
      arm(finished ? options.usageGraceMs ?? USAGE_GRACE_MS : idleTimeoutMs, stalled);
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await Promise.race([reader.read(), aborted]);
      } catch (error) {
        if (finished && !options.signal?.aborted) break;
        throw error;
      }
      // Time the consumer spends on a yielded chunk is not provider silence.
      clearTimeout(timer);
      const { done, value } = chunk;
      if (done) break;
      signal.throwIfAborted();
      buffer += decoder.decode(value, { stream: true });
      if (buffer.length > 1_048_576) throw new ProviderError(provider, null, 'Provider SSE event exceeds limit');
      // Normalize CRLF only after assembling chunks (a CR/LF can straddle reads).
      buffer = buffer.replace(/\r\n/g, '\n');

      // SSE events are separated by blank lines ('\n\n').
      const parts = buffer.split('\n\n');
      buffer = parts.pop() as string;
      for (const part of parts) {
        for (const line of part.split('\n')) {
          const parsed = parseDataLine(line);
          if (parsed === null) continue;
          if (parsed.kind === 'done') { finished = true; break outer; }
          const obj = parsed.obj as Record<string, unknown>;
          // Usage arrives in a chunk of its own after finish_reason (OpenAI-compatible).
          if (obj.usage) {
            const u = obj.usage as Record<string, unknown>;
            usage = {
              promptTokens: Number(u.prompt_tokens ?? 0),
              completionTokens: Number(u.completion_tokens ?? 0),
              cachedTokens: cachedTokensOf(u),
              reasoningTokens: u.completion_tokens_details ? Number((u.completion_tokens_details as Record<string, unknown>).reasoning_tokens ?? 0) : undefined,
              totalTokens: Number(u.total_tokens ?? 0),
              costUsd: u.cost ? Number(u.cost) : undefined,
            };
          }
          const { text, finishReason: fr } = processParsedEvent(parsed.obj, toolCallIndex);
          if (text) { yield { type: 'text', delta: text }; }
          if (fr) { finishReason = fr; finished = true; }
        }
      }
    }

    // Flush a trailing event not terminated by a blank line so the final chunk
    // is never dropped when the stream ends abruptly after [DONE]-less data.
    if (buffer.trim().length > 0) {
      for (const line of buffer.split('\n')) {
        const parsed = parseDataLine(line);
        if (parsed === null) continue;
        if (parsed.kind === 'done') { finished = true; break; }
        const obj = parsed.obj as Record<string, unknown>;
        if (obj.usage) {
          const u = obj.usage as Record<string, unknown>;
          usage = {
            promptTokens: Number(u.prompt_tokens ?? 0),
            completionTokens: Number(u.completion_tokens ?? 0),
            cachedTokens: cachedTokensOf(u),
            reasoningTokens: u.completion_tokens_details ? Number((u.completion_tokens_details as Record<string, unknown>).reasoning_tokens ?? 0) : undefined,
            totalTokens: Number(u.total_tokens ?? 0),
            costUsd: u.cost ? Number(u.cost) : undefined,
          };
        }
        const { text, finishReason: fr } = processParsedEvent(parsed.obj, toolCallIndex);
        if (text) { yield { type: 'text', delta: text }; }
        if (fr) { finishReason = fr; finished = true; break; }
      }
      buffer = '';
    }
  } finally {
    clearTimeout(timer);
    if (signal.aborted || finished) { try { await reader.cancel(); } catch { /* disconnected upstream */ } }
    reader.releaseLock();
  }

  if (!finished) throw new ProviderError(provider, null, 'Provider stream ended before completion');
  yield { type: 'complete', finishReason, toolCalls: assembleToolCalls(toolCallIndex), usage };
}
