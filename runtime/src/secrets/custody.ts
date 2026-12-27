/**
 * Runtime side of the one secret store (R3).
 *
 * The phone's Keystore store is the only place a secret is written. This process holds
 * MCP tokens, OAuth state, web-search keys and the mail password in memory; every change
 * is handed to the app, which encrypts it under a Keystore key and confirms.
 *
 *   app -> runtime  secrets.restore   { entries: [{ name, value }] }   after each start
 *   runtime -> app  secrets.restored  { ok, count }
 *   app -> runtime  secrets.attach    {}                                "I can persist"
 *   runtime -> app  secrets.attached  { ok }
 *   runtime -> app  secrets.persist   { requestId, op: save|remove, name, value? }  (sensitive)
 *   app -> runtime  secrets.persisted { requestId, ok, error? }
 *
 * A paired computer (Admin Gateway) can never attach or restore: that would let it read
 * or replace every secret. Values are never logged.
 */
import { randomUUID } from 'crypto';
import type { BridgeConnection, BridgeFrameExtension } from '../bridge/extensions.js';
import { isProviderSecretName } from '../router/keys.js';

/** The part of McpManager custody needs. */
export interface CustodySecrets {
  getSecret(name: string): string | undefined;
  installRestoredSecret(name: string, value: string): void;
  legacySecretNames(): string[];
  dropLegacySecretRow(name: string): void;
}

export interface SecretCustodyOptions {
  persistTimeoutMs?: number;
  log?: (entry: { level: 'info' | 'warn'; msg: string; [key: string]: unknown }) => void;
}

const NAME = /^[A-Za-z0-9_.:-]{1,128}$/;
/** Largest value the Keystore store accepts (an OAuth blob is well under this). */
export const MAX_SECRET_BYTES = 32 * 1024;

interface PendingPersist {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class SecretCustody {
  private readonly persisters = new Set<BridgeConnection>();
  private readonly dirty = new Set<string>();
  private readonly pending = new Map<string, PendingPersist>();
  private readonly waiters = new Map<string, Array<{ resolve: () => void; reject: (e: Error) => void }>>();
  private readonly persistTimeoutMs: number;
  private flushing = false;

  constructor(private readonly secrets: CustodySecrets, private readonly options: SecretCustodyOptions = {}) {
    this.persistTimeoutMs = options.persistTimeoutMs ?? 15_000;
  }

  /** McpManager hook: `name` was set or deleted in memory. */
  changed(name: string): void {
    if (!NAME.test(name) || isProviderSecretName(name)) return;
    this.dirty.add(name);
    void this.flush();
  }

  /** True while `name` has a change the Keystore store has not confirmed. */
  isPending(name: string): boolean {
    return this.dirty.has(name);
  }

  /**
   * Resolve once the Keystore store confirmed the current value of `name`; reject when no
   * app is attached or it does not confirm in time. For flows that must not report
   * success before the secret is safe (OAuth sign-in, saving a mail password).
   */
  confirmed(name: string, timeoutMs = this.persistTimeoutMs): Promise<void> {
    if (!this.dirty.has(name)) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const entry = {
        resolve: () => { clearTimeout(timer); resolve(); },
        reject: (e: Error) => { clearTimeout(timer); reject(e); },
      };
      const timer = setTimeout(() => {
        const list = this.waiters.get(name);
        if (list) this.waiters.set(name, list.filter((w) => w !== entry));
        reject(new Error('Secure storage did not confirm the save'));
      }, timeoutMs);
      timer.unref?.();
      this.waiters.set(name, [...(this.waiters.get(name) ?? []), entry]);
      void this.flush();
    });
  }

  readonly extension: BridgeFrameExtension = {
    handleFrame: (conn, type, payload) => {
      if (type !== 'secrets.attach' && type !== 'secrets.restore' && type !== 'secrets.persisted') return false;
      const p = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
      if (conn.isGateway?.()) {
        conn.send('error', { code: 'FORBIDDEN', message: 'Secret storage is only available to the app.', requestType: type });
        return true;
      }
      if (type === 'secrets.attach') {
        this.persisters.add(conn);
        conn.onClose(() => this.persisters.delete(conn));
        for (const name of this.secrets.legacySecretNames()) this.dirty.add(name);
        conn.send('secrets.attached', { ok: true });
        void this.flush();
      } else if (type === 'secrets.restore') {
        conn.send('secrets.restored', this.restore(p.entries));
      } else {
        this.onPersisted(p);
      }
      return true;
    },
  };

  private restore(entries: unknown): { ok: boolean; count: number; error?: string } {
    if (!Array.isArray(entries)) return { ok: false, count: 0, error: 'INVALID_ENTRIES' };
    let count = 0;
    for (const raw of entries) {
      const entry = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
      const { name, value } = entry;
      if (typeof name !== 'string' || !NAME.test(name) || isProviderSecretName(name)) continue;
      if (typeof value !== 'string' || value.length === 0 || Buffer.byteLength(value, 'utf8') > MAX_SECRET_BYTES) continue;
      // A value changed here since the store was read is newer than the stored one.
      if (this.dirty.has(name)) continue;
      this.secrets.installRestoredSecret(name, value);
      count += 1;
    }
    this.options.log?.({ level: 'info', msg: 'secrets.restored', count });
    return { ok: true, count };
  }

  private async flush(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      for (;;) {
        const name = this.dirty.values().next().value as string | undefined;
        if (name === undefined) return;
        const conn = [...this.persisters].reverse().find((c) => c.isOpen());
        if (!conn) return;
        const value = this.secrets.getSecret(name);
        if (value !== undefined && Buffer.byteLength(value, 'utf8') > MAX_SECRET_BYTES) {
          this.dirty.delete(name);
          this.settle(name, new Error('Secret is too large to store'));
          this.options.log?.({ level: 'warn', msg: 'secrets.persist_rejected', name, reason: 'too_large' });
          continue;
        }
        try {
          await this.persist(conn, name, value);
        } catch (e) {
          const error = e instanceof Error ? e : new Error('Secure storage failed');
          this.options.log?.({ level: 'warn', msg: 'secrets.persist_pending', name, error: error.message });
          this.settle(name, error);
          return;
        }
        // Changed again while the write was in flight: go round once more.
        if (this.secrets.getSecret(name) !== value) continue;
        this.dirty.delete(name);
        this.secrets.dropLegacySecretRow(name);
        this.settle(name);
      }
    } finally {
      this.flushing = false;
    }
  }

  private settle(name: string, error?: Error): void {
    const list = this.waiters.get(name);
    if (!list) return;
    this.waiters.delete(name);
    for (const waiter of list) error ? waiter.reject(error) : waiter.resolve();
  }

  private persist(conn: BridgeConnection, name: string, value: string | undefined): Promise<void> {
    const requestId = randomUUID();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error('Secure storage did not confirm the save'));
      }, this.persistTimeoutMs);
      timer.unref?.();
      this.pending.set(requestId, { resolve, reject, timer });
      conn.onClose(() => {
        const pending = this.pending.get(requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pending.delete(requestId);
        pending.reject(new Error('The app disconnected before the secret was saved'));
      });
      conn.sendSensitive('secrets.persist', value !== undefined
        ? { requestId, op: 'save', name, value }
        : { requestId, op: 'remove', name });
    });
  }

  private onPersisted(p: Record<string, unknown>): void {
    const pending = this.pending.get(typeof p.requestId === 'string' ? p.requestId : '');
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(p.requestId as string);
    if (p.ok === true) pending.resolve();
    else pending.reject(new Error(typeof p.error === 'string' ? p.error.slice(0, 200) : 'Secure storage failed'));
  }
}
