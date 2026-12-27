import { randomUUID } from 'node:crypto';
import * as fsModule from 'node:fs';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Db } from '../db/index.js';
import type { ConfigManager } from '../config/index.js';
import type { ProjectManager } from '../projects/manager.js';
import { isProviderSecretName, providerSecretName, runtimeProviderKeys } from '../router/keys.js';
import { BackupError, asBackupError } from '../backup/errors.ts';
import { collectWorkspace, estimateWorkspace, writeBackup, backupFileName, resolveSections, type ExportSelection } from '../backup/export.ts';
import { buildPreview, inspectBackup } from '../backup/inspect.ts';
import { applyBackup, type ImportSummary } from '../backup/import.ts';
import { checkPassphrase, countSecrets, decryptSecrets, encryptSecrets, type SecretsPayload } from '../backup/secrets.ts';
import { ENTRY, SECTIONS, type Section } from '../backup/format.ts';
import { ZIP_LIMITS } from '../backup/zip.ts';
import type { BridgeConnection, BridgeFrameExtension } from './extensions.js';

/**
 * Workspace backup frames (docs/workspace-backup-spec.md "Architecture"). The runtime owns
 * the format, all validation and every write; Android and `pa` only move the file between
 * the owner's storage and the staging folder.
 *
 * Staging files are addressed by id, never by path, so a client cannot point an import at
 * an arbitrary file on the phone.
 */

/** Undo window for Replace (owner decision 2026-11-12: 7 days). */
export const UNDO_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Raw bytes per staging chunk (base64 grows it by 4/3; a frame stays < 1 MiB). */
export const STAGING_CHUNK_BYTES = 512 * 1024;
const STAGING_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STAGING_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const PROGRESS_EVERY_MS = 300;

export interface WorkspaceBackupDeps {
  globalDb: Db;
  projects: ProjectManager;
  config?: ConfigManager;
  dataDir: string;
  appVersion: string;
  stagingDir?: string;
  /** Runtime secrets (web search keys, MCP tokens): read and written through McpManager. */
  secrets?: { get(name: string): string | undefined; set(name: string, value: string): void; names?(): string[] };
  activeProjectId: () => string;
  /** True while an agent turn runs (Replace refuses then). */
  isBusy?: () => boolean;
  /** Called after Replace or Undo, before anything else runs: reopen the active project. */
  afterReplace?: (projectId: string) => void;
  /** After any import: schedules and lists changed. */
  afterImport?: () => void;
  /** Frame to the app's own connections only (never a gateway device). */
  sendToApp?: (type: string, payload: unknown, sensitive: boolean) => void;
  log?: (event: { level: 'info' | 'warn' | 'error'; msg: string; [k: string]: unknown }) => void;
}

interface UndoInfo { createdAt: number; expiresAt: number; bytes: number }

export class WorkspaceBackupService {
  readonly stagingDir: string;
  private readonly backupsDir: string;
  private busy: string | null = null;
  private cancel: { aborted: boolean } | null = null;

  constructor(private readonly deps: WorkspaceBackupDeps) {
    this.stagingDir = deps.stagingDir ?? process.env.BACKUP_STAGING_DIR ?? join(tmpdir(), 'pocketagents-backup');
    this.backupsDir = join(deps.dataDir, 'backups');
  }

  /** Stale staging cleanup; call once before serving frames (crash recovery runs earlier, see recoverInterruptedImports). */
  start(): void {
    try {
      mkdirSync(this.stagingDir, { recursive: true, mode: 0o700 });
      for (const name of readdirSync(this.stagingDir)) {
        const p = join(this.stagingDir, name);
        try { if (Date.now() - statSync(p).mtimeMs > STAGING_MAX_AGE_MS) rmSync(p, { recursive: true, force: true }); } catch { /* gone */ }
      }
    } catch { /* staging is created on first use */ }
    this.undoInfo(); // drops an expired undo backup
  }

  // ------------------------------------------------------------ staging

  stagingPath(id: unknown): string {
    if (typeof id !== 'string' || !STAGING_ID_RE.test(id)) throw new BackupError('INVALID_STAGING_ID', 'Unknown backup file.');
    return join(this.stagingDir, `${id}.zip`);
  }

  private existingStaging(id: unknown): string {
    const p = this.stagingPath(id);
    if (!existsSync(p) || !lstatSync(p).isFile()) throw new BackupError('STAGING_NOT_FOUND', 'The backup file is gone; pick it again.');
    return p;
  }

  /** `pa` upload: offset 0 without an id starts a new staging file. */
  putChunk(payload: { stagingId?: unknown; offset?: unknown; data?: unknown }): { stagingId: string; size: number } {
    const offset = payload.offset;
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) throw new BackupError('INVALID_OFFSET', 'offset must be a non-negative integer');
    if (typeof payload.data !== 'string') throw new BackupError('INVALID_CHUNK', 'data must be base64');
    const data = Buffer.from(payload.data, 'base64');
    if (data.length > STAGING_CHUNK_BYTES) throw new BackupError('CHUNK_TOO_LARGE', `chunks are at most ${STAGING_CHUNK_BYTES} bytes`);
    let id = payload.stagingId;
    if (id === undefined || id === null) {
      if (offset !== 0) throw new BackupError('OFFSET_MISMATCH', 'the first chunk must start at offset 0');
      id = randomUUID();
    }
    const path = this.stagingPath(id);
    mkdirSync(this.stagingDir, { recursive: true, mode: 0o700 });
    if (offset + data.length > 4 * 1024 * 1024 * 1024) throw new BackupError('ARCHIVE_TOO_LARGE', 'Backups are at most 4 GB.');
    if (freeBytes(this.stagingDir) - data.length < 256 * 1024 * 1024) throw new BackupError('DISK_FULL', 'Not enough free space on the phone.');
    const fd = openSync(path, offset === 0 ? constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW : constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.nlink > 1) throw new BackupError('NOT_A_FILE', 'The staging file is not a plain file.');
      if (st.size !== offset) throw new BackupError('OFFSET_MISMATCH', `file has ${st.size} bytes, chunk starts at ${offset}`);
      let w = 0;
      while (w < data.length) w += writeSync(fd, data, w, data.length - w, offset + w);
      return { stagingId: id as string, size: offset + data.length };
    } finally {
      closeSync(fd);
    }
  }

  /** `pa` download. */
  getChunk(payload: { stagingId?: unknown; offset?: unknown; length?: unknown }): { data: Buffer; size: number; eof: boolean } {
    const path = this.existingStaging(payload.stagingId);
    const offset = payload.offset;
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) throw new BackupError('INVALID_OFFSET', 'offset must be a non-negative integer');
    const want = Math.min(typeof payload.length === 'number' && payload.length > 0 ? payload.length : STAGING_CHUNK_BYTES, STAGING_CHUNK_BYTES);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const size = fstatSync(fd).size;
      const n = Math.max(0, Math.min(want, size - offset));
      const data = Buffer.alloc(n);
      let r = 0;
      while (r < n) { const got = readSync(fd, data, r, n - r, offset + r); if (got === 0) break; r += got; }
      return { data: data.subarray(0, r), size, eof: offset + r >= size };
    } finally {
      closeSync(fd);
    }
  }

  deleteStaging(id: unknown): void {
    rmSync(this.stagingPath(id), { force: true });
  }

  // ------------------------------------------------------------ operations

  private async exclusive<T>(name: string, fn: (signal: { aborted: boolean }) => Promise<T>): Promise<T> {
    if (this.busy) throw new BackupError('BUSY', `A backup ${this.busy} is already running.`);
    this.busy = name;
    const signal = { aborted: false };
    this.cancel = signal;
    try {
      return await fn(signal);
    } finally {
      this.busy = null;
      this.cancel = null;
    }
  }

  cancelRunning(): boolean {
    if (!this.cancel) return false;
    this.cancel.aborted = true;
    return true;
  }

  private source() {
    return { globalDb: this.deps.globalDb, projects: this.deps.projects, appVersion: this.deps.appVersion };
  }

  /** Bytes per section plus the projects and agents the owner can pick. */
  estimate(selection: ExportSelection): Record<string, unknown> {
    const all = collectWorkspace(this.source(), { ...selection, sections: [...SECTIONS] });
    const bytes = estimateWorkspace(all);
    const counts: Record<string, number> = {
      agents: all.agents.length, settings: all.settings ? Object.keys(all.settings.config).length : 0, providers: all.providers.length,
      skills: all.skills.length, mcp: all.mcp.filter((m) => !m.bundled).length, budgets: all.budgets.length, projects: all.projects.length,
      schedules: all.schedules.length, chats: [...all.chats.values()].reduce((s, l) => s + l.length, 0),
      memory: [...all.memory.values()].reduce((s, l) => s + l.length, 0), keys: this.collectSecrets(all.mcp.filter((m) => !m.bundled).map((m) => m.id)).count,
    };
    const projectBytes = new Map(all.files.map((f) => [f.projectId, { files: f.files.length, bytes: f.files.reduce((s, x) => s + x.size, 0) }]));
    return {
      bytes, counts,
      projects: all.projects.map((p) => ({ id: p.id, name: p.name, type: p.type, ...(projectBytes.get(p.id) ?? { files: 0, bytes: 0 }) })),
      agents: all.agents.map((a) => ({ id: a.id, name: a.name, projectId: a.projectId })),
      defaults: Object.fromEntries(SECTIONS.map((s) => [s, resolveSections(undefined).has(s)])),
    };
  }

  /** Provider keys (runtime memory) and runtime secrets; values never leave this object except encrypted. */
  private collectSecrets(exportedMcpIds: string[]): { payload: SecretsPayload; count: number } {
    const payload: SecretsPayload = { providers: runtimeProviderKeys(this.deps.globalDb), runtime: {} };
    const mcpIds = new Set(exportedMcpIds);
    if (this.deps.secrets) {
      // Secrets live in memory (the Keystore store owns persistence); a host=node runtime
      // with RUNTIME_KEY also has them in the table, which older callers enumerate.
      const names = this.deps.secrets.names?.()
        ?? this.deps.globalDb.query<{ name: string }>('SELECT name FROM secrets').map((row) => row.name);
      for (const name of [...new Set(names)].sort()) {
        if (isProviderSecretName(name)) continue;
        const token = /^mcp_(.+)_(?:token|oauth)$/.exec(name);
        if (token && !mcpIds.has(token[1])) continue;
        const value = this.deps.secrets.get(name);
        if (value) payload.runtime[name] = value;
      }
    }
    return { payload, count: countSecrets(payload) };
  }

  async export(selection: ExportSelection & { withKeys?: boolean; passphrase?: unknown }, onProgress?: (p: unknown) => void): Promise<Record<string, unknown>> {
    return this.exclusive('export', async (signal) => {
      const sections = resolveSections(selection.sections);
      if (selection.withKeys) sections.add('keys'); else sections.delete('keys');
      const passphrase = selection.withKeys ? checkPassphrase(selection.passphrase) : null;
      const collected = collectWorkspace(this.source(), { ...selection, sections: [...sections] });
      const stagingId = randomUUID();
      const path = this.stagingPath(stagingId);
      mkdirSync(this.stagingDir, { recursive: true, mode: 0o700 });
      let secretsMeta: { present: true; kdf: 'scrypt'; count: number } | undefined;
      let secrets: SecretsPayload | null = null;
      if (passphrase) {
        const got = this.collectSecrets(collected.mcp.filter((m) => !m.bundled).map((m) => m.id));
        secrets = got.payload;
        secretsMeta = { present: true, kdf: 'scrypt', count: got.count };
      }
      try {
        const result = await writeBackup(this.source(), collected, path, {
          signal,
          onProgress: throttle(onProgress),
          secretsMeta,
          extra: secrets && passphrase ? async (base) => [{ name: ENTRY.secrets, data: await encryptSecrets(secrets!, passphrase, base) }] : undefined,
        });
        this.deps.log?.({ level: 'info', msg: 'backup.exported', bytes: result.bytes, sections: [...sections].join(','), keys: secretsMeta?.count ?? 0 });
        return {
          stagingId, stagingPath: path, fileName: backupFileName(), bytes: result.bytes, sha256: result.sha256,
          sections: result.manifest.sections, warnings: result.warnings,
        };
      } finally {
        secrets = null;
      }
    });
  }

  async inspect(stagingId: unknown): Promise<Record<string, unknown>> {
    const path = this.existingStaging(stagingId);
    const v = await inspectBackup(path, { dataDir: this.deps.dataDir });
    try {
      const preview = buildPreview(v, this.deps);
      const { entries: _entries, ...manifest } = v.manifest;
      return { manifest, preview };
    } finally {
      v.reader.close();
    }
  }

  async apply(
    payload: {
      stagingId?: unknown; mode?: unknown; sections?: unknown; projectIds?: unknown; agentIds?: unknown; targetProjectId?: unknown;
      useBackupSettings?: unknown; passphrase?: unknown; skipKeys?: unknown; currentAppPrefs?: unknown;
    },
    onProgress?: (p: unknown) => void,
    opts: { fromPath?: string; autoBackup?: boolean; trusted?: boolean; inject?: Parameters<typeof applyBackup>[2]['inject'] } = {},
  ): Promise<{ summary: ImportSummary; keys: { providers: Record<string, string>; runtime: string[] }; undo: UndoInfo | null }> {
    return this.exclusive('import', async (signal) => {
      const mode = payload.mode === 'replace' ? 'replace' : payload.mode === undefined || payload.mode === 'merge' ? 'merge' : null;
      if (!mode) throw new BackupError('INVALID_MODE', 'mode must be merge or replace');
      const path = opts.fromPath ?? this.existingStaging(payload.stagingId);
      const sections = parseList(payload.sections, 'sections') as Section[] | undefined;
      if (sections) for (const s of sections) if (!(SECTIONS as readonly string[]).includes(s)) throw new BackupError('INVALID_SECTION', `Unknown section ${s}.`);
      if (mode === 'replace' && this.deps.isBusy?.()) throw new BackupError('RUN_ACTIVE', 'Finish or stop running agents first.');

      const v = await inspectBackup(path, { dataDir: this.deps.dataDir });
      let secrets: SecretsPayload | null = null;
      try {
        // Keys are decrypted before anything is written: a wrong passphrase changes nothing.
        const wantKeys = v.secrets !== null && payload.skipKeys !== true && (!sections || sections.includes('keys'));
        if (wantKeys) secrets = await decryptSecrets(v.secrets!, typeof payload.passphrase === 'string' ? payload.passphrase : '', v.manifest);

        let undo: UndoInfo | null = null;
        if (mode === 'replace' && opts.autoBackup !== false) {
          onProgress?.({ phase: 'backup', done: 0, total: 0 });
          undo = await this.writeUndoBackup(payload.currentAppPrefs, signal);
        }
        const summary = await applyBackup(v, {
          globalDb: this.deps.globalDb, projects: this.deps.projects, config: this.deps.config,
          activeProjectId: this.deps.activeProjectId, projectDbDir: () => this.deps.projects.projectDbDir(),
        }, {
          mode, sections, signal, inject: opts.inject, trusted: opts.trusted === true,
          projectIds: parseList(payload.projectIds, 'projectIds'), agentIds: parseList(payload.agentIds, 'agentIds'),
          targetProjectId: typeof payload.targetProjectId === 'string' ? payload.targetProjectId : undefined,
          useBackupSettings: payload.useBackupSettings === true,
          onProgress: throttle(onProgress),
        });
        if (mode === 'replace') this.deps.afterReplace?.(summary.activeProjectId);
        const keys = secrets ? this.restoreSecrets(secrets, summary, mode) : { providers: {}, runtime: [] };
        await this.finishProjects(summary);
        this.deps.afterImport?.();
        if (!opts.fromPath) this.deleteStaging(payload.stagingId);
        this.deps.log?.({ level: 'info', msg: 'backup.imported', mode, added: summary.added, keys: Object.keys(keys.providers).length + keys.runtime.length });
        return { summary, keys, undo };
      } finally {
        secrets = null;
        v.reader.close();
      }
    });
  }

  /**
   * Runtime secrets are saved here (encrypted at rest as before). Provider keys go into
   * runtime memory now and back to the app, which stores them in the Android Keystore.
   * Merge never overwrites a key that is already set.
   */
  private restoreSecrets(secrets: SecretsPayload, summary: ImportSummary, mode: 'merge' | 'replace'): { providers: Record<string, string>; runtime: string[] } {
    const providers: Record<string, string> = {};
    const runtime: string[] = [];
    const existingProviders = runtimeProviderKeys(this.deps.globalDb);
    for (const [provider, key] of Object.entries(secrets.providers)) {
      const name = providerSecretName(provider);
      if (!name) { summary.warnings.push(`A key for unknown provider ${provider.slice(0, 40)} was skipped.`); continue; }
      if (mode === 'merge' && existingProviders[provider]) { summary.skipped.push({ kind: 'key', name: provider, reason: 'a key is already set' }); continue; }
      this.deps.secrets?.set(name, key);
      providers[provider] = key;
    }
    for (const [rawName, value] of Object.entries(secrets.runtime)) {
      if (isProviderSecretName(rawName)) continue;
      let name = rawName;
      const token = /^mcp_(.+)_token$/.exec(rawName);
      if (token) {
        const mapped = summary.ids.mcp[token[1]];
        if (!mapped) continue; // its server was not imported
        name = `mcp_${mapped}_token`;
      }
      if (mode === 'merge' && this.deps.secrets?.get(name)) { summary.skipped.push({ kind: 'key', name, reason: 'already set' }); continue; }
      this.deps.secrets?.set(name, value);
      runtime.push(name);
    }
    return { providers, runtime };
  }

  /** git_repo projects: `git init`, then one commit of the restored files (history is not in v1). */
  private async finishProjects(summary: ImportSummary): Promise<void> {
    for (const p of summary.gitProjects) {
      const project = this.deps.projects.getProject(p.id);
      if (!project) continue;
      const error = await this.deps.projects.ensureRepository(project);
      if (error) { summary.warnings.push(`Project ${project.name}: git could not start (${error.slice(0, 120)}).`); continue; }
      if (!p.hasFiles) continue;
      try {
        await this.deps.projects.finishImport(p.id, { message: 'Restore files from backup' });
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        if (message !== 'GIT_NOT_CONFIGURED') summary.warnings.push(`Project ${project.name}: the restored files are not committed yet (${message.slice(0, 120)}).`);
      }
    }
  }

  private undoPaths() {
    return { zip: join(this.backupsDir, 'undo-restore.zip'), meta: join(this.backupsDir, 'undo-restore.json') };
  }

  /** Everything (no keys) to app storage before a Replace; only the last one is kept. */
  private async writeUndoBackup(currentAppPrefs: unknown, signal: { aborted: boolean }): Promise<UndoInfo> {
    mkdirSync(this.backupsDir, { recursive: true, mode: 0o700 });
    const { zip, meta } = this.undoPaths();
    const tmp = `${zip}.tmp-${randomUUID()}`;
    const appPrefs = currentAppPrefs && typeof currentAppPrefs === 'object' && !Array.isArray(currentAppPrefs) ? currentAppPrefs as Record<string, unknown> : undefined;
    const collected = collectWorkspace(this.source(), { sections: SECTIONS.filter((s) => s !== 'keys'), appPrefs });
    const result = await writeBackup(this.source(), collected, tmp, { signal });
    renameSync(tmp, zip);
    const info: UndoInfo = { createdAt: Date.now(), expiresAt: Date.now() + UNDO_WINDOW_MS, bytes: result.bytes };
    writeFileSync(meta, JSON.stringify(info), { mode: 0o600 });
    return info;
  }

  /** The Replace undo backup, while it is within its window. */
  undoInfo(): UndoInfo | null {
    const { zip, meta } = this.undoPaths();
    try {
      const info = JSON.parse(readFileSync(meta, 'utf8')) as UndoInfo;
      if (!existsSync(zip) || typeof info.expiresAt !== 'number' || Date.now() > info.expiresAt) {
        rmSync(zip, { force: true }); rmSync(meta, { force: true });
        return null;
      }
      return info;
    } catch {
      return null;
    }
  }

  async undo(onProgress?: (p: unknown) => void): Promise<{ summary: ImportSummary }> {
    if (!this.undoInfo()) throw new BackupError('NO_UNDO', 'There is no restore to undo.');
    const { zip, meta } = this.undoPaths();
    const result = await this.apply({ mode: 'replace' }, onProgress, { fromPath: zip, autoBackup: false, trusted: true });
    rmSync(zip, { force: true });
    rmSync(meta, { force: true });
    return { summary: result.summary };
  }

  status(): Record<string, unknown> {
    return { busy: this.busy, undo: this.undoInfo(), limits: { maxEntries: ZIP_LIMITS.maxEntries, maxTotalBytes: ZIP_LIMITS.maxTotalBytes } };
  }

  // ------------------------------------------------------------ frames

  readonly extension: BridgeFrameExtension = {
    handleFrame: (conn, type, payload) => {
      if (!type.startsWith('workspace.')) return false;
      void this.handle(conn, type, (payload ?? {}) as Record<string, unknown>);
      return true;
    },
  };

  private async handle(conn: BridgeConnection, type: string, p: Record<string, unknown>): Promise<void> {
    const reply = (replyType: string, body: Record<string, unknown>) => conn.send(replyType, body);
    const fail = (replyType: string, e: unknown) => {
      const err = asBackupError(e);
      if (err.code === 'INTERNAL') this.deps.log?.({ level: 'error', msg: 'backup.failed', frame: type, error: err.message.slice(0, 200) });
      reply(replyType, { ok: false, reason: err.code, message: err.message, ...(err.detail ? { detail: err.detail } : {}) });
    };
    const progress = (progressType: string) => (x: unknown) => conn.send(progressType, x);
    switch (type) {
      case 'workspace.backup.estimate': {
        try { reply('workspace.backup.estimated', { ok: true, ...this.estimate(selectionOf(p)) }); } catch (e) { fail('workspace.backup.estimated', e); }
        return;
      }
      case 'workspace.export':
      case 'workspace.export.keys': {
        try {
          const withKeys = p.withKeys === true;
          // A gateway device needs admin:secrets (the `.keys` frame) to export keys.
          if (withKeys && type === 'workspace.export' && conn.isGateway?.()) throw new BackupError('FORBIDDEN', 'Exporting keys needs the admin:secrets scope.');
          if (!withKeys && type === 'workspace.export.keys') throw new BackupError('INVALID_REQUEST', 'workspace.export.keys exports keys; set withKeys.');
          const result = await this.export({ ...selectionOf(p), withKeys, passphrase: p.passphrase }, progress('workspace.export.progress'));
          reply('workspace.exported', { ok: true, ...result });
        } catch (e) { fail('workspace.exported', e); }
        return;
      }
      case 'workspace.import.inspect': {
        try { reply('workspace.import.inspected', { ok: true, ...(await this.inspect(p.stagingId)) }); } catch (e) { fail('workspace.import.inspected', e); }
        return;
      }
      case 'workspace.import.apply':
      case 'workspace.import.apply.keys': {
        try {
          const gateway = conn.isGateway?.() === true;
          if (gateway && type === 'workspace.import.apply' && p.passphrase !== undefined) throw new BackupError('FORBIDDEN', 'Importing keys needs the admin:secrets scope.');
          const skipKeys = type === 'workspace.import.apply' && gateway ? true : p.skipKeys === true;
          const { summary, keys, undo } = await this.apply({ ...p, skipKeys }, progress('workspace.import.progress'));
          const body: Record<string, unknown> = {
            ok: true, summary: { ...summary, appPrefs: undefined }, keys: { providers: Object.keys(keys.providers), runtime: keys.runtime }, undo,
          };
          if (gateway) {
            // Plaintext keys and Android preferences go to the app only, never to a device.
            if (Object.keys(keys.providers).length) this.deps.sendToApp?.('workspace.import.providerKeys', { providerKeys: keys.providers }, true);
            if (summary.appPrefs) this.deps.sendToApp?.('workspace.import.appPrefs', { appPrefs: summary.appPrefs }, false);
            reply('workspace.import.applied', body);
          } else {
            conn.sendSensitive('workspace.import.applied', { ...body, appPrefs: summary.appPrefs, providerKeys: keys.providers });
          }
        } catch (e) { fail('workspace.import.applied', e); }
        return;
      }
      case 'workspace.backup.cancel': {
        const cancelled = this.cancelRunning();
        try { if (p.stagingId !== undefined) this.deleteStaging(p.stagingId); } catch { /* unknown id: nothing to delete */ }
        reply('workspace.backup.cancelled', { ok: true, cancelled });
        return;
      }
      case 'workspace.staging.put': {
        try { reply('workspace.staging.put', { ok: true, ...this.putChunk(p) }); } catch (e) { fail('workspace.staging.put', e); }
        return;
      }
      case 'workspace.staging.get': {
        try {
          const chunk = this.getChunk(p);
          reply('workspace.staging.get', { ok: true, stagingId: p.stagingId, data: chunk.data.toString('base64'), size: chunk.size, eof: chunk.eof });
        } catch (e) { fail('workspace.staging.get', e); }
        return;
      }
      case 'workspace.backup.status': {
        reply('workspace.backup.status', { ok: true, ...this.status() });
        return;
      }
      case 'workspace.backup.undo': {
        try {
          const { summary } = await this.undo(progress('workspace.import.progress'));
          if (summary.appPrefs) this.deps.sendToApp?.('workspace.import.appPrefs', { appPrefs: summary.appPrefs }, false);
          reply('workspace.backup.undone', { ok: true, summary: { ...summary, appPrefs: undefined }, appPrefs: conn.isGateway?.() ? undefined : summary.appPrefs });
        } catch (e) { fail('workspace.backup.undone', e); }
        return;
      }
      default:
        reply('error', { code: 3001, message: `Unknown workspace frame ${type}`, retryable: false });
    }
  }
}

function selectionOf(p: Record<string, unknown>): ExportSelection {
  const sections = p.sections === undefined ? undefined : Array.isArray(p.sections) ? parseList(p.sections, 'sections') as Section[]
    : (p.sections && typeof p.sections === 'object' ? p.sections as Record<Section, boolean> : (() => { throw new BackupError('INVALID_SECTION', 'sections must be a list'); })());
  return {
    sections,
    projectIds: parseList(p.projectIds, 'projectIds'),
    agentIds: parseList(p.agentIds, 'agentIds'),
    appPrefs: p.appPrefs && typeof p.appPrefs === 'object' && !Array.isArray(p.appPrefs) ? p.appPrefs as Record<string, unknown> : undefined,
    redo: parseList(p.redo, 'redo'),
  };
}

function parseList(v: unknown, label: string): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.length > 10_000 || v.some((x) => typeof x !== 'string' || x.length > 128)) throw new BackupError('INVALID_REQUEST', `${label} must be a list of ids`);
  return v as string[];
}

function throttle(fn?: (p: unknown) => void): ((p: { phase: string; done: number; total: number }) => void) | undefined {
  if (!fn) return undefined;
  let last = 0;
  return (p) => {
    const now = Date.now();
    if (p.phase === 'finish' || now - last >= PROGRESS_EVERY_MS) { last = now; fn(p); }
  };
}

function freeBytes(dir: string): number {
  const statfs = (fsModule as { statfsSync?: (p: string) => { bavail: number; bsize: number } }).statfsSync;
  if (typeof statfs !== 'function') return Infinity;
  try { const s = statfs(dir); return s.bavail * s.bsize; } catch { return Infinity; }
}

