/**
 * Remote MCP client: Streamable HTTP first, legacy HTTP+SSE fallback
 * (settings-skills-mcp-spec §4.2/§6). JSON-RPC 2.0 only — initialize,
 * notifications/initialized, tools/list, tools/call. Every request carries a
 * timeout; the caller keeps OUTCOME_UNKNOWN semantics via McpManager.
 */
import { randomBytes } from 'crypto';

export interface RemoteMcpTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: Record<string, unknown>;
}

export interface RemoteMcpClient {
  readonly transport: 'streamable_http' | 'sse';
  listTools(): Promise<RemoteMcpTool[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
  close(): void;
}

export interface RemoteMcpConnectOptions {
  url: string;
  transport: 'auto' | 'streamable_http' | 'sse';
  headers?: Record<string, string>;
  /** Per-request timeout; default 30 s. */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class McpRemoteError extends Error {
  readonly code: string;
  readonly status?: number;
  constructor(code: string, message?: string, status?: number) {
    super(message ?? code);
    this.code = code;
    this.status = status;
  }
}

let nextRpcId = 1;
function rpcId(): number {
  nextRpcId += 1;
  return nextRpcId;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

function isResponse(msg: JsonRpcResponse, id: number): boolean {
  return typeof msg === 'object' && msg !== null && (msg.id === id || msg.id === null);
}

/** Parse an SSE body into {event, data} pairs. */
export function parseSseEvents(body: string): Array<{ event: string; data: string }> {
  const events: Array<{ event: string; data: string }> = [];
  for (const chunk of body.split(/\r?\n\r?\n/)) {
    let event = 'message';
    const dataLines: string[] = [];
    for (const line of chunk.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
    }
    if (dataLines.length > 0 || event !== 'message') {
      events.push({ event, data: dataLines.join('\n') });
    }
  }
  return events;
}

function assertJsonRpcOk(res: JsonRpcResponse): unknown {
  if (res.error) {
    throw new McpRemoteError('MCP_PROTOCOL_ERROR', res.error.message ?? 'JSON-RPC error');
  }
  return res.result;
}

/** Collect an SSE stream body as text (bounded by the fetch timeout). */
async function readBody(res: Response): Promise<string> {
  return res.text();
}

async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<Response> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new McpRemoteError(msg.includes('TimeoutError') || msg.includes('aborted') ? 'MCP_TIMEOUT' : 'MCP_CONNECT_FAILED', msg);
  }
  return res;
}

async function responseToRpcResult(res: Response, id: number, timeoutMs: number): Promise<unknown> {
  if (!res.ok) {
    throw new McpRemoteError('MCP_HTTP_ERROR', `HTTP ${res.status}`, res.status);
  }
  if (res.status === 202) return undefined;
  const contentType = res.headers.get('content-type') ?? '';
  const body = await readBody(res);
  if (contentType.includes('text/event-stream')) {
    for (const ev of parseSseEvents(body)) {
      if (!ev.data) continue;
      let msg: JsonRpcResponse;
      try {
        msg = JSON.parse(ev.data) as JsonRpcResponse;
      } catch {
        continue; // keepalive or malformed chunk; skip
      }
      if (isResponse(msg, id)) return assertJsonRpcOk(msg);
    }
    throw new McpRemoteError('MCP_PROTOCOL_ERROR', 'no matching response in SSE stream');
  }
  let msg: JsonRpcResponse;
  try {
    msg = JSON.parse(body) as JsonRpcResponse;
  } catch {
    throw new McpRemoteError('MCP_MALFORMED_RESPONSE');
  }
  if (!isResponse(msg, id)) throw new McpRemoteError('MCP_MALFORMED_RESPONSE', 'id mismatch');
  return assertJsonRpcOk(msg);
}

/** Streamable HTTP transport (MCP 2025-03-26 spec shape). */
class StreamableHttpClient implements RemoteMcpClient {
  readonly transport = 'streamable_http' as const;
  private sessionId: string | null = null;

  constructor(
    private url: string,
    private headers: Record<string, string>,
    private timeoutMs: number,
    private fetchImpl: typeof fetch,
  ) {}

  private baseHeaders(): Record<string, string> {
    const h: Record<string, string> = {
      accept: 'application/json, text/event-stream',
      ...this.headers,
    };
    if (this.sessionId) h['mcp-session-id'] = this.sessionId;
    return h;
  }

  async initialize(): Promise<void> {
    const id = rpcId();
    const res = await postJson(
      this.url,
      { jsonrpc: '2.0', id, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'pocket-agents', version: '1.0.0' } } },
      this.baseHeaders(),
      this.timeoutMs,
      this.fetchImpl,
    );
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    await responseToRpcResult(res, id, this.timeoutMs);
    // notification: initialized (best effort; 202 with no body is normal)
    await postJson(this.url, { jsonrpc: '2.0', method: 'notifications/initialized' }, this.baseHeaders(), this.timeoutMs, this.fetchImpl).catch(() => undefined);
  }

  async request(method: string, params: unknown): Promise<unknown> {
    const id = rpcId();
    const res = await postJson(this.url, { jsonrpc: '2.0', id, method, params }, this.baseHeaders(), this.timeoutMs, this.fetchImpl);
    return responseToRpcResult(res, id, this.timeoutMs);
  }

  async listTools(): Promise<RemoteMcpTool[]> {
    const result = (await this.request('tools/list', {})) as { tools?: RemoteMcpTool[] } | undefined;
    return result?.tools ?? [];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const result = (await this.request('tools/call', { name, arguments: args })) as { content?: unknown } | undefined;
    return result ?? null;
  }

  close(): void {}
}

/** Legacy HTTP+SSE transport: GET stream for messages, POST to the endpoint event URL. */
class SseClient implements RemoteMcpClient {
  readonly transport = 'sse' as const;
  private endpoint: string | null = null;
  private controller: AbortController | null = null;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private reader: Promise<void>;
  /** Set when the stream fails before an endpoint event arrives. */
  private streamError: McpRemoteError | null = null;

  constructor(
    private url: string,
    private headers: Record<string, string>,
    private timeoutMs: number,
    private fetchImpl: typeof fetch,
  ) {
    this.reader = this.openStream();
  }

  private async openStream(): Promise<void> {
    this.controller = new AbortController();
    let res: Response;
    try {
      res = await this.fetchImpl(this.url, {
        headers: { accept: 'text/event-stream', ...this.headers },
        signal: this.controller.signal,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const err = new McpRemoteError(msg.includes('TimeoutError') || msg.includes('aborted') ? 'MCP_TIMEOUT' : 'MCP_CONNECT_FAILED', msg);
      this.streamError = err;
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
      return;
    }
    if (!res.ok || !res.body) {
      const err = new McpRemoteError('MCP_HTTP_ERROR', `HTTP ${res.status}`, res.status);
      this.streamError = err;
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
      return;
    }
    const decoder = new TextDecoder();
    const stream = res.body.getReader();
    let buffer = '';
    try {
      for (;;) {
        const { done, value } = await stream.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const events = parseSseEvents(buffer);
        // keep the trailing partial chunk in the buffer
        const lastComplete = buffer.lastIndexOf('\n\n');
        buffer = lastComplete >= 0 ? buffer.slice(lastComplete + 2) : buffer;
        for (const ev of events) {
          this.handleEvent(ev);
        }
      }
    } catch {
      /* stream aborted or timed out; reject pending below */
    }
    const err = new McpRemoteError('MCP_STREAM_CLOSED');
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }

  private handleEvent(ev: { event: string; data: string }): void {
    if (ev.event === 'endpoint') {
      this.endpoint = new URL(ev.data, this.url).toString();
      return;
    }
    if (!ev.data) return;
    let msg: JsonRpcResponse;
    try {
      msg = JSON.parse(ev.data) as JsonRpcResponse;
    } catch {
      return;
    }
    if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new McpRemoteError('MCP_PROTOCOL_ERROR', msg.error.message ?? 'JSON-RPC error'));
      else p.resolve(msg.result);
    }
  }

  private async waitForEndpoint(): Promise<string> {
    const deadline = Date.now() + this.timeoutMs;
    while (!this.endpoint) {
      if (this.streamError) throw this.streamError;
      if (Date.now() > deadline) throw new McpRemoteError('MCP_TIMEOUT', 'no endpoint event');
      await new Promise((r) => setTimeout(r, 20));
    }
    return this.endpoint;
  }

  private async request(method: string, params: unknown): Promise<unknown> {
    const endpoint = await this.waitForEndpoint();
    const id = rpcId();
    const promise = new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new McpRemoteError('MCP_TIMEOUT', method));
        }
      }, this.timeoutMs);
    });
    const res = await postJson(endpoint, { jsonrpc: '2.0', id, method, params }, this.headers, this.timeoutMs, this.fetchImpl);
    if (!res.ok && res.status !== 202) {
      this.pending.delete(id);
      throw new McpRemoteError('MCP_HTTP_ERROR', `HTTP ${res.status}`, res.status);
    }
    return promise;
  }

  async listTools(): Promise<RemoteMcpTool[]> {
    const result = (await this.request('tools/list', {})) as { tools?: RemoteMcpTool[] } | undefined;
    return result?.tools ?? [];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const result = (await this.request('tools/call', { name, arguments: args })) as { content?: unknown } | undefined;
    return result ?? null;
  }

  close(): void {
    this.controller?.abort();
  }
}

export function makeJsonRpcRequest(method: string, params: unknown): { jsonrpc: '2.0'; id: number; method: string; params?: unknown } {
  return { jsonrpc: '2.0', id: rpcId(), method, params };
}

/**
 * Connect to a remote MCP server: initialize + session setup. `auto` tries
 * Streamable HTTP and falls back to SSE on transport-level rejection
 * (404/405) or connection-level failure before any response.
 */
export async function connectRemoteMcp(opts: RemoteMcpConnectOptions): Promise<RemoteMcpClient> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const headers = { ...opts.headers };
  if (opts.transport === 'sse') {
    const client = new SseClient(opts.url, headers, timeoutMs, fetchImpl);
    await client.listTools(); // forces endpoint + proves the stream works
    return client;
  }
  const streamable = new StreamableHttpClient(opts.url, headers, timeoutMs, fetchImpl);
  try {
    await streamable.initialize();
    if (opts.transport === 'streamable_http') return streamable;
    // auto: probe tools/list to confirm the transport actually answers
    await streamable.listTools();
    return streamable;
  } catch (e) {
    streamable.close();
    if (opts.transport === 'streamable_http') throw e;
    // An auth refusal is an answer, not a transport mismatch: falling back to
    // SSE would hide it behind a timeout.
    if (e instanceof McpRemoteError && (e.status === 401 || e.status === 403)) throw e;
    // auto: fall back to SSE
    const sse = new SseClient(opts.url, headers, timeoutMs, fetchImpl);
    await sse.listTools();
    return sse;
  }
}
