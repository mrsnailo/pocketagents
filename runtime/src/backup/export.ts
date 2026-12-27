import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from '../db/index.js';
import type { ProjectManager } from '../projects/manager.js';
import { listProjectFiles } from '../projects/files.js';
import { BackupError } from './errors.ts';
import {
  DEFAULT_SECTIONS, ENTRY, FORMAT, FORMAT_VERSION, PROJECT_ID_RE, RECORD_CHECKS, REDO_ITEMS, SECTIONS,
  chatsEntry, isPortableConfigKey, memoryEntry, projectFilesPrefix,
  type AgentRecord, type AppPrefs, type BudgetRecord, type Manifest, type McpRecord, type NoteRecord, type ProjectRecord,
  type ProviderRecord, type RedoItem, type ScheduleRecord, type Section, type SessionRecord, type SettingsRecord, type SkillRecord,
} from './format.ts';
import { ZipWriter } from './zip.ts';

/** What the runtime needs from the rest of the app to read a workspace. */
export interface BackupSource {
  globalDb: Db;
  projects: ProjectManager;
  appVersion: string;
}

export interface ExportSelection {
  /** Sections to include; defaults to [DEFAULT_SECTIONS]. */
  sections?: Partial<Record<Section, boolean>> | Section[];
  /** Only these projects (rows, files, chats, memory, schedules). */
  projectIds?: string[];
  /** Only these agents (and what hangs off them). */
  agentIds?: string[];
  /** Android preferences to store in data/app-prefs.json (appPrefs section). */
  appPrefs?: AppPrefs;
  /** Things the owner redoes by hand after a restore, reported by the app. */
  redo?: string[];
}

export function resolveSections(input: ExportSelection['sections']): Set<Section> {
  if (input === undefined) return new Set(SECTIONS.filter((s) => DEFAULT_SECTIONS[s]));
  if (Array.isArray(input)) {
    for (const s of input) if (!(SECTIONS as readonly string[]).includes(s)) throw new BackupError('INVALID_SECTION', `Unknown section ${String(s)}.`);
    return new Set(input);
  }
  const out = new Set<Section>();
  for (const [k, v] of Object.entries(input)) {
    if (!(SECTIONS as readonly string[]).includes(k)) throw new BackupError('INVALID_SECTION', `Unknown section ${k}.`);
    if (v) out.add(k as Section);
  }
  return out;
}

interface ProjectFiles { projectId: string; root: string; files: Array<{ path: string; size: number }>; truncated: boolean }

/** Everything an export writes, gathered before the first byte goes out. */
export interface CollectedWorkspace {
  sections: Set<Section>;
  agents: AgentRecord[];
  settings: SettingsRecord | null;
  providers: ProviderRecord[];
  skills: SkillRecord[];
  mcp: McpRecord[];
  budgets: BudgetRecord[];
  projects: ProjectRecord[];
  schedules: ScheduleRecord[];
  chats: Map<string, SessionRecord[]>;
  memory: Map<string, NoteRecord[]>;
  appPrefs: AppPrefs | null;
  files: ProjectFiles[];
  redo: RedoItem[];
  warnings: string[];
}

const json = (raw: string | null | undefined, fallback: unknown): unknown => {
  if (raw === null || raw === undefined) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
};
const obj = (raw: string | null | undefined): Record<string, unknown> => {
  const v = json(raw, {});
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
};
const strings = (raw: string | null | undefined): string[] => {
  const v = json(raw, []);
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
};

/** Reads the selected parts of the workspace into plain records. Writes nothing. */
export function collectWorkspace(src: BackupSource, selection: ExportSelection): CollectedWorkspace {
  const sections = resolveSections(selection.sections);
  const has = (s: Section) => sections.has(s);
  const warnings: string[] = [];
  const db = src.globalDb;
  const projectFilter = selection.projectIds ? new Set(selection.projectIds) : null;
  const agentFilter = selection.agentIds ? new Set(selection.agentIds) : null;

  const allProjects = src.projects.listProjects().filter((p) => !projectFilter || projectFilter.has(p.id));
  const exportableProjects = allProjects.filter((p) => {
    if (PROJECT_ID_RE.test(p.id)) return true;
    warnings.push(`Project ${p.name} has an id a backup cannot hold; it was left out.`);
    return false;
  });
  const projects: ProjectRecord[] = has('projects')
    ? exportableProjects.map((p) => ({ id: p.id, name: p.name, type: p.type, contextPath: p.contextPath ?? null, createdAt: p.createdAt }))
    : [];
  const projectIds = new Set(projects.map((p) => p.id));

  // Skills (latest version only).
  const skills: SkillRecord[] = [];
  if (has('skills')) {
    const rows = db.query<{ id: string; name: string; description: string; source: string; source_ref: string | null; enabled: number; created_at: number; required_tools_json: string }>(
      'SELECT id, name, description, source, source_ref, enabled, created_at, required_tools_json FROM skills ORDER BY created_at',
    );
    for (const r of rows) {
      const v = db.query<{ version: number; content_json: string; test_input: string | null; source_sha: string | null }>(
        'SELECT version, content_json, test_input, source_sha FROM skill_versions WHERE skill_id = ? ORDER BY version DESC LIMIT 1', r.id,
      )[0];
      if (!v) { warnings.push(`Skill ${r.name} has no saved version; it was left out.`); continue; }
      skills.push({
        id: r.id, name: r.name, description: r.description, source: r.source, sourceRef: r.source_ref,
        requiredTools: strings(r.required_tools_json), enabled: r.enabled === 1, createdAt: r.created_at,
        version: v.version, contentJson: v.content_json, testInput: v.test_input, sourceSha: v.source_sha,
      });
    }
  }
  const skillIds = new Set(skills.map((s) => s.id));

  // MCP servers: remote servers when the section is on; app-provided (bundled) servers are
  // references only, written whenever an exported agent uses one.
  const serverRows = db.query<{ id: string; name: string; transport: string; endpoint: string | null; enabled: number; config_json: string }>(
    'SELECT id, name, transport, endpoint, enabled, config_json FROM mcp_servers ORDER BY name',
  );
  const remote = new Map<string, McpRecord>();
  const bundled = new Map<string, McpRecord>();
  for (const r of serverRows) {
    if (r.transport === 'bundled_js') { bundled.set(r.id, { id: r.id, name: r.name, bundled: true }); continue; }
    if (!has('mcp')) continue;
    if (r.transport !== 'streamable_http' && r.transport !== 'sse') continue;
    const cfg = obj(r.config_json);
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(obj(JSON.stringify(cfg.env ?? {})))) if (typeof v === 'string') env[k] = v;
    const auth = cfg.auth === 'token' || cfg.auth === 'oauth' ? cfg.auth : 'none';
    const allowedTools = Array.isArray(cfg.allowedTools) ? cfg.allowedTools.filter((t): t is string => typeof t === 'string') : [];
    if (!r.endpoint || !r.endpoint.startsWith('https://')) { warnings.push(`MCP server ${r.name} has no https address; it was left out.`); continue; }
    remote.set(r.id, { id: r.id, name: r.name, bundled: false, transport: r.transport, endpoint: r.endpoint, enabled: r.enabled === 1, auth, allowedTools, env });
  }

  // Agents with their skill and MCP links (only links whose target is in the file).
  const agents: AgentRecord[] = [];
  const usedBundled = new Set<string>();
  if (has('agents')) {
    const rows = db.query<{ id: string; project_id: string; name: string; description: string; instructions: string; config_json: string; approval_mode: AgentRecord['approvalMode']; enabled: number; created_at: number; updated_at: number }>(
      'SELECT id, project_id, name, description, instructions, config_json, approval_mode, enabled, created_at, updated_at FROM agents ORDER BY created_at, id',
    );
    for (const r of rows) {
      if (agentFilter && !agentFilter.has(r.id)) continue;
      if (!PROJECT_ID_RE.test(r.project_id)) { warnings.push(`Agent ${r.name} belongs to a project a backup cannot hold; it was left out.`); continue; }
      const linkedSkills = db.query<{ skill_id: string }>('SELECT skill_id FROM agent_skills WHERE agent_id = ? ORDER BY skill_id', r.id)
        .map((x) => x.skill_id).filter((x) => skillIds.has(x));
      const mcp = db.query<{ server_id: string; tools_json: string }>('SELECT server_id, tools_json FROM agent_mcp WHERE agent_id = ? ORDER BY server_id', r.id)
        .filter((x) => remote.has(x.server_id) || bundled.has(x.server_id))
        .map((x) => {
          if (bundled.has(x.server_id)) usedBundled.add(x.server_id);
          return { serverId: x.server_id, tools: strings(x.tools_json) };
        });
      agents.push({
        id: r.id, projectId: r.project_id, name: r.name, description: r.description, instructions: r.instructions,
        config: obj(r.config_json), approvalMode: r.approval_mode, enabled: r.enabled === 1,
        createdAt: r.created_at, updatedAt: r.updated_at, skillIds: linkedSkills, mcp,
      });
    }
  }
  const agentIds = new Set(agents.map((a) => a.id));
  const mcp: McpRecord[] = [...remote.values(), ...[...bundled.values()].filter((b) => usedBundled.has(b.id))];

  const budgets: BudgetRecord[] = !has('budgets') ? [] : db.query<{ id: string; scope: BudgetRecord['scope']; scope_id: string; kind: BudgetRecord['kind']; limit_value: number; updated_at: number }>(
    'SELECT id, scope, scope_id, kind, limit_value, updated_at FROM budgets ORDER BY id',
  ).filter((b) => (b.scope === 'agent' ? agentIds.has(b.scope_id) : projectIds.has(b.scope_id)))
    .map((b) => ({ id: b.id, scope: b.scope, scopeId: b.scope_id, kind: b.kind, limitValue: b.limit_value, updatedAt: b.updated_at }));

  const providers: ProviderRecord[] = !has('providers') ? [] : db.query<{ id: string; name: string; base_url: string; models_json: string; free_tier: number; enabled: number; config_json: string }>(
    'SELECT id, name, base_url, models_json, free_tier, enabled, config_json FROM providers ORDER BY id',
  ).map((p) => ({ id: p.id, name: p.name, baseUrl: p.base_url, models: (json(p.models_json, []) as unknown[]) ?? [], freeTier: p.free_tier === 1, enabled: p.enabled === 1, config: obj(p.config_json) }));

  let settings: SettingsRecord | null = null;
  if (has('settings')) {
    const config: Record<string, string> = {};
    for (const r of db.query<{ key: string; value_json: string }>('SELECT key, value_json FROM app_config ORDER BY key')) {
      if (isPortableConfigKey(r.key)) config[r.key] = r.value_json;
    }
    settings = { config };
  }

  // Per-project data: schedules, chats, memory. Content of every selected project is read,
  // even when the project row itself is not exported (it then lands in a project the owner picks).
  const schedules: ScheduleRecord[] = [];
  const chats = new Map<string, SessionRecord[]>();
  const memory = new Map<string, NoteRecord[]>();
  if (has('schedules') || has('chats') || has('memory')) {
    for (const p of exportableProjects) {
      const pdb = src.projects.openProjectDb(p.id);
      if (has('schedules')) {
        for (const s of pdb.query<{ id: string; agent_id: string; cron_expr: string | null; run_at: number | null; next_run: number; enabled: number; wake_policy: string; last_run_at: number | null; last_status: string | null; created_at: number; title: string | null; prompt: string | null; notify: number;
          mode: string | null; delay_ms: number | null; notify_policy: string | null; max_runs: number | null; until_at: number | null; agent_can_end: number }>(
          'SELECT id, agent_id, cron_expr, run_at, next_run, enabled, wake_policy, last_run_at, last_status, created_at, title, prompt, notify, mode, delay_ms, notify_policy, max_runs, until_at, agent_can_end FROM schedules ORDER BY created_at, id',
        )) {
          if (!agentIds.has(s.agent_id)) continue;
          // Pre-authorisation never travels: a scoped schedule comes back as "wake and ask".
          schedules.push({
            id: s.id, projectId: p.id, agentId: s.agent_id, cronExpr: s.cron_expr, runAt: s.run_at, nextRun: s.next_run, enabled: s.enabled === 1,
            wakePolicy: s.wake_policy === 'auto_reject' ? 'auto_reject' : 'wake_and_ask', lastRunAt: s.last_run_at,
            lastStatus: s.last_status === null ? null : s.last_status.slice(0, 200), createdAt: s.created_at,
            title: s.title, prompt: s.prompt, notify: s.notify !== 0,
            ...(s.mode === 'once' || s.mode === 'recurring' || s.mode === 'continuous' ? { mode: s.mode } : {}),
            ...(s.delay_ms !== null ? { delayMs: s.delay_ms } : {}),
            ...(s.notify_policy === 'always' || s.notify_policy === 'changes' || s.notify_policy === 'never' ? { notifyPolicy: s.notify_policy } : {}),
            ...(s.max_runs !== null ? { maxRuns: s.max_runs } : {}),
            ...(s.until_at !== null ? { untilAt: s.until_at } : {}),
            ...(s.agent_can_end === 1 ? { agentCanEnd: true } : {}),
          });
        }
      }
      if (has('chats')) {
        const sessions: SessionRecord[] = [];
        for (const s of pdb.query<{ id: string; agent_id: string; title: string | null; started_at: number; ended_at: number | null; last_message_at: number | null; archived_at: number | null }>(
          'SELECT id, agent_id, title, started_at, ended_at, last_message_at, archived_at FROM sessions ORDER BY started_at, id',
        )) {
          if (!agentIds.has(s.agent_id)) continue;
          const messages = pdb.query<{ id: string; role: SessionRecord['messages'][number]['role']; content: string; blocks_json: string; tokens: number; ts: number; seq: number; reply_to: string | null; edited_at: number | null; edit_of: string | null; parent_message_id: string | null; client_message_id: string | null }>(
            'SELECT id, role, content, blocks_json, tokens, ts, seq, reply_to, edited_at, edit_of, parent_message_id, client_message_id FROM messages WHERE session_id = ? ORDER BY seq, ts, id', s.id,
          ).map((m) => ({ id: m.id, role: m.role, content: m.content, blocksJson: m.blocks_json, tokens: m.tokens, ts: m.ts, seq: m.seq, replyTo: m.reply_to, editedAt: m.edited_at, editOf: m.edit_of, parentMessageId: m.parent_message_id, clientMessageId: m.client_message_id }));
          const compactions = pdb.query<{ id: string; covers_through_seq: number; first_kept_message_id: string | null; summary: string; trigger: 'auto' | 'manual'; summarized_messages: number; created_at: number }>(
            'SELECT id, covers_through_seq, first_kept_message_id, summary, trigger, summarized_messages, created_at FROM session_compactions WHERE session_id = ? ORDER BY covers_through_seq, id', s.id,
          ).map((c) => ({ id: c.id, coversThroughSeq: c.covers_through_seq, firstKeptMessageId: c.first_kept_message_id, summary: c.summary, trigger: c.trigger, summarizedMessages: c.summarized_messages, createdAt: c.created_at }));
          sessions.push({ id: s.id, projectId: p.id, agentId: s.agent_id, title: s.title, startedAt: s.started_at, endedAt: s.ended_at, lastMessageAt: s.last_message_at, archivedAt: s.archived_at, messages, compactions });
        }
        if (sessions.length) chats.set(p.id, sessions);
      }
      if (has('memory')) {
        const notes = pdb.query<{ id: string; title: string; body: string; tags: string; source: NoteRecord['source']; superseded_by: string | null; valid_until: number | null; created_at: number; updated_at: number }>(
          'SELECT id, title, body, tags, source, superseded_by, valid_until, created_at, updated_at FROM notes ORDER BY created_at, id',
        ).map((n) => ({ id: n.id, projectId: p.id, title: n.title, body: n.body, tags: strings(n.tags), source: n.source, supersededBy: n.superseded_by, validUntil: n.valid_until, createdAt: n.created_at, updatedAt: n.updated_at }));
        if (notes.length) memory.set(p.id, notes);
      }
    }
  }

  // Working tree of each exported project (same exclusions as `pa project export`).
  const files: ProjectFiles[] = [];
  if (has('projects')) {
    for (const p of exportableProjects) {
      if (!existsSync(p.workspaceDir) || !lstatSync(p.workspaceDir).isDirectory()) continue;
      const listed = listProjectFiles(p.workspaceDir);
      if (listed.truncated) warnings.push(`Project ${p.name} has more than 20 000 files; only the first 20 000 are in the backup.`);
      files.push({ projectId: p.id, root: p.workspaceDir, files: listed.files, truncated: listed.truncated });
    }
  }

  let appPrefs: AppPrefs | null = null;
  if (has('appPrefs') && selection.appPrefs !== undefined) {
    RECORD_CHECKS.appPrefs(selection.appPrefs, 'appPrefs');
    appPrefs = selection.appPrefs;
  }

  const redo = new Set<RedoItem>();
  for (const item of selection.redo ?? []) if ((REDO_ITEMS as readonly string[]).includes(item)) redo.add(item as RedoItem);
  const accounts = json(db.query<{ value_json: string }>("SELECT value_json FROM app_config WHERE key = 'git.accounts'")[0]?.value_json, null);
  if (accounts && (Array.isArray(accounts) ? accounts.length > 0 : Object.keys(accounts as object).length > 0)) redo.add('git_sign_in');

  return { sections, agents, settings, providers, skills, mcp, budgets, projects, schedules, chats, memory, appPrefs, files, redo: [...redo], warnings };
}

const jsonl = (records: unknown[]): Buffer => Buffer.from(records.map((r) => `${JSON.stringify(r)}\n`).join(''), 'utf8');

/** Approximate bytes per section (uncompressed), for the export screen. */
export function estimateWorkspace(collected: CollectedWorkspace): Record<string, number> {
  const size = (records: unknown[]) => records.reduce<number>((s, r) => s + JSON.stringify(r).length + 1, 0);
  const out: Record<string, number> = {
    agents: size(collected.agents), settings: collected.settings ? JSON.stringify(collected.settings).length : 0,
    providers: size(collected.providers), skills: size(collected.skills), mcp: size(collected.mcp), budgets: size(collected.budgets),
    projects: size(collected.projects) + collected.files.reduce((s, f) => s + f.files.reduce((t, x) => t + x.size, 0), 0),
    schedules: size(collected.schedules),
    chats: [...collected.chats.values()].reduce((s, list) => s + size(list), 0),
    memory: [...collected.memory.values()].reduce((s, list) => s + size(list), 0),
    appPrefs: collected.appPrefs ? JSON.stringify(collected.appPrefs).length : 0,
  };
  return out;
}

export interface ExportProgress { phase: 'collect' | 'data' | 'files' | 'finish'; done: number; total: number }

export interface ExportResult {
  path: string;
  bytes: number;
  sha256: string;
  manifest: Manifest;
  warnings: string[];
}

/** Extra entries a caller adds after the data (secrets.enc, B4). */
export type ExtraEntries = (manifestWithoutEntries: Omit<Manifest, 'entries'>) => Promise<Array<{ name: string; data: Buffer }>>;

/**
 * Writes a backup to [outPath] (which must not exist). On any failure, including
 * cancellation, the partial file is deleted.
 */
export async function writeBackup(
  src: BackupSource,
  collected: CollectedWorkspace,
  outPath: string,
  opts: { signal?: { aborted: boolean }; onProgress?: (p: ExportProgress) => void; extra?: ExtraEntries; secretsMeta?: Manifest['secrets']; schema?: Manifest['schema'] } = {},
): Promise<ExportResult> {
  const signal = opts.signal ?? { aborted: false };
  const entries: Record<string, string> = {};
  const sections: Manifest['sections'] = {};
  const has = (s: Section) => collected.sections.has(s);
  mkdirSync(join(outPath, '..'), { recursive: true });
  const zip = new ZipWriter(outPath);
  try {
    const put = async (name: string, data: Buffer) => {
      if (signal.aborted) throw new BackupError('CANCELLED', 'Export cancelled.');
      const info = await zip.addBuffer(name, data);
      entries[name] = `sha256:${info.sha256}`;
    };
    const totalFiles = collected.files.reduce((s, f) => s + f.files.length, 0);
    opts.onProgress?.({ phase: 'data', done: 0, total: totalFiles });

    if (has('agents')) { await put(ENTRY.agents, jsonl(collected.agents)); sections.agents = { count: collected.agents.length }; }
    if (collected.settings) { await put(ENTRY.settings, Buffer.from(JSON.stringify(collected.settings), 'utf8')); sections.settings = { count: Object.keys(collected.settings.config).length }; }
    if (has('providers')) { await put(ENTRY.providers, jsonl(collected.providers)); sections.providers = { count: collected.providers.length }; }
    if (has('skills')) { await put(ENTRY.skills, jsonl(collected.skills)); sections.skills = { count: collected.skills.length }; }
    if (collected.mcp.length > 0 || has('mcp')) {
      await put(ENTRY.mcp, jsonl(collected.mcp));
      if (has('mcp')) sections.mcp = { count: collected.mcp.filter((m) => !m.bundled).length };
    }
    if (has('budgets')) { await put(ENTRY.budgets, jsonl(collected.budgets)); sections.budgets = { count: collected.budgets.length }; }
    if (has('projects')) {
      await put(ENTRY.projects, jsonl(collected.projects));
      sections.projects = { count: collected.projects.length, bytes: collected.files.reduce((s, f) => s + f.files.reduce((t, x) => t + x.size, 0), 0) };
    }
    if (has('schedules')) { await put(ENTRY.schedules, jsonl(collected.schedules)); sections.schedules = { count: collected.schedules.length }; }
    if (has('chats')) {
      let count = 0;
      for (const [pid, sessions] of collected.chats) { await put(chatsEntry(pid), jsonl(sessions)); count += sessions.length; }
      sections.chats = { count };
    }
    if (has('memory')) {
      let count = 0;
      for (const [pid, notes] of collected.memory) { await put(memoryEntry(pid), jsonl(notes)); count += notes.length; }
      sections.memory = { count };
    }
    if (collected.appPrefs) { await put(ENTRY.appPrefs, Buffer.from(JSON.stringify(collected.appPrefs), 'utf8')); sections.appPrefs = { count: Object.keys(collected.appPrefs).length }; }

    let done = 0;
    let lastReport = 0;
    for (const project of collected.files) {
      for (const f of project.files) {
        if (signal.aborted) throw new BackupError('CANCELLED', 'Export cancelled.');
        const name = `${projectFilesPrefix(project.projectId)}${f.path}`;
        const info = await zip.addFile(name, join(project.root, ...f.path.split('/')), signal);
        entries[name] = `sha256:${info.sha256}`;
        done++;
        if (Date.now() - lastReport > 250) { opts.onProgress?.({ phase: 'files', done, total: totalFiles }); lastReport = Date.now(); }
      }
    }

    const base: Omit<Manifest, 'entries'> = {
      format: FORMAT,
      formatVersion: FORMAT_VERSION,
      appVersion: src.appVersion,
      createdAt: new Date().toISOString(),
      schema: opts.schema ?? schemaVersions(src),
      sections,
      ...(opts.secretsMeta ? { secrets: opts.secretsMeta } : {}),
      ...(collected.redo.length ? { redo: collected.redo } : {}),
    };
    if (has('keys') && opts.secretsMeta) sections.keys = { count: opts.secretsMeta.count };
    for (const extra of (await opts.extra?.(base)) ?? []) await put(extra.name, extra.data);
    const manifest: Manifest = { ...base, entries };
    await zip.addBuffer(ENTRY.manifest, Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));
    zip.close();
    opts.onProgress?.({ phase: 'finish', done: totalFiles, total: totalFiles });
    const sha256 = await fileSha256(outPath);
    return { path: outPath, bytes: zip.bytesWritten, sha256, manifest, warnings: collected.warnings };
  } catch (e) {
    zip.abort();
    rmSync(outPath, { force: true });
    throw e;
  }
}

export function schemaVersions(src: BackupSource): Manifest['schema'] {
  const count = (db: Db) => {
    try { return db.query<{ n: number }>('SELECT COUNT(*) AS n FROM _migrations')[0]?.n ?? 0; } catch { return 0; }
  };
  const first = src.projects.listProjects()[0];
  return { global: count(src.globalDb), project: first ? count(src.projects.openProjectDb(first.id)) : 0 };
}

export async function fileSha256(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** `pocketagents-backup-YYYY-MM-DD.zip` */
export function backupFileName(now = new Date()): string {
  return `pocketagents-backup-${now.toISOString().slice(0, 10)}.zip`;
}

export const newStagingId = (): string => randomUUID();
