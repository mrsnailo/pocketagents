import type { GitAccountsService, GitBridgeConnection } from '../../src/git/accounts.js';
import type { GitConfigStore } from '../../src/git/credentials.js';
import type { FetchLike } from '../../src/git/github-auth.js';

/** In-memory stand-in for DbConfigManager. */
export class MemoryConfig implements GitConfigStore {
  readonly values = new Map<string, string>();
  writes: Array<{ key: string; value: string }> = [];

  getConfig(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setConfig(key: string, valueJson: string): number {
    this.values.set(key, valueJson);
    this.writes.push({ key, value: valueJson });
    return this.writes.length;
  }
}

export interface SentFrame {
  type: string;
  payload: Record<string, unknown>;
  sensitive: boolean;
}

/**
 * Fake bridge connection. With `persist` set it plays the Android client: it answers
 * every `git.credentials.persist` with `git.credentials.persisted` and records what a
 * Keystore would hold.
 */
export class FakeConnection implements GitBridgeConnection {
  readonly sent: SentFrame[] = [];
  readonly keystore = new Map<string, string>();
  private closeListeners: Array<() => void> = [];
  open = true;
  service?: GitAccountsService;
  persist: 'ok' | 'fail' | 'ignore' = 'ok';

  send(type: string, payload: unknown): void {
    this.sent.push({ type, payload: payload as Record<string, unknown>, sensitive: false });
  }

  sendSensitive(type: string, payload: unknown): void {
    const p = payload as Record<string, unknown>;
    this.sent.push({ type, payload: p, sensitive: true });
    if (type !== 'git.credentials.persist' || this.persist === 'ignore' || !this.service) return;
    const reply = this.persist === 'ok'
      ? { requestId: p.requestId, ok: true }
      : { requestId: p.requestId, ok: false, error: 'Keystore unavailable' };
    if (this.persist === 'ok') {
      if (p.op === 'save') this.keystore.set(String(p.name), String(p.value));
      else this.keystore.delete(String(p.name));
    }
    queueMicrotask(() => void this.service!.handleFrame(this, 'git.credentials.persisted', reply));
  }

  onClose(listener: () => void): void {
    this.closeListeners.push(listener);
  }

  isOpen(): boolean {
    return this.open;
  }

  close(): void {
    this.open = false;
    for (const l of this.closeListeners.splice(0)) l();
  }

  frames(type: string): Array<Record<string, unknown>> {
    return this.sent.filter((f) => f.type === type).map((f) => f.payload);
  }

  last(type: string): Record<string, unknown> | undefined {
    return this.frames(type).at(-1);
  }
}

export interface FetchCall {
  url: string;
  method: string;
  body: string;
  headers: Record<string, string>;
}

/** Scripted fetch: each handler returns [status, json] for a request. */
export function scriptedFetch(handler: (call: FetchCall) => [number, unknown]): { fetchImpl: FetchLike; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) headers[k.toLowerCase()] = v;
    const call = { url: String(input), method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? init.body : '', headers };
    calls.push(call);
    const [status, json] = handler(call);
    return new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });
  };
  return { fetchImpl, calls };
}

/** Resolve once `predicate` holds (polls the event loop; fails after ~2 s). */
export async function waitFor(predicate: () => boolean, label = 'condition'): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}
