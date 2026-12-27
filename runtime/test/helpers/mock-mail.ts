/**
 * Loopback IMAP and SMTP servers for the mail tests. Plain TCP: the tests hand the clients
 * a connector that opens these sockets where the app would open TLS.
 */
import * as net from 'node:net';
import type { Duplex } from 'node:stream';
import { WireReader, type MailConnector } from '../../src/mail/wire.ts';

export interface MockMessage {
  uid: number;
  raw: string;
  seen?: boolean;
}

export interface MockMailOptions {
  user: string;
  password: string;
  messages: MockMessage[];
  gmail?: boolean;
  /** SMTP offers STARTTLS on the plain port. */
  startTls?: boolean;
}

export interface MockMail {
  connector: MailConnector;
  imapHost: string;
  smtpHost: string;
  /** IMAP commands as received, with LOGIN arguments removed. */
  imapCommands: string[];
  smtpCommands: string[];
  /** Mailbox opened by the last EXAMINE. */
  mailbox: () => string | null;
  sent: Array<{ from: string; recipients: string[]; data: string }>;
  connections: () => number;
  close(): Promise<void>;
}

function listen(onSocket: (socket: net.Socket) => void): Promise<net.Server> {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      socket.on('error', () => {});
      onSocket(socket);
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

const port = (server: net.Server) => (server.address() as net.AddressInfo).port;

/** Read one IMAP command line, answering "+" for each literal, and return it with literals inlined as quoted text. */
async function imapCommand(reader: WireReader, socket: net.Socket): Promise<string> {
  let line = '';
  for (;;) {
    const part = await reader.line();
    const literal = /\{(\d+)\}$/.exec(part);
    if (!literal) return line + part;
    socket.write('+ go ahead\r\n');
    const bytes = await reader.bytes(Number(literal[1]));
    line += `${part.slice(0, literal.index)}"${bytes.toString('utf8')}"`;
  }
}

function unquote(value: string): string {
  return value.startsWith('"') ? value.slice(1, -1).replace(/\\(.)/g, '$1') : value;
}

export async function startMockMail(options: MockMailOptions): Promise<MockMail> {
  const imapCommands: string[] = [];
  const smtpCommands: string[] = [];
  const sent: MockMail['sent'] = [];
  let mailbox: string | null = null;
  let connections = 0;
  const sockets = new Set<net.Socket>();

  const imap = await listen((socket) => {
    connections += 1;
    sockets.add(socket);
    const reader = new WireReader(socket, 1024 * 1024);
    let authed = false;
    socket.write('* OK mock IMAP ready\r\n');
    void (async () => {
      for (;;) {
        const line = await imapCommand(reader, socket);
        const [tag, ...restParts] = line.split(' ');
        const rest = restParts.join(' ');
        const upper = rest.toUpperCase();
        if (upper.startsWith('LOGIN ')) {
          imapCommands.push('LOGIN');
          const args = rest.slice(6).match(/"(?:[^"\\]|\\.)*"|\S+/g) ?? [];
          authed = unquote(args[0] ?? '') === options.user && unquote(args[1] ?? '') === options.password;
          socket.write(authed ? `${tag} OK signed in\r\n` : `${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`);
          continue;
        }
        imapCommands.push(rest);
        if (upper === 'LOGOUT') {
          socket.end(`* BYE bye\r\n${tag} OK done\r\n`);
          return;
        }
        if (!authed) {
          socket.write(`${tag} NO sign in first\r\n`);
        } else if (upper === 'CAPABILITY') {
          socket.write(`* CAPABILITY IMAP4rev1${options.gmail ? ' X-GM-EXT-1' : ''}\r\n${tag} OK done\r\n`);
        } else if (upper.startsWith('LIST ')) {
          socket.write(`* LIST (\\HasNoChildren) "/" "INBOX"\r\n* LIST (\\All \\HasNoChildren) "/" "[Gmail]/All Mail"\r\n${tag} OK done\r\n`);
        } else if (upper.startsWith('EXAMINE ')) {
          mailbox = unquote(rest.slice(8));
          socket.write(`* ${options.messages.length} EXISTS\r\n${tag} OK [READ-ONLY] done\r\n`);
        } else if (upper.startsWith('UID SEARCH')) {
          const unseen = / UNSEEN\b/.test(upper);
          const query = /(?:X-GM-RAW|TEXT) (".*")$/i.exec(rest);
          const needle = query ? unquote(query[1]).toLowerCase() : '';
          const hits = options.messages
            .filter((m) => (!unseen || !m.seen) && (!needle || Buffer.from(m.raw, 'latin1').toString('utf8').toLowerCase().includes(needle)))
            .map((m) => m.uid);
          socket.write(`* SEARCH${hits.map((u) => ` ${u}`).join('')}\r\n${tag} OK done\r\n`);
        } else if (upper.startsWith('UID FETCH ')) {
          const match = /^UID FETCH ([\d,]+) \(.*BODY\.PEEK\[(.*)\]<0\.(\d+)>\)$/i.exec(rest);
          if (!match) {
            socket.write(`${tag} BAD cannot parse\r\n`);
            continue;
          }
          const uids = match[1].split(',').map(Number);
          const fields = /^HEADER\.FIELDS \((.*)\)$/i.exec(match[2]);
          let seq = 0;
          for (const message of options.messages) {
            seq += 1;
            if (!uids.includes(message.uid)) continue;
            let body = message.raw;
            if (fields) {
              const wanted = fields[1].toLowerCase().split(' ');
              const head = message.raw.split('\r\n\r\n')[0].replace(/\r\n[ \t]+/g, ' ');
              body = `${head.split('\r\n').filter((l) => wanted.includes(l.split(':')[0].toLowerCase())).join('\r\n')}\r\n\r\n`;
            }
            const bytes = Buffer.from(body, 'latin1').subarray(0, Number(match[3]));
            socket.write(`* ${seq} FETCH (UID ${message.uid} FLAGS (${message.seen ? '\\Seen' : ''}) INTERNALDATE "13-Nov-2026 10:00:00 +0000" RFC822.SIZE ${Buffer.byteLength(message.raw, 'latin1')} BODY[${match[2]}]<0> {${bytes.length}}\r\n`);
            socket.write(bytes);
            socket.write(')\r\n');
          }
          socket.write(`${tag} OK done\r\n`);
        } else {
          socket.write(`${tag} BAD unknown command\r\n`);
        }
      }
    })().catch(() => socket.destroy());
  });

  const smtp = await listen((socket) => {
    connections += 1;
    sockets.add(socket);
    const reader = new WireReader(socket, 4 * 1024 * 1024);
    let authed = false;
    let from = '';
    let recipients: string[] = [];
    socket.write('220 mock SMTP ready\r\n');
    void (async () => {
      for (;;) {
        const line = await reader.line();
        const upper = line.toUpperCase();
        smtpCommands.push(upper.startsWith('AUTH ') ? 'AUTH' : line);
        if (upper.startsWith('EHLO')) {
          socket.write(`250-mock\r\n${options.startTls ? '250-STARTTLS\r\n' : ''}250 AUTH PLAIN LOGIN\r\n`);
        } else if (upper === 'STARTTLS') {
          socket.write('220 go ahead\r\n');
        } else if (upper.startsWith('AUTH PLAIN ')) {
          const [, user, pass] = Buffer.from(line.slice(11), 'base64').toString('utf8').split('\0');
          authed = user === options.user && pass === options.password;
          socket.write(authed ? '235 2.7.0 accepted\r\n' : '535 5.7.8 Username and Password not accepted\r\n');
        } else if (!authed) {
          socket.write('530 5.7.0 Authentication required\r\n');
        } else if (upper.startsWith('MAIL FROM:')) {
          from = line.slice(10).replace(/[<>]/g, '');
          recipients = [];
          socket.write('250 ok\r\n');
        } else if (upper.startsWith('RCPT TO:')) {
          const rcpt = line.slice(8).replace(/[<>]/g, '');
          if (rcpt.startsWith('nobody@')) socket.write('550 5.1.1 No such user\r\n');
          else { recipients.push(rcpt); socket.write('250 ok\r\n'); }
        } else if (upper === 'DATA') {
          socket.write('354 end with a dot\r\n');
          const lines: string[] = [];
          for (;;) {
            const dataLine = await reader.line();
            if (dataLine === '.') break;
            lines.push(dataLine.startsWith('.') ? dataLine.slice(1) : dataLine);
          }
          sent.push({ from, recipients, data: Buffer.from(lines.join('\r\n'), 'latin1').toString('utf8') });
          socket.write('250 2.0.0 queued\r\n');
        } else if (upper === 'QUIT') {
          socket.end('221 bye\r\n');
          return;
        } else {
          socket.write('500 unknown\r\n');
        }
      }
    })().catch(() => socket.destroy());
  });

  const open = (target: net.Server) => new Promise<Duplex>((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port: port(target) });
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
  const serverFor = (host: string) => (host === 'imap.mock.test' || host === 'imap.gmail.com' ? imap : smtp);

  return {
    connector: {
      tls: (host) => open(serverFor(host)),
      plain: (host) => open(serverFor(host)),
      upgrade: async (socket) => socket,
    },
    imapHost: 'imap.mock.test',
    smtpHost: 'smtp.mock.test',
    imapCommands,
    smtpCommands,
    mailbox: () => mailbox,
    sent,
    connections: () => connections,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await Promise.all([imap, smtp].map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
    },
  };
}
