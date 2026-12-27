/**
 * A small IMAP4rev1 client: sign in, open one mailbox read-only, search, fetch. It never
 * changes a mailbox (EXAMINE and BODY.PEEK only) and never logs what it sends or reads.
 */
import type { Duplex } from 'node:stream';
import { MailError, WireReader, serverText } from './wire.js';

/** Largest answer buffered at once (a fetched message is capped well below this). */
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

export type ImapToken = string | Buffer | ImapToken[];

/** One response: line pieces with the literals that followed them. */
type Segment = string | Buffer;

interface Untagged {
  /** Text of the first line after "* ". */
  head: string;
  tokens: ImapToken[];
}

/** Tokens of a response: atoms and quoted strings as text, literals as bytes, lists nested. */
export function tokenize(segments: Segment[]): ImapToken[] {
  const root: ImapToken[] = [];
  const stack: ImapToken[][] = [root];
  const top = () => stack[stack.length - 1];
  for (const segment of segments) {
    if (Buffer.isBuffer(segment)) {
      top().push(segment);
      continue;
    }
    let i = 0;
    while (i < segment.length) {
      const ch = segment[i];
      if (ch === ' ') {
        i += 1;
      } else if (ch === '(') {
        const list: ImapToken[] = [];
        top().push(list);
        stack.push(list);
        i += 1;
      } else if (ch === ')') {
        if (stack.length > 1) stack.pop();
        i += 1;
      } else if (ch === '"') {
        let text = '';
        i += 1;
        while (i < segment.length && segment[i] !== '"') {
          if (segment[i] === '\\' && i + 1 < segment.length) i += 1;
          text += segment[i];
          i += 1;
        }
        i += 1;
        top().push(text);
      } else {
        // An atom; a bracketed section such as BODY[HEADER.FIELDS (FROM TO)] belongs to it.
        let text = '';
        let bracket = 0;
        while (i < segment.length) {
          const c = segment[i];
          if (c === '[') bracket += 1;
          else if (c === ']') bracket = Math.max(0, bracket - 1);
          else if (bracket === 0 && (c === ' ' || c === '(' || c === ')')) break;
          text += c;
          i += 1;
        }
        top().push(text);
      }
    }
  }
  return root;
}

/** Quote for a command, or bytes to send as a literal when quoting cannot carry it. */
function astring(value: string): string | Buffer {
  if (/^[\x20-\x7e]*$/.test(value)) return `"${value.replace(/(["\\])/g, '\\$1')}"`;
  return Buffer.from(value, 'utf8');
}

const text = (token: ImapToken | undefined): string =>
  typeof token === 'string' ? token : Buffer.isBuffer(token) ? token.toString('latin1') : '';

export interface FetchedMessage {
  uid: number;
  flags: string[];
  internalDate: string;
  size: number;
  /** The requested body section, when one was asked for. */
  body: Buffer;
}

export class ImapClient {
  private readonly reader: WireReader;
  private tagCounter = 0;
  capabilities = new Set<string>();

  constructor(private readonly socket: Duplex) {
    this.reader = new WireReader(socket, MAX_RESPONSE_BYTES);
  }

  /** Read the server greeting. */
  async greet(): Promise<void> {
    const line = await this.reader.line();
    if (!/^\* (OK|PREAUTH)/i.test(line)) throw new MailError('MAIL_SERVER_REFUSED', `The mail server refused the connection: ${serverText(line.replace(/^\* /, ''))}`);
  }

  /** One full response line with its literals. */
  private async response(): Promise<{ first: string; segments: Segment[] }> {
    const segments: Segment[] = [];
    let first: string | null = null;
    for (;;) {
      const line = await this.reader.line();
      if (first === null) first = line;
      const literal = /\{(\d+)\}$/.exec(line);
      if (!literal) {
        segments.push(line);
        return { first, segments };
      }
      segments.push(line.slice(0, literal.index));
      segments.push(await this.reader.bytes(Number(literal[1])));
    }
  }

  /**
   * Send one command and collect its untagged answers. Buffers in `parts` go as
   * synchronizing literals: the server is asked before each one is sent.
   */
  private async command(parts: Array<string | Buffer>, failCode = 'MAIL_SERVER_ERROR'): Promise<Untagged[]> {
    this.tagCounter += 1;
    const tag = `A${this.tagCounter}`;
    const untagged: Untagged[] = [];
    let line = `${tag} `;
    for (const part of parts) {
      if (typeof part === 'string') {
        line += part;
        continue;
      }
      this.socket.write(`${line}{${part.length}}\r\n`, 'latin1');
      for (;;) {
        const answer = await this.reader.line();
        if (answer.startsWith('+')) break;
        if (answer.startsWith(`${tag} `)) throw new MailError(failCode, `The mail server refused the request: ${serverText(answer.slice(tag.length + 1))}`);
      }
      this.socket.write(part);
      line = '';
    }
    this.socket.write(`${line}\r\n`, 'latin1');
    for (;;) {
      const { first, segments } = await this.response();
      if (first.startsWith('* ')) {
        segments[0] = (segments[0] as string).slice(2);
        untagged.push({ head: first.slice(2), tokens: tokenize(segments) });
      } else if (first.startsWith(`${tag} `)) {
        const rest = first.slice(tag.length + 1);
        if (/^OK\b/i.test(rest)) return untagged;
        throw new MailError(failCode, `The mail server refused the request: ${serverText(rest)}`);
      }
      // "+" continuations and other tags are not expected here; skip them.
    }
  }

  async login(user: string, password: string): Promise<void> {
    await this.command(['LOGIN ', astring(user), ' ', astring(password)], 'MAIL_SIGN_IN_FAILED');
    const answers = await this.command(['CAPABILITY']);
    for (const answer of answers) {
      if (/^CAPABILITY /i.test(answer.head)) this.capabilities = new Set(answer.head.split(' ').slice(1).map((c) => c.toUpperCase()));
    }
  }

  get isGmail(): boolean {
    return this.capabilities.has('X-GM-EXT-1');
  }

  /** The mailbox that holds every message (Gmail's "All Mail"), or INBOX. */
  async archiveMailbox(): Promise<string> {
    if (!this.isGmail) return 'INBOX';
    const answers = await this.command(['LIST "" "*"']);
    for (const answer of answers) {
      const [kind, flags, , name] = answer.tokens;
      if (text(kind).toUpperCase() !== 'LIST' || !Array.isArray(flags)) continue;
      if (flags.some((f) => text(f).toLowerCase() === '\\all')) return text(name);
    }
    return 'INBOX';
  }

  /** Open read-only. Returns the number of messages in the mailbox. */
  async examine(mailbox: string): Promise<number> {
    const answers = await this.command(['EXAMINE ', astring(mailbox)]);
    for (const answer of answers) {
      const exists = /^(\d+) EXISTS$/i.exec(answer.head);
      if (exists) return Number(exists[1]);
    }
    return 0;
  }

  /** UIDs matching the query, oldest first. An empty query matches everything. */
  async search(query: string, options: { unread?: boolean } = {}): Promise<number[]> {
    const parts: Array<string | Buffer> = ['UID SEARCH'];
    if (/[^\x00-\x7f]/.test(query)) parts.push(' CHARSET UTF-8');
    if (options.unread) parts.push(' UNSEEN');
    if (query) {
      parts.push(this.isGmail ? ' X-GM-RAW ' : ' TEXT ', astring(query));
    } else if (!options.unread) {
      parts.push(' ALL');
    }
    const answers = await this.command(parts);
    const uids: number[] = [];
    for (const answer of answers) {
      if (!/^SEARCH\b/i.test(answer.head)) continue;
      for (const n of answer.head.split(' ').slice(1)) if (/^\d+$/.test(n)) uids.push(Number(n));
    }
    return uids.sort((a, b) => a - b);
  }

  /** Fetch `section` (for example `HEADER.FIELDS (FROM SUBJECT)` or an empty string for the whole message) of each UID. */
  async fetch(uids: number[], section: string, maxBytes: number): Promise<FetchedMessage[]> {
    if (uids.length === 0) return [];
    const answers = await this.command([`UID FETCH ${uids.join(',')} (UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[${section}]<0.${maxBytes}>)`]);
    const out: FetchedMessage[] = [];
    for (const answer of answers) {
      const [, kind, data] = answer.tokens;
      if (text(kind).toUpperCase() !== 'FETCH' || !Array.isArray(data)) continue;
      const message: FetchedMessage = { uid: 0, flags: [], internalDate: '', size: 0, body: Buffer.alloc(0) };
      for (let i = 0; i + 1 < data.length; i += 2) {
        const key = text(data[i]).toUpperCase();
        const value = data[i + 1];
        if (key === 'UID') message.uid = Number(text(value));
        else if (key === 'FLAGS' && Array.isArray(value)) message.flags = value.map((f) => text(f));
        else if (key === 'INTERNALDATE') message.internalDate = text(value);
        else if (key === 'RFC822.SIZE') message.size = Number(text(value));
        else if (key.startsWith('BODY[')) message.body = Buffer.isBuffer(value) ? value : Buffer.from(text(value) === 'NIL' ? '' : text(value), 'latin1');
      }
      if (message.uid > 0) out.push(message);
    }
    return out;
  }

  async logout(): Promise<void> {
    try {
      await this.command(['LOGOUT']);
    } catch {
      /* the answer does not matter; the socket is closed next */
    }
  }
}
