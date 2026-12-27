/**
 * Shared socket plumbing for the mail clients: connect with TLS, read lines and counted
 * bytes, one deadline per conversation. Nothing here logs what passes through.
 */
import * as net from 'node:net';
import * as tls from 'node:tls';
import type { Duplex } from 'node:stream';

/** How the clients reach a server. Tests replace it with loopback sockets. */
export interface MailConnector {
  /** TLS from the first byte (IMAP 993, SMTP 465). */
  tls(host: string, port: number): Promise<Duplex>;
  /** Plain connection that must be upgraded with STARTTLS before anything secret is sent. */
  plain(host: string, port: number): Promise<Duplex>;
  upgrade(socket: Duplex, host: string): Promise<Duplex>;
}

const CONNECT_TIMEOUT_MS = 15_000;

function opened<T extends net.Socket>(socket: T, readyEvent: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => socket.destroy(new Error('Timed out connecting to the mail server')), CONNECT_TIMEOUT_MS);
    socket.once(readyEvent, () => { clearTimeout(timer); socket.off('error', reject); resolve(socket); });
    socket.once('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

export const systemConnector: MailConnector = {
  tls: (host, port) => opened(tls.connect({ host, port, servername: host, minVersion: 'TLSv1.2' }), 'secureConnect'),
  plain: (host, port) => opened(net.connect({ host, port }), 'connect'),
  upgrade: (socket, host) => opened(tls.connect({ socket, servername: host, minVersion: 'TLSv1.2' }), 'secureConnect'),
};

export class MailError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

/** Server text shown to the owner or the model: one line, bounded. */
export function serverText(text: string): string {
  return text.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 200);
}

/** Reads CRLF lines and counted byte runs from a socket, with a hard cap on what is buffered. */
export class WireReader {
  private buffer: Buffer = Buffer.alloc(0);
  private wake: (() => void) | null = null;
  private failure: Error | null = null;

  constructor(private readonly socket: Duplex, private readonly maxBytes: number) {
    socket.on('data', (chunk: Buffer) => {
      this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
      if (this.buffer.length > this.maxBytes) {
        this.fail(new MailError('MAIL_RESPONSE_TOO_LARGE', 'The mail server sent more than this phone accepts.'));
        socket.destroy();
        return;
      }
      this.wake?.();
    });
    socket.on('error', (e: Error) => this.fail(e instanceof MailError ? e : new MailError('MAIL_CONNECTION_FAILED', `Mail connection failed: ${serverText(e.message)}`)));
    socket.on('close', () => this.fail(new MailError('MAIL_CONNECTION_CLOSED', 'The mail server closed the connection.')));
  }

  private fail(error: Error): void {
    if (!this.failure) this.failure = error;
    this.wake?.();
  }

  private async more(): Promise<void> {
    if (this.failure) throw this.failure;
    await new Promise<void>((resolve) => { this.wake = resolve; });
    this.wake = null;
  }

  /** One line without its CRLF, bytes kept as latin1 so nothing is lost. */
  async line(): Promise<string> {
    for (;;) {
      const at = this.buffer.indexOf('\r\n');
      if (at >= 0) {
        const line = this.buffer.subarray(0, at).toString('latin1');
        this.buffer = this.buffer.subarray(at + 2);
        return line;
      }
      await this.more();
    }
  }

  async bytes(count: number): Promise<Buffer> {
    if (count > this.maxBytes) throw new MailError('MAIL_RESPONSE_TOO_LARGE', 'The mail server sent more than this phone accepts.');
    while (this.buffer.length < count) await this.more();
    const out = Buffer.from(this.buffer.subarray(0, count));
    this.buffer = this.buffer.subarray(count);
    return out;
  }
}

/**
 * Run one conversation on `socket`: it is destroyed when the work ends, when `signal`
 * aborts, or after `timeoutMs`, whichever comes first.
 */
export async function conversation<T>(socket: Duplex, timeoutMs: number, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; socket.destroy(); }, timeoutMs);
  const onAbort = () => socket.destroy();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    if (signal?.aborted) throw new MailError('MAIL_CANCELLED', 'Cancelled.');
    return await work();
  } catch (e) {
    if (timedOut) throw new MailError('MAIL_TIMEOUT', 'The mail server took too long to answer.');
    if (signal?.aborted) throw new MailError('MAIL_CANCELLED', 'Cancelled.');
    throw e;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    socket.on('error', () => {});
    socket.destroy();
  }
}
