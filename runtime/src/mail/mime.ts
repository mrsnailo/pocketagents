/**
 * Just enough MIME to show a mail to an agent as text: headers (folded, RFC 2047 words),
 * multipart bodies, base64 and quoted-printable, and a plain reading of HTML-only mails.
 * It tolerates messages cut short by a partial fetch.
 */

const MAX_DEPTH = 8;

export interface MailAttachment {
  name: string;
  type: string;
  bytes: number;
}

export interface ParsedMail {
  headers: Map<string, string[]>;
  text: string;
  attachments: MailAttachment[];
}

function decodeBytes(bytes: Buffer, charset: string | undefined): string {
  const label = (charset ?? 'utf-8').trim().toLowerCase();
  try {
    return new TextDecoder(label === 'us-ascii' ? 'utf-8' : label).decode(bytes);
  } catch {
    // Unknown label, or a runtime without that table: latin1 keeps every byte visible.
    return bytes.toString('latin1');
  }
}

function decodeQuotedPrintable(text: string, underscoreIsSpace = false): Buffer {
  const src = (underscoreIsSpace ? text.replace(/_/g, ' ') : text).replace(/=\r?\n/g, '');
  const out: number[] = [];
  for (let i = 0; i < src.length; i += 1) {
    const hex = src[i] === '=' ? src.slice(i + 1, i + 3) : '';
    if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
      out.push(parseInt(hex, 16));
      i += 2;
    } else {
      out.push(src.charCodeAt(i) & 0xff);
    }
  }
  return Buffer.from(out);
}

/** Decode `=?charset?B|Q?…?=` words in a header value. */
export function decodeHeaderWords(value: string): string {
  return value
    // Whitespace between two encoded words is not part of the text.
    .replace(/(\?=)\s+(=\?)/g, '$1$2')
    .replace(/=\?([^?\s]+)\?([BbQq])\?([^?\s]*)\?=/g, (_all, charset: string, kind: string, data: string) => {
      const bytes = kind.toLowerCase() === 'b' ? Buffer.from(data, 'base64') : decodeQuotedPrintable(data, true);
      return decodeBytes(bytes, charset.split('*')[0]);
    });
}

/** Header block to a map of lower-case names; values unfolded and decoded. */
export function parseHeaders(block: string): Map<string, string[]> {
  const headers = new Map<string, string[]>();
  const lines = block.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/);
  for (const line of lines) {
    const at = line.indexOf(':');
    if (at <= 0) continue;
    const name = line.slice(0, at).trim().toLowerCase();
    // Raw 8-bit header bytes arrive as latin1; most senders that do this mean UTF-8.
    const raw = line.slice(at + 1).trim();
    const value = decodeHeaderWords(/[\x80-\xff]/.test(raw) ? decodeBytes(Buffer.from(raw, 'latin1'), 'utf-8') : raw);
    headers.set(name, [...(headers.get(name) ?? []), value]);
  }
  return headers;
}

export function header(headers: Map<string, string[]>, name: string): string {
  return headers.get(name)?.[0] ?? '';
}

function parameter(value: string, name: string): string | undefined {
  const match = new RegExp(`;\\s*${name}\\*?=\\s*(?:"([^"]*)"|([^;\\s]*))`, 'i').exec(value);
  if (!match) return undefined;
  const raw = match[1] ?? match[2] ?? '';
  // RFC 2231 `name*=utf-8''file%20name.pdf`
  const extended = /^([\w-]*)'[^']*'(.*)$/.exec(raw);
  if (extended) {
    try { return decodeURIComponent(extended[2]); } catch { return extended[2]; }
  }
  return decodeHeaderWords(raw);
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function htmlToText(html: string): string {
  return html
    .replace(/<(style|script|head)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|table|blockquote)>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&#(\d+);/g, (_m, n: string) => String.fromCodePoint(Math.min(Number(n), 0x10ffff)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n: string) => String.fromCodePoint(Math.min(parseInt(n, 16), 0x10ffff)))
    .replace(/&([a-z]+);/gi, (all, name: string) => ENTITIES[name.toLowerCase()] ?? all)
    .replace(/[ \t ]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

interface Collected {
  plain: string[];
  html: string[];
  attachments: MailAttachment[];
}

function splitEntity(raw: Buffer): { head: string; body: Buffer } {
  let at = raw.indexOf('\r\n\r\n');
  let gap = 4;
  const bare = raw.indexOf('\n\n');
  if (at < 0 || (bare >= 0 && bare < at)) { at = bare; gap = 2; }
  if (at < 0) return { head: raw.toString('latin1'), body: Buffer.alloc(0) };
  return { head: raw.subarray(0, at).toString('latin1'), body: raw.subarray(at + gap) };
}

function walk(raw: Buffer, depth: number, out: Collected): Map<string, string[]> {
  const { head, body } = splitEntity(raw);
  const headers = parseHeaders(head);
  const contentType = header(headers, 'content-type') || 'text/plain';
  const type = contentType.split(';')[0].trim().toLowerCase();
  const disposition = header(headers, 'content-disposition');
  const encoding = header(headers, 'content-transfer-encoding').trim().toLowerCase();

  if (type.startsWith('multipart/')) {
    const boundary = parameter(contentType, 'boundary');
    if (!boundary || depth >= MAX_DEPTH) return headers;
    const marker = Buffer.from(`--${boundary}`, 'latin1');
    let from = body.indexOf(marker);
    while (from >= 0) {
      const start = from + marker.length;
      if (body.subarray(start, start + 2).toString('latin1') === '--') break;
      const lineEnd = body.indexOf('\n', start);
      if (lineEnd < 0) break;
      const next = body.indexOf(marker, lineEnd);
      // No closing boundary: the message was cut short; take what is there.
      const part = body.subarray(lineEnd + 1, next < 0 ? body.length : next);
      walk(part, depth + 1, out);
      from = next;
    }
    return headers;
  }
  if (type === 'message/rfc822' && depth < MAX_DEPTH) {
    walk(body, depth + 1, out);
    return headers;
  }

  const decoded = encoding === 'base64'
    ? Buffer.from(body.toString('latin1').replace(/[^A-Za-z0-9+/=]/g, ''), 'base64')
    : encoding === 'quoted-printable'
      ? decodeQuotedPrintable(body.toString('latin1'))
      : body;
  const fileName = parameter(disposition, 'filename') ?? parameter(contentType, 'name');
  const isAttachment = /^\s*attachment/i.test(disposition) || (fileName !== undefined && !type.startsWith('text/'));
  if (isAttachment || !type.startsWith('text/')) {
    if (fileName !== undefined || isAttachment) out.attachments.push({ name: (fileName ?? 'attachment').slice(0, 200), type, bytes: decoded.length });
    return headers;
  }
  const text = decodeBytes(decoded, parameter(contentType, 'charset'));
  if (type === 'text/html') out.html.push(text);
  else out.plain.push(text);
  return headers;
}

/** Parse a whole (or cut short) RFC 5322 message into headers, readable text and attachment names. */
export function parseMail(raw: Buffer): ParsedMail {
  const out: Collected = { plain: [], html: [], attachments: [] };
  const headers = walk(raw, 0, out);
  const plain = out.plain.join('\n').replace(/\r\n/g, '\n').trim();
  const text = plain || htmlToText(out.html.join('\n'));
  return { headers, text, attachments: out.attachments.slice(0, 50) };
}

// ------------------------------------------------------------ writing

const ADDRESS = /^[^\s<>()[\]\\,;:"@\x00-\x1f\x7f]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z]{2,}$/;

export function isMailAddress(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 254 && ADDRESS.test(value);
}

/** A header value on one line: no CR/LF (header injection), encoded when not ASCII. */
function headerText(value: string): string {
  const clean = value.replace(/[\r\n\0]+/g, ' ').trim();
  if (/^[\x20-\x7e]*$/.test(clean)) return clean;
  // Encoded words hold at most 75 characters; 45 bytes of UTF-8 per word stays under it.
  const words: string[] = [];
  let chunk = '';
  for (const ch of clean) {
    if (Buffer.byteLength(chunk + ch, 'utf8') > 45) {
      words.push(chunk);
      chunk = '';
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`).join('\r\n ');
}

export interface OutgoingMail {
  from: string;
  to: string[];
  cc?: string[];
  subject: string;
  body: string;
  inReplyTo?: string;
  references?: string;
  messageId: string;
  date: Date;
}

const MESSAGE_ID = /^<[^\s<>]{1,240}>$/;

/** RFC 5322 text for [mail]: UTF-8 body in base64, CRLF line ends. */
export function buildMail(mail: OutgoingMail): string {
  const ids = (value: string | undefined) => (value ?? '').split(/\s+/).filter((id) => MESSAGE_ID.test(id)).slice(-20).join(' ');
  const lines = [
    `From: <${mail.from}>`,
    `To: ${mail.to.map((a) => `<${a}>`).join(', ')}`,
    ...(mail.cc?.length ? [`Cc: ${mail.cc.map((a) => `<${a}>`).join(', ')}`] : []),
    `Subject: ${headerText(mail.subject)}`,
    `Date: ${mail.date.toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: ${mail.messageId}`,
    ...(ids(mail.inReplyTo) ? [`In-Reply-To: ${ids(mail.inReplyTo)}`] : []),
    ...(ids(mail.references) ? [`References: ${ids(mail.references)}`] : []),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    ...(Buffer.from(mail.body.replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64').match(/.{1,76}/g) ?? []),
    '',
  ];
  return lines.join('\r\n');
}
