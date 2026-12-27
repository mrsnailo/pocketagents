/**
 * Scripted fake HTTP provider (R2 replay suite): an OpenAI-compatible `/chat/completions` server on
 * loopback that answers each request with the next step of a script. It goes through the real
 * Router, provider client and SSE parsing, so retries, `retry-after`, empty answers, output
 * cut-offs and usage (including `cached_tokens`) are exercised as they are in production.
 *
 * `fake-provider.ts` fakes the Router itself and is the lighter choice for loop tests; this one is
 * for failures that live in the provider client and router (status codes, broken streams).
 *
 * No network leaves the machine and no real key is used.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Router } from '../../src/router/index.ts';
import type { ModelGroup, ModelGroupStreamOptions } from '../../src/router/model-groups.ts';
import type { ChatMessage, StreamEvent } from '../../src/router/client.ts';

export interface FakeToolCall {
  name: string;
  /** Object arguments are JSON-encoded; a string is sent as it is (to script malformed JSON). */
  args?: Record<string, unknown> | string;
  id?: string;
}

export interface FakeStep {
  text?: string;
  calls?: FakeToolCall[];
  /** Defaults to `tool_calls` with calls, else `stop`. */
  finishReason?: string;
  usage?: { prompt: number; completion: number; cached?: number; cost?: number };
  /** Answer with this HTTP status and body instead of a stream. */
  status?: number;
  body?: string;
  /** `retry-after` header in seconds (with `status`). */
  retryAfter?: number;
  /** A stream that ends with neither text nor tool calls. */
  empty?: boolean;
  /** Wait before answering (ms). */
  delayMs?: number;
  /** Stream the text, then stop without a terminal chunk (connection closed mid-answer). */
  breakAfterText?: boolean;
  /** Only answer requests to this model id; other models get the next matching step or a 500. */
  model?: string;
}

export interface FakeRequest {
  model: string;
  messages: Array<{ role: string; content?: unknown; tool_calls?: unknown; tool_call_id?: string }>;
  tools: string[];
  body: Record<string, unknown>;
}

export interface FakeProvider {
  url: string;
  requests: FakeRequest[];
  /** Steps not used yet. */
  remaining(): number;
  /** Add steps at the end of the script. */
  push(...steps: FakeStep[]): void;
  close(): Promise<void>;
}

function sse(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

/** Start a fake provider that answers with `steps` in order; after the last it answers "done". */
export async function startFakeProvider(steps: FakeStep[]): Promise<FakeProvider> {
  const script = [...steps];
  const requests: FakeRequest[] = [];
  let callSeq = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(raw || '{}'); } catch { /* recorded as empty */ }
      const model = String(body.model ?? '');
      const tools = Array.isArray(body.tools) ? body.tools.map((t: any) => String(t?.function?.name ?? '')) : [];
      requests.push({ model, messages: (body.messages as FakeRequest['messages']) ?? [], tools, body });
      const at = script.findIndex((s) => !s.model || s.model === model);
      const step: FakeStep = at >= 0 ? script.splice(at, 1)[0] : { text: 'done' };
      if (step.delayMs) await new Promise((r) => setTimeout(r, step.delayMs));
      if (res.destroyed) return;
      if (step.status) {
        res.writeHead(step.status, {
          'Content-Type': 'application/json',
          ...(step.retryAfter !== undefined ? { 'retry-after': String(step.retryAfter) } : {}),
        });
        res.end(step.body ?? JSON.stringify({ error: { message: `scripted ${step.status}` } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (step.empty) {
        res.end(sse({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n');
        return;
      }
      if (step.text) res.write(sse({ choices: [{ index: 0, delta: { content: step.text } }] }));
      if (step.breakAfterText) { setTimeout(() => res.destroy(), 50); return; }
      (step.calls ?? []).forEach((c, index) => {
        const id = c.id ?? `call_${++callSeq}`;
        const args = typeof c.args === 'string' ? c.args : JSON.stringify(c.args ?? {});
        res.write(sse({ choices: [{ index: 0, delta: { tool_calls: [{ index, id, type: 'function', function: { name: c.name, arguments: args } }] } }] }));
      });
      const finish = step.finishReason ?? ((step.calls?.length ?? 0) > 0 ? 'tool_calls' : 'stop');
      res.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: finish }] }));
      if (step.usage) {
        res.write(sse({
          choices: [],
          usage: {
            prompt_tokens: step.usage.prompt,
            completion_tokens: step.usage.completion,
            total_tokens: step.usage.prompt + step.usage.completion,
            ...(step.usage.cached !== undefined ? { prompt_tokens_details: { cached_tokens: step.usage.cached } } : {}),
            ...(step.usage.cost !== undefined ? { cost: step.usage.cost } : {}),
          },
        }));
      }
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    remaining: () => script.length,
    push: (...more) => { script.push(...more); },
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

/**
 * A real Router whose every request goes to the fake provider. The group the bridge chose is
 * replaced by `candidates` (default one free candidate), so fallback between candidates can be
 * scripted with `FakeStep.model`.
 */
export class FakeRouter extends Router {
  constructor(
    private readonly fake: FakeProvider,
    private readonly candidates: Array<{ provider: string; model: string }> = [{ provider: 'openrouter', model: 'fake/scripted' }],
  ) {
    super();
  }

  override streamWithFallback(_group: ModelGroup | string, messages: ChatMessage[], options: ModelGroupStreamOptions = {}): AsyncGenerator<StreamEvent> {
    return super.streamWithFallback(
      { id: 'fake', name: 'Fake', candidates: this.candidates.map((c) => ({ ...c, isFree: true })) },
      messages,
      { ...options, baseUrl: this.fake.url, resolveApiKey: () => 'fake-key', sleep: async () => { /* no real waits in tests */ } },
    );
  }
}
