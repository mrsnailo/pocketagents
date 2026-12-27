import { closeSync, constants, createReadStream, fstatSync, openSync, read, readSync, writeSync } from 'node:fs';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { createDeflateRaw, createInflateRaw, crc32 } from 'node:zlib';
import { BackupError } from './errors.ts';

/**
 * Minimal ZIP reader and writer for workspace backups (docs/workspace-backup-spec.md).
 *
 * Only what a backup needs: STORE and DEFLATE, UTF-8 names, no ZIP64, no encryption,
 * regular files only. The reader treats the archive as hostile: every limit is checked
 * from the central directory before any entry is read, and checked again while bytes
 * are decompressed (declared sizes are never trusted on their own).
 */

export const ZIP_LIMITS = {
  /** Most entries an archive may hold. */
  maxEntries: 200_000,
  /** Uncompressed bytes of one entry. */
  maxEntryBytes: 1024 * 1024 * 1024,
  /** Uncompressed bytes of the whole archive. */
  maxTotalBytes: 4 * 1024 * 1024 * 1024,
  /** Uncompressed / compressed, for entries larger than [ratioFloorBytes]. */
  maxRatio: 200,
  ratioFloorBytes: 1024 * 1024,
  /** Size of the central directory itself. */
  maxCentralDirectoryBytes: 64 * 1024 * 1024,
};

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const SIG_DESCRIPTOR = 0x08074b50;
const FLAG_ENCRYPTED = 0x0001;
const FLAG_DESCRIPTOR = 0x0008;
const FLAG_STRONG_ENCRYPTION = 0x0040;
const FLAG_UTF8 = 0x0800;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
const MAX_U32 = 0xffffffff;
const S_IFMT = 0o170000;
const S_IFREG = 0o100000;

export interface ZipEntry {
  name: string;
  method: number;
  flags: number;
  crc: number;
  compressedSize: number;
  size: number;
  localHeaderOffset: number;
  /** Set by [ZipReader.open] once the local header was checked. */
  dataOffset: number;
}

/** Path rules for every entry name (spec: Validation). */
export function checkEntryName(name: string): void {
  const bad = (why: string) => new BackupError('UNSAFE_PATH', `Unsafe path in backup (${why}): ${JSON.stringify(name.slice(0, 200))}`);
  if (name.length === 0 || name.length > 1024) throw bad('length');
  if (name.includes('\0')) throw bad('NUL');
  if (name.includes('\\')) throw bad('backslash');
  if (name.startsWith('/')) throw bad('absolute');
  if (/^[A-Za-z]:/.test(name)) throw bad('drive letter');
  for (const segment of name.split('/')) {
    if (segment === '') throw bad(name.endsWith('/') ? 'directory entry' : 'empty segment');
    if (segment === '.' || segment === '..') throw bad('dot segment');
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(segment)) throw bad('control character');
  }
}

function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.max(1980, date.getUTCFullYear());
  return {
    time: (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | Math.floor(date.getUTCSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate(),
  };
}

interface WrittenEntry {
  name: Buffer;
  method: number;
  crc: number;
  compressedSize: number;
  size: number;
  offset: number;
}

/** Result of writing one entry: uncompressed size and SHA-256 of its content. */
export interface WrittenInfo { size: number; sha256: string }

/**
 * Streams a ZIP archive into a new file. Entries are written one at a time with their
 * sizes in a trailing data descriptor, so nothing has to be held in memory.
 */
export class ZipWriter {
  private fd: number;
  private offset = 0;
  private entries: WrittenEntry[] = [];
  private names = new Set<string>();
  private closed = false;
  private readonly stamp = dosDateTime(new Date());

  constructor(readonly path: string) {
    this.fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  }

  get bytesWritten(): number { return this.offset; }

  private write(buf: Buffer): void {
    if (this.offset + buf.length > MAX_U32) throw new BackupError('ARCHIVE_TOO_LARGE', 'The backup would be larger than 4 GB. Leave out some projects or chats.');
    let done = 0;
    while (done < buf.length) done += writeSync(this.fd, buf, done, buf.length - done, this.offset + done);
    this.offset += buf.length;
  }

  private begin(name: string, method: number): { nameBuf: Buffer; offset: number } {
    checkEntryName(name);
    if (this.names.has(name)) throw new BackupError('DUPLICATE_ENTRY', `Duplicate entry ${name}`);
    this.names.add(name);
    const nameBuf = Buffer.from(name, 'utf8');
    const header = Buffer.alloc(30);
    header.writeUInt32LE(SIG_LOCAL, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(FLAG_UTF8 | FLAG_DESCRIPTOR, 6);
    header.writeUInt16LE(method, 8);
    header.writeUInt16LE(this.stamp.time, 10);
    header.writeUInt16LE(this.stamp.date, 12);
    // crc and sizes follow in the data descriptor
    header.writeUInt16LE(nameBuf.length, 26);
    header.writeUInt16LE(0, 28);
    const offset = this.offset;
    this.write(header);
    this.write(nameBuf);
    return { nameBuf, offset };
  }

  private finish(nameBuf: Buffer, offset: number, method: number, crc: number, compressedSize: number, size: number): void {
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(SIG_DESCRIPTOR, 0);
    descriptor.writeUInt32LE(crc >>> 0, 4);
    descriptor.writeUInt32LE(compressedSize, 8);
    descriptor.writeUInt32LE(size, 12);
    this.write(descriptor);
    this.entries.push({ name: nameBuf, method, crc: crc >>> 0, compressedSize, size, offset });
  }

  /** Adds an entry from an async source of chunks (DEFLATE). */
  async addStream(name: string, source: AsyncIterable<Buffer>, signal?: { aborted: boolean }): Promise<WrittenInfo> {
    const { nameBuf, offset } = this.begin(name, METHOD_DEFLATE);
    const hash = createHash('sha256');
    let crc = 0;
    let size = 0;
    let compressedSize = 0;
    const deflate = createDeflateRaw({ level: 6 });
    const drained = (async () => {
      for await (const chunk of deflate as AsyncIterable<Buffer>) {
        this.write(chunk);
        compressedSize += chunk.length;
      }
    })();
    try {
      for await (const chunk of source) {
        if (signal?.aborted) throw new BackupError('CANCELLED', 'Cancelled');
        size += chunk.length;
        if (size > ZIP_LIMITS.maxEntryBytes) throw new BackupError('ENTRY_TOO_LARGE', `${name} is larger than 1 GB`);
        crc = crc32(chunk, crc);
        hash.update(chunk);
        if (!deflate.write(chunk)) await new Promise<void>((r) => deflate.once('drain', () => r()));
      }
      deflate.end();
      await drained;
    } catch (e) {
      deflate.destroy();
      await drained.catch(() => {});
      throw e;
    }
    this.finish(nameBuf, offset, METHOD_DEFLATE, crc, compressedSize, size);
    return { size, sha256: hash.digest('hex') };
  }

  /** Adds an in-memory entry. */
  async addBuffer(name: string, data: Buffer): Promise<WrittenInfo> {
    return this.addStream(name, (async function* () { yield data; })());
  }

  /** Adds a file from disk, streamed. */
  async addFile(name: string, absPath: string, signal?: { aborted: boolean }): Promise<WrittenInfo> {
    // O_NOFOLLOW: a symlink swapped in after listing is never followed.
    const fd = openSync(absPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) throw new BackupError('NOT_A_FILE', `${name} is not a regular file`);
      const stream = createReadStream('', { fd, autoClose: false, highWaterMark: 256 * 1024 });
      return await this.addStream(name, stream as AsyncIterable<Buffer>, signal);
    } finally {
      closeSync(fd);
    }
  }

  /** Writes the central directory and closes the file. */
  close(): void {
    if (this.closed) return;
    const cdStart = this.offset;
    for (const e of this.entries) {
      const h = Buffer.alloc(46);
      h.writeUInt32LE(SIG_CENTRAL, 0);
      h.writeUInt16LE((3 << 8) | 20, 4); // made by Unix, spec 2.0
      h.writeUInt16LE(20, 6);
      h.writeUInt16LE(FLAG_UTF8 | FLAG_DESCRIPTOR, 8);
      h.writeUInt16LE(e.method, 10);
      h.writeUInt16LE(this.stamp.time, 12);
      h.writeUInt16LE(this.stamp.date, 14);
      h.writeUInt32LE(e.crc, 16);
      h.writeUInt32LE(e.compressedSize, 20);
      h.writeUInt32LE(e.size, 24);
      h.writeUInt16LE(e.name.length, 28);
      h.writeUInt32LE(((S_IFREG | 0o644) << 16) >>> 0, 38);
      h.writeUInt32LE(e.offset, 42);
      this.write(h);
      this.write(e.name);
    }
    const cdSize = this.offset - cdStart;
    const end = Buffer.alloc(22);
    end.writeUInt32LE(SIG_EOCD, 0);
    end.writeUInt16LE(this.entries.length, 8);
    end.writeUInt16LE(this.entries.length, 10);
    end.writeUInt32LE(cdSize, 12);
    end.writeUInt32LE(cdStart, 16);
    if (this.entries.length > 0xfffe) throw new BackupError('ARCHIVE_TOO_LARGE', 'Too many files for one backup (65 534 at most).');
    this.write(end);
    closeSync(this.fd);
    this.closed = true;
  }

  /** Closes the file without finishing it (the caller deletes it). */
  abort(): void {
    if (this.closed) return;
    try { closeSync(this.fd); } catch { /* already closed */ }
    this.closed = true;
  }
}

function readAt(fd: number, position: number, length: number): Buffer {
  const buf = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const n = readSync(fd, buf, done, length - done, position + done);
    if (n === 0) break;
    done += n;
  }
  if (done !== length) throw new BackupError('CORRUPT_ARCHIVE', 'The backup file is cut short.');
  return buf;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });
const readAsync = promisify(read);

/** Bytes [start, start + length) of an open file, in chunks, with positioned reads. */
async function* readRange(fd: number, start: number, length: number): AsyncGenerator<Buffer> {
  let done = 0;
  while (done < length) {
    const want = Math.min(256 * 1024, length - done);
    const buf = Buffer.alloc(want);
    const { bytesRead } = await readAsync(fd, buf, 0, want, start + done);
    if (bytesRead === 0) throw new BackupError('CORRUPT_ARCHIVE', 'The backup file is cut short.');
    done += bytesRead;
    yield bytesRead === want ? buf : buf.subarray(0, bytesRead);
  }
}

/** Opened, structurally validated archive. Entry content is checked as it is read. */
export class ZipReader {
  private constructor(private fd: number, readonly fileSize: number, readonly entries: ZipEntry[]) {}

  get totalSize(): number { return this.entries.reduce((s, e) => s + e.size, 0); }

  static open(path: string): ZipReader {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) throw new BackupError('NOT_A_FILE', 'The backup is not a regular file.');
      const entries = ZipReader.parse(fd, st.size);
      return new ZipReader(fd, st.size, entries);
    } catch (e) {
      closeSync(fd);
      throw e;
    }
  }

  private static parse(fd: number, size: number): ZipEntry[] {
    const corrupt = (why: string) => new BackupError('CORRUPT_ARCHIVE', `Not a valid backup file (${why}).`);
    if (size < 22) throw corrupt('too small');
    if (size > MAX_U32) throw new BackupError('UNSUPPORTED_ZIP64', 'Backups larger than 4 GB are not supported.');
    const tailLen = Math.min(size, 22 + 0xffff);
    const tail = readAt(fd, size - tailLen, tailLen);
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === SIG_EOCD && i + 22 + tail.readUInt16LE(i + 20) === tailLen) { eocd = i; break; }
    }
    if (eocd < 0) throw corrupt('no end of central directory');
    const eocdOffset = size - tailLen + eocd;
    if (eocd >= 20 && tail.readUInt32LE(eocd - 20) === SIG_ZIP64_LOCATOR) throw new BackupError('UNSUPPORTED_ZIP64', 'ZIP64 archives are not supported.');
    const disk = tail.readUInt16LE(eocd + 4);
    const cdDisk = tail.readUInt16LE(eocd + 6);
    const onDisk = tail.readUInt16LE(eocd + 8);
    const count = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOffset = tail.readUInt32LE(eocd + 16);
    if (disk !== 0 || cdDisk !== 0 || onDisk !== count) throw corrupt('multi-disk archive');
    if (count === 0xffff || cdSize === MAX_U32 || cdOffset === MAX_U32) throw new BackupError('UNSUPPORTED_ZIP64', 'ZIP64 archives are not supported.');
    if (count > ZIP_LIMITS.maxEntries) throw new BackupError('TOO_MANY_ENTRIES', `More than ${ZIP_LIMITS.maxEntries} entries.`);
    if (cdSize > ZIP_LIMITS.maxCentralDirectoryBytes) throw corrupt('central directory too large');
    if (cdOffset + cdSize !== eocdOffset) throw corrupt('central directory position');
    const cd = readAt(fd, cdOffset, cdSize);

    const entries: ZipEntry[] = [];
    const seen = new Set<string>();
    const seenFolded = new Set<string>();
    let total = 0;
    let p = 0;
    for (let i = 0; i < count; i++) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== SIG_CENTRAL) throw corrupt('central directory entry');
      const madeBy = cd.readUInt16LE(p + 4);
      const flags = cd.readUInt16LE(p + 8);
      const method = cd.readUInt16LE(p + 10);
      const crc = cd.readUInt32LE(p + 16);
      const compressedSize = cd.readUInt32LE(p + 20);
      const entrySize = cd.readUInt32LE(p + 24);
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      const diskStart = cd.readUInt16LE(p + 34);
      const external = cd.readUInt32LE(p + 38);
      const localHeaderOffset = cd.readUInt32LE(p + 42);
      const end = p + 46 + nameLen + extraLen + commentLen;
      if (end > cd.length) throw corrupt('central directory entry length');
      const nameBytes = cd.subarray(p + 46, p + 46 + nameLen);
      let name: string;
      try { name = utf8.decode(nameBytes); } catch { throw new BackupError('UNSAFE_PATH', 'An entry name is not valid UTF-8.'); }
      checkEntryName(name);
      // ZIP64 extra field or saturated sizes: refuse rather than guess.
      const extra = cd.subarray(p + 46 + nameLen, p + 46 + nameLen + extraLen);
      for (let x = 0; x + 4 <= extra.length;) {
        const id = extra.readUInt16LE(x);
        if (id === 0x0001) throw new BackupError('UNSUPPORTED_ZIP64', 'ZIP64 entries are not supported.');
        x += 4 + extra.readUInt16LE(x + 2);
      }
      if (compressedSize === MAX_U32 || entrySize === MAX_U32 || localHeaderOffset === MAX_U32) throw new BackupError('UNSUPPORTED_ZIP64', 'ZIP64 entries are not supported.');
      if (diskStart !== 0) throw corrupt('multi-disk entry');
      if (flags & (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTION)) throw new BackupError('ENCRYPTED_ENTRY', `${name} is encrypted inside the ZIP; backups never are.`);
      if (method !== METHOD_STORE && method !== METHOD_DEFLATE) throw new BackupError('UNSUPPORTED_METHOD', `${name} uses an unsupported compression method.`);
      // Symlinks, directories, devices, FIFOs: only regular files are accepted.
      const host = madeBy >> 8;
      if (host === 3) {
        const mode = (external >>> 16) & 0xffff;
        const type = mode & S_IFMT;
        if (type !== 0 && type !== S_IFREG) throw new BackupError('SPECIAL_FILE', `${name} is a ${type === 0o120000 ? 'symbolic link' : 'special file'}; only regular files are allowed.`);
      }
      if (external & 0x10) throw new BackupError('SPECIAL_FILE', `${name} is a directory entry.`);
      if (seen.has(name)) throw new BackupError('DUPLICATE_ENTRY', `${name} appears twice in the backup.`);
      const folded = name.normalize('NFC').toLowerCase();
      if (seenFolded.has(folded)) throw new BackupError('DUPLICATE_ENTRY', `${name} appears twice in the backup (differs only in case).`);
      seen.add(name);
      seenFolded.add(folded);
      if (entrySize > ZIP_LIMITS.maxEntryBytes) throw new BackupError('ENTRY_TOO_LARGE', `${name} is larger than 1 GB.`);
      if (method === METHOD_STORE && compressedSize !== entrySize) throw corrupt(`stored size of ${name}`);
      if (entrySize > ZIP_LIMITS.ratioFloorBytes && entrySize / Math.max(compressedSize, 1) > ZIP_LIMITS.maxRatio) {
        throw new BackupError('ZIP_BOMB', `${name} expands more than ${ZIP_LIMITS.maxRatio}×; refusing it.`);
      }
      total += entrySize;
      if (total > ZIP_LIMITS.maxTotalBytes) throw new BackupError('ARCHIVE_TOO_LARGE', 'The backup expands to more than 4 GB.');
      entries.push({ name, method, flags, crc, compressedSize, size: entrySize, localHeaderOffset, dataOffset: -1 });
      p = end;
    }
    if (p !== cd.length) throw corrupt('central directory trailing bytes');

    // Local headers: matching name, data inside the archive, no two entries sharing bytes.
    const byOffset = [...entries].sort((a, b) => a.localHeaderOffset - b.localHeaderOffset);
    let previousEnd = 0;
    for (const e of byOffset) {
      if (e.localHeaderOffset < previousEnd) throw new BackupError('OVERLAPPING_ENTRIES', 'Entries overlap inside the ZIP (a known zip bomb trick).');
      const local = readAt(fd, e.localHeaderOffset, 30);
      if (local.readUInt32LE(0) !== SIG_LOCAL) throw corrupt(`local header of ${e.name}`);
      const localFlags = local.readUInt16LE(6);
      const localMethod = local.readUInt16LE(8);
      const n = local.readUInt16LE(26);
      const x = local.readUInt16LE(28);
      const localName = readAt(fd, e.localHeaderOffset + 30, n);
      if (!localName.equals(Buffer.from(e.name, 'utf8')) || localMethod !== e.method || (localFlags & FLAG_ENCRYPTED)) throw corrupt(`local header of ${e.name} disagrees with the directory`);
      e.dataOffset = e.localHeaderOffset + 30 + n + x;
      let dataEnd = e.dataOffset + e.compressedSize;
      if (localFlags & FLAG_DESCRIPTOR) dataEnd += 12; // at least crc + sizes (signature optional)
      if (dataEnd > cdOffset) throw corrupt(`data of ${e.name} runs past the directory`);
      previousEnd = e.dataOffset + e.compressedSize;
    }
    return entries;
  }

  entry(name: string): ZipEntry | undefined {
    return this.entries.find((e) => e.name === name);
  }

  /**
   * Decompressed content of an entry, chunk by chunk. Fails when the bytes exceed the
   * declared size, fall short of it, or do not match the CRC-32.
   */
  async *read(entry: ZipEntry): AsyncGenerator<Buffer> {
    const raw = readRange(this.fd, entry.dataOffset, entry.compressedSize);
    let produced = 0;
    let crc = 0;
    const check = (chunk: Buffer) => {
      produced += chunk.length;
      if (produced > entry.size) throw new BackupError('SIZE_MISMATCH', `${entry.name} is larger than it claims (zip bomb?).`);
      crc = crc32(chunk, crc);
    };
    if (entry.method === METHOD_STORE) {
      for await (const chunk of raw as AsyncIterable<Buffer>) { check(chunk); yield chunk; }
    } else {
      const inflate = createInflateRaw();
      const feeding = (async () => {
        try {
          for await (const chunk of raw as AsyncIterable<Buffer>) {
            if (!inflate.write(chunk)) await new Promise<void>((r) => inflate.once('drain', () => r()));
          }
          inflate.end();
        } catch (e) {
          inflate.destroy(e as Error);
        }
      })();
      try {
        for await (const chunk of inflate as AsyncIterable<Buffer>) { check(chunk); yield chunk; }
      } catch (e) {
        if (e instanceof BackupError) throw e;
        throw new BackupError('CORRUPT_ARCHIVE', `${entry.name} cannot be decompressed.`);
      } finally {
        inflate.destroy();
        await raw.return(undefined);
        await feeding;
      }
    }
    if (produced !== entry.size) throw new BackupError('SIZE_MISMATCH', `${entry.name} is shorter than it claims.`);
    if ((crc >>> 0) !== entry.crc) throw new BackupError('BAD_CHECKSUM', `${entry.name} is damaged (CRC mismatch).`);
  }

  /** Whole entry in memory; refuses entries above [max] bytes. */
  async readBuffer(entry: ZipEntry, max: number): Promise<Buffer> {
    if (entry.size > max) throw new BackupError('ENTRY_TOO_LARGE', `${entry.name} is too large (${entry.size} bytes).`);
    const parts: Buffer[] = [];
    for await (const chunk of this.read(entry)) parts.push(chunk);
    return Buffer.concat(parts);
  }

  close(): void {
    try { closeSync(this.fd); } catch { /* already closed */ }
  }
}
