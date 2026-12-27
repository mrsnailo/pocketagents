import * as fsModule from 'node:fs';
import { closeSync, constants, existsSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, rmdirSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

/**
 * Project file transfer for `pa project import|export` (and anything else that moves
 * whole files in or out of a project workspace). Every path is relative to the project's
 * workspace root and is checked so it can never leave it: no absolute paths, no `..`,
 * nothing under `.git`, no symlinks anywhere on the way. Files move in chunks so one
 * bridge frame stays well under the gateway's 1 MiB limit.
 */

/** Raw bytes per chunk (base64 grows it by 4/3; a frame stays < 1 MiB). */
export const FILE_CHUNK_BYTES = 512 * 1024;
/** Largest single file a project import accepts. */
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
/** Upper bound on files returned by one listing. */
export const MAX_LIST_ENTRIES = 20_000;
/** One list page stays far below the gateway's 1 MiB frame limit. */
export const LIST_PAGE_ENTRIES = 500;
const LIST_PAGE_CHARS = 256 * 1024;
/** Free space a put must leave on the device. */
export const MIN_FREE_BYTES = 256 * 1024 * 1024;
const MAX_PATH_CHARS = 1024;

export class ProjectFileError extends Error {
  constructor(readonly reason: string, message: string) {
    super(message);
  }
}

/** Validates a workspace-relative path (POSIX separators) and returns its absolute form. */
export function resolveProjectPath(root: string, relPath: unknown): string {
  if (typeof relPath !== 'string' || relPath.length === 0 || relPath.length > MAX_PATH_CHARS || relPath.includes('\0')) {
    throw new ProjectFileError('INVALID_PATH', 'path must be a non-empty relative path');
  }
  if (relPath.startsWith('/') || relPath.includes('\\') || /^[A-Za-z]:/.test(relPath)) {
    throw new ProjectFileError('INVALID_PATH', 'path must be relative and use / separators');
  }
  const segments = relPath.split('/');
  for (const s of segments) {
    if (s === '' || s === '.' || s === '..') throw new ProjectFileError('INVALID_PATH', 'path may not contain empty, . or .. segments');
    if (s.toLowerCase() === '.git') throw new ProjectFileError('INVALID_PATH', 'files under .git cannot be read or written');
  }
  const realRoot = realpathSync(root);
  const abs = resolve(realRoot, ...segments);
  const rel = relative(realRoot, abs);
  if (rel === '' || rel.startsWith('..') || rel.split(sep)[0] === '..') throw new ProjectFileError('INVALID_PATH', 'path leaves the project');
  // No symlink anywhere between the root and the target (existing parts only).
  let cursor = realRoot;
  for (const s of segments) {
    cursor = join(cursor, s);
    if (!existsSync(cursor)) break;
    if (lstatSync(cursor).isSymbolicLink()) throw new ProjectFileError('INVALID_PATH', 'path goes through a symbolic link');
  }
  return abs;
}

/** Free bytes on the volume, or Infinity where statfs is unavailable (never blocks a put). */
function freeBytes(dir: string): number {
  const statfs = (fsModule as { statfsSync?: (p: string) => { bavail: number; bsize: number } }).statfsSync;
  if (typeof statfs !== 'function') return Infinity;
  try { const s = statfs(dir); return s.bavail * s.bsize; } catch { return Infinity; }
}

/**
 * Opens without following a final symlink (the path check and the open are separate steps)
 * and refuses hard-linked files, so neither can redirect a transfer to another file.
 */
function openChecked(abs: string, flags: number): number {
  const fd = openSync(abs, flags | constants.O_NOFOLLOW, 0o644);
  const st = fstatSync(fd);
  if (!st.isFile() || st.nlink > 1) {
    closeSync(fd);
    throw new ProjectFileError('NOT_A_FILE', 'path is not a plain file');
  }
  return fd;
}

/**
 * Writes one chunk. offset 0 creates or truncates the file; a later chunk must start
 * exactly at the current file size (no gaps, no rewrites in the middle).
 */
export function putFileChunk(root: string, relPath: unknown, offset: number, data: Buffer): { size: number } {
  const abs = resolveProjectPath(root, relPath);
  if (!Number.isInteger(offset) || offset < 0) throw new ProjectFileError('INVALID_OFFSET', 'offset must be a non-negative integer');
  if (data.length > FILE_CHUNK_BYTES) throw new ProjectFileError('CHUNK_TOO_LARGE', `chunks are at most ${FILE_CHUNK_BYTES} bytes`);
  if (offset + data.length > MAX_FILE_BYTES) throw new ProjectFileError('FILE_TOO_LARGE', `files are at most ${MAX_FILE_BYTES / 1024 / 1024} MB`);
  if (freeBytes(root) - data.length < MIN_FREE_BYTES) throw new ProjectFileError('DISK_FULL', 'not enough free space on the phone');
  if (existsSync(abs) && !lstatSync(abs).isFile()) throw new ProjectFileError('NOT_A_FILE', 'path exists and is not a regular file');
  if (offset === 0) {
    mkdirSync(dirname(abs), { recursive: true });
    // Re-check after creating parents: a parent may not be a symlink created meanwhile.
    resolveProjectPath(root, relPath);
  } else if (!existsSync(abs)) {
    throw new ProjectFileError('OFFSET_MISMATCH', 'the first chunk must start at offset 0');
  }
  // Never O_TRUNC at open: truncation would happen before openChecked could refuse a hard link.
  const fd = openChecked(abs, offset === 0 ? constants.O_WRONLY | constants.O_CREAT : constants.O_RDWR);
  try {
    if (offset === 0) ftruncateSync(fd, 0);
    const size = fstatSync(fd).size;
    if (offset !== 0 && size !== offset) throw new ProjectFileError('OFFSET_MISMATCH', `file has ${size} bytes, chunk starts at ${offset}`);
    let written = 0;
    while (written < data.length) written += writeSync(fd, data, written, data.length - written, offset + written);
    return { size: offset + data.length };
  } finally {
    closeSync(fd);
  }
}

/** Reads up to `length` bytes from `offset`. */
export function readFileChunk(root: string, relPath: unknown, offset: number, length: number): { data: Buffer; size: number; eof: boolean } {
  const abs = resolveProjectPath(root, relPath);
  if (!existsSync(abs) || !lstatSync(abs).isFile()) throw new ProjectFileError('NOT_FOUND', 'no such file in the project');
  if (!Number.isInteger(offset) || offset < 0) throw new ProjectFileError('INVALID_OFFSET', 'offset must be a non-negative integer');
  const want = Math.min(Number.isInteger(length) && length > 0 ? length : FILE_CHUNK_BYTES, FILE_CHUNK_BYTES);
  const fd = openChecked(abs, constants.O_RDONLY);
  try {
    const size = fstatSync(fd).size;
    const n = Math.max(0, Math.min(want, size - offset));
    const data = Buffer.alloc(n);
    let read = 0;
    while (read < n) {
      const got = readSync(fd, data, read, n - read, offset + read);
      if (got === 0) break;
      read += got;
    }
    return { data: data.subarray(0, read), size, eof: offset + read >= size };
  } finally {
    closeSync(fd);
  }
}

/**
 * Deletes one regular file (never a folder, symlink or hard-linked file) and then any
 * folders it leaves empty, up to the root.
 */
export function deleteProjectFile(root: string, relPath: unknown): void {
  const abs = resolveProjectPath(root, relPath);
  if (!existsSync(abs)) throw new ProjectFileError('NOT_FOUND', 'no such file in the project');
  const st = lstatSync(abs);
  if (!st.isFile() || st.nlink > 1) throw new ProjectFileError('NOT_A_FILE', 'path is not a plain file');
  unlinkSync(abs);
  const realRoot = realpathSync(root);
  let dir = dirname(abs);
  while (dir !== realRoot && relative(realRoot, dir) !== '' && !relative(realRoot, dir).startsWith('..')) {
    try {
      if (readdirSync(dir).length > 0) break;
      rmdirSync(dir);
    } catch {
      break;
    }
    dir = dirname(dir);
  }
}

/** Every regular file under the root (relative POSIX paths), skipping `.git` and symlinks. */
export function listProjectFiles(root: string, max = MAX_LIST_ENTRIES): { files: Array<{ path: string; size: number }>; truncated: boolean } {
  const realRoot = realpathSync(root);
  const files: Array<{ path: string; size: number }> = [];
  const stack: string[] = [''];
  while (stack.length > 0) {
    const relDir = stack.pop()!;
    const entries = readdirSync(join(realRoot, relDir), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? 1 : -1));
    for (const e of entries) {
      if (e.name === '.git') continue;
      const rel = relDir ? `${relDir}/${e.name}` : e.name;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) { stack.push(rel); continue; }
      if (!e.isFile()) continue;
      if (files.length >= max) return { files, truncated: true };
      files.push({ path: rel, size: lstatSync(join(realRoot, rel)).size });
    }
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files, truncated: false };
}

/**
 * One page of [listProjectFiles], starting at index [cursor]; [nextCursor] is null on the last page.
 * Entries also carry `mtime` (ms) for the phone's file browser.
 */
export function listProjectFilesPage(root: string, cursor: number): { files: Array<{ path: string; size: number; mtime: number }>; nextCursor: number | null; truncated: boolean; total: number } {
  const { files, truncated } = listProjectFiles(root);
  const realRoot = realpathSync(root);
  const start = Number.isInteger(cursor) && cursor > 0 ? cursor : 0;
  const page: Array<{ path: string; size: number; mtime: number }> = [];
  let chars = 0;
  for (let i = start; i < files.length && page.length < LIST_PAGE_ENTRIES && chars < LIST_PAGE_CHARS; i++) {
    let mtime = 0;
    try { mtime = Math.floor(lstatSync(join(realRoot, files[i].path)).mtimeMs); } catch { /* removed meanwhile */ }
    page.push({ ...files[i], mtime });
    chars += files[i].path.length + 48;
  }
  const next = start + page.length;
  return { files: page, nextCursor: next < files.length ? next : null, truncated, total: files.length };
}

/** The context document of a `single_file` project, capped for the prompt. */
export function readContextDocument(root: string, relPath: string, maxChars: number): { text: string; truncated: boolean } | null {
  try {
    const { data, size } = readFileChunk(root, relPath, 0, FILE_CHUNK_BYTES);
    const text = data.toString('utf8');
    const truncated = size > data.length || text.length > maxChars;
    return { text: text.slice(0, maxChars), truncated };
  } catch {
    return null;
  }
}
