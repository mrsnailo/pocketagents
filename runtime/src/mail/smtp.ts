/**
 * A small SMTP submission client: TLS from the start (465) or STARTTLS (587), AUTH PLAIN,
 * one message. The password is never sent before the connection is encrypted.
 */
import type { Duplex } from 'node:stream';
import { MailError, WireReader, conversation, serverText, type MailConnector } from './wire.js';

const TIMEOUT_MS = 60_000;

export interface SmtpAccount {
  host: string;
  port: number;
  user: string;
  password: string;
}

export interface SmtpMessage {
  from: string;
  recipients: string[];
  /** RFC 5322 text with CRLF line ends. */
  data: string;
}

interface Reply {
  code: number;
  lines: string[];
}

class SmtpSession {
  private reader: WireReader;

  constructor(private socket: Duplex) {
    this.reader = new WireReader(socket, 64 * 1024);
  }

  async reply(): Promise<Reply> {
    const lines: string[] = [];
    for (;;) {
      const line = await this.reader.line();
      const match = /^(\d{3})([ -])(.*)$/.exec(line);
      if (!match) throw new MailError('MAIL_SERVER_ERROR', 'The mail server sent an answer this phone does not understand.');
      lines.push(match[3]);
      if (match[2] === ' ') return { code: Number(match[1]), lines };
    }
  }

  async send(line: string, expect: number, failCode = 'MAIL_SERVER_ERROR'): Promise<Reply> {
    this.socket.write(`${line}\r\n`, 'utf8');
    const reply = await this.reply();
    if (reply.code !== expect && !(expect === 250 && reply.code === 251)) {
      throw new MailError(failCode, `The mail server refused: ${reply.code} ${serverText(reply.lines.join(' '))}`);
    }
    return reply;
  }

  write(data: string): void {
    this.socket.write(data, 'utf8');
  }
}

async function open(connector: MailConnector, account: SmtpAccount): Promise<Duplex> {
  if (account.port === 465) return connector.tls(account.host, account.port);
  // Submission port: say hello in the clear, upgrade, and only then sign in.
  const plain = await connector.plain(account.host, account.port);
  try {
    const session = new SmtpSession(plain);
    const greeting = await session.reply();
    if (greeting.code !== 220) throw new MailError('MAIL_SERVER_REFUSED', `The mail server refused the connection: ${serverText(greeting.lines.join(' '))}`);
    const hello = await session.send('EHLO pocketagents.local', 250);
    if (!hello.lines.some((l) => /^STARTTLS\b/i.test(l))) {
      throw new MailError('MAIL_NOT_ENCRYPTED', 'This mail server does not offer an encrypted connection on that port. Use port 465.');
    }
    await session.send('STARTTLS', 220);
    plain.removeAllListeners('data');
    return await connector.upgrade(plain, account.host);
  } catch (e) {
    plain.on('error', () => {});
    plain.destroy();
    throw e;
  }
}

async function signIn(session: SmtpSession, account: SmtpAccount, greeted: boolean): Promise<void> {
  if (!greeted) {
    const greeting = await session.reply();
    if (greeting.code !== 220) throw new MailError('MAIL_SERVER_REFUSED', `The mail server refused the connection: ${serverText(greeting.lines.join(' '))}`);
  }
  await session.send('EHLO pocketagents.local', 250);
  const token = Buffer.from(`\0${account.user}\0${account.password}`, 'utf8').toString('base64');
  await session.send(`AUTH PLAIN ${token}`, 235, 'MAIL_SIGN_IN_FAILED');
}

/**
 * Sign in and, when `message` is given, send it. Without a message this only checks the
 * account.
 */
export async function smtpSubmit(
  connector: MailConnector,
  account: SmtpAccount,
  message: SmtpMessage | null,
  signal?: AbortSignal,
): Promise<void> {
  let socket: Duplex;
  try {
    socket = await open(connector, account);
  } catch (e) {
    if (e instanceof MailError) throw e;
    throw new MailError('MAIL_CONNECTION_FAILED', `Could not reach ${account.host}: ${serverText(e instanceof Error ? e.message : String(e))}`);
  }
  await conversation(socket, TIMEOUT_MS, signal, async () => {
    const session = new SmtpSession(socket);
    // After STARTTLS the server does not greet again.
    await signIn(session, account, account.port !== 465);
    if (message) {
      await session.send(`MAIL FROM:<${message.from}>`, 250);
      for (const recipient of message.recipients) await session.send(`RCPT TO:<${recipient}>`, 250, 'MAIL_RECIPIENT_REFUSED');
      await session.send('DATA', 354);
      // Dot-stuffing: a line that starts with "." would otherwise end the message.
      const body = message.data.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
      session.write(body.endsWith('\r\n') ? body : `${body}\r\n`);
      await session.send('.', 250, 'MAIL_SEND_FAILED');
    }
    try { await session.send('QUIT', 221); } catch { /* already delivered */ }
  });
}
