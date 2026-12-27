import WebSocket from 'ws';
import { createHash, randomUUID } from 'node:crypto';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import { CliError, EXIT, HINT_PAIR, HINT_UNREACHABLE } from './errors.ts';

export interface Frame {
  v: 1;
  id: string;
  type: string;
  ts: number;
  payload: Record<string, unknown>;
}

export type Expect = string | ((frame: Frame) => boolean);

export interface RequestOptions {
  timeoutMs?: number;
  /** Frames to report while waiting (e.g. `gateway.pair.pending`). */
  onProgress?: (frame: Frame) => void;
}

const DEFAULT_TIMEOUT_MS = 60_000; // covers a runtime wake (gateway waits up to 45 s)

export interface ConnectOptions {
  /** Pinned SHA-256 hex of the phone's certificate. Without it the token may only go to loopback (USB). */
  fingerprint?: string;
  onNotice?: (text: string) => void;
  timeoutMs?: number;
}

export function isLoopbackHost(hostname: string): boolean {
  return ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(hostname);
}

export function fingerprintPrefix(hex: string): string {
  return hex.slice(0, 16).toUpperCase().match(/.{4}/g)!.join(' ');
}

/**
 * Opens the TLS connection and checks the certificate BEFORE anything else is written, so
 * a bearer token never reaches a phone (or impostor) whose certificate is not the pinned
 * one. The phone's certificate is self-signed; trust comes only from the pin, which is set
 * by SPAKE2 pairing (the fingerprint is the SPAKE2 AAD) or, for USB, by the cable.
 */
async function openPinnedTls(url: URL, expected: string | undefined, timeoutMs: number): Promise<{ socket: TLSSocket; fingerprint: string }> {
  const where = `${url.hostname}:${url.port}`;
  return new Promise((resolve, reject) => {
    const socket = tlsConnect({
      host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port), rejectUnauthorized: false,
      minVersion: 'TLSv1.3', servername: '', ALPNProtocols: ['http/1.1'],
    });
    const timer = setTimeout(() => { socket.destroy(); reject(new CliError(EXIT.UNREACHABLE, `no answer from ${where}`, HINT_UNREACHABLE)); }, timeoutMs);
    socket.once('secureConnect', () => {
      clearTimeout(timer);
      const raw = socket.getPeerCertificate()?.raw;
      if (!raw) { socket.destroy(); reject(new CliError(EXIT.UNREACHABLE, `${where} sent no certificate`, HINT_UNREACHABLE)); return; }
      const fingerprint = createHash('sha256').update(raw).digest('hex');
      if (expected && fingerprint !== expected.toLowerCase()) {
        socket.destroy();
        reject(new CliError(EXIT.AUTH, `the phone at ${where} presented a different certificate (${fingerprintPrefix(fingerprint)}, expected ${fingerprintPrefix(expected)})`,
          'If you reinstalled PocketAgents or cleared its data, pair again with `pa pair`. Otherwise something on this network may be impersonating the phone: do not continue.'));
        return;
      }
      resolve({ socket, fingerprint });
    });
    socket.once('error', (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (err.code === 'ECONNREFUSED') {
        reject(new CliError(EXIT.UNREACHABLE, `nothing is listening at ${where}`, HINT_UNREACHABLE));
      } else if (err.code === 'EHOSTUNREACH' || err.code === 'ENETUNREACH' || err.code === 'ETIMEDOUT') {
        reject(new CliError(EXIT.UNREACHABLE, `cannot reach ${where} (${err.code})`, HINT_UNREACHABLE));
      } else if (/wrong version number|packet length too long|unsupported protocol|protocol version/i.test(err.message)) {
        // Something answered without TLS 1.3: a phone from before C2 (plain WebSocket).
        reject(new CliError(EXIT.UNREACHABLE, `the phone at ${where} does not speak TLS 1.3`,
          'Update PocketAgents on the phone (Remote access needs version 0.8 or newer), then try again.'));
      } else {
        reject(new CliError(EXIT.UNREACHABLE, `cannot reach the phone at ${where}: ${err.message}`, HINT_UNREACHABLE));
      }
    });
  });
}

/** Maps a gateway/runtime error frame to the CLI exit-code contract. */
export function errorFrameToCliError(frame: Frame): CliError {
  const p = frame.payload;
  const message = typeof p.message === 'string' ? p.message : `error ${String(p.code ?? '')}`;
  const reason = typeof p.reason === 'string' ? p.reason : '';
  if (frame.type === 'error.forbidden') {
    const scope = typeof p.requiredScope === 'string' ? p.requiredScope : undefined;
    return new CliError(EXIT.AUTH, `forbidden: ${message}`, reason === 'NOT_PAIRED' ? HINT_PAIR
      : scope ? `This computer was paired without ${scope}. Unpair and run \`pa pair --scopes …\` to add it.` : undefined);
  }
  if (reason === 'UNAUTHORIZED' || reason === 'TOKEN_REVOKED' || p.code === 4010) return new CliError(EXIT.AUTH, message, HINT_PAIR);
  if (reason === 'RUNTIME_UNAVAILABLE' || reason === 'RUNTIME_DISCONNECTED') return new CliError(EXIT.RUNTIME, message, 'Open PocketAgents on the phone, or check `pa doctor`.');
  if (p.code === 1004 || p.code === 3000) return new CliError(EXIT.VALIDATION, message);
  return new CliError(EXIT.RUNTIME, message);
}

/**
 * One WebSocket to the phone's Admin Gateway (`/api/v1`). Requests are answered by
 * response type (the runtime bridge does not echo request ids); the CLI runs one
 * request at a time, so the first matching frame after sending is the answer.
 */
export class GatewayClient {
  private listeners = new Set<(frame: Frame) => void>();
  private closedReason: CliError | null = null;
  ready: Record<string, unknown> = {};
  /** SHA-256 hex of the certificate this connection was made with. */
  fingerprint = '';

  private constructor(private readonly ws: WebSocket, private readonly onNotice: (text: string) => void) {
    ws.on('message', (data) => {
      let frame: Frame;
      try { frame = JSON.parse(data.toString()) as Frame; } catch { return; }
      if (frame.type === 'gateway.waking') onNotice('Waking the runtime on the phone…');
      for (const l of [...this.listeners]) l(frame);
    });
  }

  static async connect(url: string, token: string | undefined, options: ConnectOptions = {}): Promise<GatewayClient> {
    const { onNotice = () => {}, timeoutMs = 10_000 } = options;
    let parsed: URL;
    try { parsed = new URL(url); } catch { throw new CliError(EXIT.USAGE, `invalid gateway URL ${url}`); }
    if (parsed.protocol !== 'wss:') {
      throw new CliError(EXIT.USAGE, `the gateway URL must be wss:// (got ${url})`, 'Run `pa connect --usb` or `pa connect --wifi` to refresh it.');
    }
    if (token && !options.fingerprint && !isLoopbackHost(parsed.hostname)) {
      throw new CliError(EXIT.AUTH, `no pinned certificate for ${parsed.host}; refusing to send the token`, HINT_PAIR);
    }
    const { socket, fingerprint } = await openPinnedTls(parsed, options.fingerprint, timeoutMs);
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    const ws = new WebSocket(url, { headers, handshakeTimeout: timeoutMs, createConnection: () => socket });
    const client = new GatewayClient(ws, onNotice);
    client.fingerprint = fingerprint;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { ws.terminate(); reject(new CliError(EXIT.UNREACHABLE, `no answer from ${url}`, HINT_UNREACHABLE)); }, timeoutMs);
      const done = (fn: () => void) => { clearTimeout(timer); client.listeners.delete(onFrame); fn(); };
      const onFrame = (frame: Frame) => {
        if (frame.type === 'gateway.ready') done(() => { client.ready = frame.payload; resolve(); });
        else if (frame.type === 'error') done(() => reject(errorFrameToCliError(frame)));
      };
      client.listeners.add(onFrame);
      ws.once('error', (err: NodeJS.ErrnoException) => done(() => reject(new CliError(EXIT.UNREACHABLE,
        err.code === 'ECONNREFUSED' ? `nothing is listening at ${url}` : `cannot reach ${url}: ${err.message}`, HINT_UNREACHABLE))));
      ws.once('close', (code) => done(() => reject(code === 4001
        ? new CliError(EXIT.AUTH, 'the phone refused this computer (not paired, revoked or expired)', HINT_PAIR)
        : new CliError(EXIT.UNREACHABLE, `connection closed (${code})`, HINT_UNREACHABLE))));
    });
    ws.on('close', (code) => {
      client.closedReason = code === 4001
        ? new CliError(EXIT.AUTH, 'this computer was unpaired on the phone', HINT_PAIR)
        : new CliError(EXIT.UNREACHABLE, `the phone closed the connection (${code})`, HINT_UNREACHABLE);
      for (const l of [...client.listeners]) l({ v: 1, id: '', type: '__closed', ts: Date.now(), payload: {} });
    });
    return client;
  }

  send(type: string, payload: Record<string, unknown> = {}): string {
    const id = randomUUID();
    this.ws.send(JSON.stringify({ v: 1, id, type, ts: Date.now(), payload }));
    return id;
  }

  on(listener: (frame: Frame) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Sends `type` and resolves with the first frame matching `expect`; error frames reject. */
  request(type: string, payload: Record<string, unknown>, expect: Expect, options: RequestOptions = {}): Promise<Frame> {
    if (this.closedReason) return Promise.reject(this.closedReason);
    return new Promise<Frame>((resolve, reject) => {
      let id = '';
      const matches = typeof expect === 'string' ? (f: Frame) => f.type === expect : expect;
      const timer = setTimeout(() => { off(); reject(new CliError(EXIT.RUNTIME, `no answer to ${type} within ${Math.round((options.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000)} s`)); },
        options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      const off = this.on((frame) => {
        if (frame.type === '__closed') { clearTimeout(timer); off(); reject(this.closedReason); return; }
        const replyTo = frame.payload?.replyTo;
        if ((frame.type === 'error' || frame.type === 'error.forbidden') && (replyTo === undefined || replyTo === id)) {
          clearTimeout(timer); off(); reject(errorFrameToCliError(frame)); return;
        }
        if (replyTo !== undefined && replyTo !== id) return;
        if (matches(frame)) { clearTimeout(timer); off(); resolve(frame); return; }
        if (options.onProgress && replyTo === id) options.onProgress(frame);
      });
      id = this.send(type, payload);
    });
  }

  close(): void {
    this.listeners.clear();
    try { this.ws.close(1000); } catch { /* already closed */ }
  }
}
