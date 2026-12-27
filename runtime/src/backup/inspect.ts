import * as fsModule from 'node:fs';
import { createHash } from 'node:crypto';
import type { Db } from '../db/index.js';
import type { ProjectManager } from '../projects/manager.js';
import { canonicalModelGroup } from '../router/model-groups.js';
import { validateAgentModel } from '../router/models.ts';
import { validateModelGroupsConfig } from '../../../shared/validation/model-groups.js';
import { validateWritingAssistModel } from '../chat/writing-assist.ts';
import { BackupError } from './errors.ts';
import {
  ENTRY, LIMITS, PROJECT_ID_RE, RECORD_CHECKS, validateManifest,
  type AgentRecord, type AppPrefs, type BudgetRecord, type Manifest, type McpRecord, type NoteRecord, type ProjectRecord,
  type ProviderRecord, type ScheduleRecord, type Section, type SessionRecord, type SettingsRecord, type SkillRecord,
} from './format.ts';
import { upgradeData, type RawData, type Upgrader } from './upgrade.ts';
import { ZipReader, type ZipEntry } from './zip.ts';

/** A backup that passed every check; nothing has been written. */
export interface ValidatedBackup {
  reader: ZipReader;
  manifest: Manifest;
  agents: AgentRecord[];
  providers: ProviderRecord[];
  skills: SkillRecord[];
  mcp: McpRecord[];
  budgets: BudgetRecord[];
  projects: ProjectRecord[];
  schedules: ScheduleRecord[];
  chats: Map<string, SessionRecord[]>;
  memory: Map<string, NoteRecord[]>;
  settings: SettingsRecord | null;
  appPrefs: AppPrefs | null;
  /** Project working-tree entries, by project id, with their path inside the project. */
  files: Map<string, Array<{ entry: ZipEntry; path: string; sha256: string }>>;
  secrets: Buffer | null;
  upgradeSteps: string[];
}

export interface InspectOptions {
  /** Directory whose volume must hold the extracted backup plus a reserve. */
  dataDir?: string;
  upgraders?: Upgrader[];
}

type EntryKind =
  | { kind: 'manifest' }
  | { kind: 'jsonl'; section: 'agents' | 'providers' | 'skills' | 'mcp' | 'budgets' | 'projects' | 'schedules' }
  | { kind: 'perProject'; section: 'chats' | 'memory'; projectId: string }
  | { kind: 'json'; section: 'settings' | 'appPrefs' }
  | { kind: 'secrets' }
  | { kind: 'file'; projectId: string; path: string };

const JSONL_ENTRIES: Record<string, 'agents' | 'providers' | 'skills' | 'mcp' | 'budgets' | 'projects' | 'schedules'> = {
  [ENTRY.agents]: 'agents', [ENTRY.providers]: 'providers', [ENTRY.skills]: 'skills', [ENTRY.mcp]: 'mcp',
  [ENTRY.budgets]: 'budgets', [ENTRY.projects]: 'projects', [ENTRY.schedules]: 'schedules',
};

/** Which part of the format an entry name is; anything else rejects the file. */
export function classifyEntry(name: string): EntryKind {
  if (name === ENTRY.manifest) return { kind: 'manifest' };
  if (name in JSONL_ENTRIES) return { kind: 'jsonl', section: JSONL_ENTRIES[name] };
  if (name === ENTRY.settings) return { kind: 'json', section: 'settings' };
  if (name === ENTRY.appPrefs) return { kind: 'json', section: 'appPrefs' };
  if (name === ENTRY.secrets) return { kind: 'secrets' };
  const per = /^data\/(chats|memory)\/([^/]+)\.jsonl$/.exec(name);
  if (per && PROJECT_ID_RE.test(per[2])) return { kind: 'perProject', section: per[1] as 'chats' | 'memory', projectId: per[2] };
  const file = /^projects\/([^/]+)\/(files|history\.bundle)(?:\/(.+))?$/.exec(name);
  if (file && PROJECT_ID_RE.test(file[1])) {
    if (file[2] === 'history.bundle') throw new BackupError('UNSUPPORTED_ENTRY', 'This backup carries git history, which this app version does not import.');
    if (file[3]) {
      if (file[3].split('/').some((s) => s.toLowerCase() === '.git')) {
        throw new BackupError('GIT_ENTRY', `The backup has files under .git (${name.slice(0, 200)}); they are never imported.`);
      }
      return { kind: 'file', projectId: file[1], path: file[3] };
    }
  }
  throw new BackupError('UNKNOWN_ENTRY', `The backup has an entry this app does not know: ${name.slice(0, 200)}.`);
}

function freeBytes(dir: string): number {
  const statfs = (fsModule as { statfsSync?: (p: string) => { bavail: number; bsize: number } }).statfsSync;
  if (typeof statfs !== 'function') return Infinity;
  try { const s = statfs(dir); return s.bavail * s.bsize; } catch { return Infinity; }
}

/** Streams an entry, checking its SHA-256 against the manifest; splits JSONL lines if asked. */
async function readChecked(reader: ZipReader, entry: ZipEntry, expected: string, onLine?: (line: string, n: number) => void): Promise<string> {
  const hash = createHash('sha256');
  let pending: Buffer[] = [];
  let pendingLen = 0;
  let lineNo = 0;
  const flushLine = (buf: Buffer) => {
    lineNo++;
    if (buf.length === 0) throw new BackupError('INVALID_RECORD', `${entry.name} line ${lineNo} is empty.`);
    onLine!(buf.toString('utf8'), lineNo);
  };
  for await (const chunk of reader.read(entry)) {
    hash.update(chunk);
    if (!onLine) continue;
    let start = 0;
    for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, start)) {
      const piece = chunk.subarray(start, i);
      if (pendingLen + piece.length > LIMITS.maxLineBytes) throw new BackupError('LINE_TOO_LONG', `${entry.name} has a line over 8 MB.`);
      flushLine(pendingLen ? Buffer.concat([...pending, piece]) : piece);
      pending = [];
      pendingLen = 0;
      start = i + 1;
    }
    const rest = chunk.subarray(start);
    pendingLen += rest.length;
    if (pendingLen > LIMITS.maxLineBytes) throw new BackupError('LINE_TOO_LONG', `${entry.name} has a line over 8 MB.`);
    if (rest.length) pending.push(Buffer.from(rest));
  }
  if (onLine && pendingLen > 0) throw new BackupError('INVALID_RECORD', `${entry.name} does not end with a newline.`);
  const digest = `sha256:${hash.digest('hex')}`;
  if (digest !== expected) throw new BackupError('BAD_CHECKSUM', `${entry.name} does not match its checksum; the file is damaged or was changed.`);
  return digest;
}

function parseLine(name: string, line: string, n: number): unknown {
  try { return JSON.parse(line); } catch { throw new BackupError('INVALID_RECORD', `${name} line ${n} is not valid JSON.`); }
}

/**
 * Opens a backup and checks all of it: ZIP structure and limits, entry names, checksums,
 * record schemas and references. Returns the parsed records. Writes nothing.
 */
export async function inspectBackup(path: string, opts: InspectOptions = {}): Promise<ValidatedBackup> {
  const reader = ZipReader.open(path);
  try {
    const manifestEntry = reader.entry(ENTRY.manifest);
    if (!manifestEntry) throw new BackupError('NOT_A_BACKUP', 'This is not a PocketAgents backup (no manifest.json).');
    let manifestRaw: unknown;
    try {
      manifestRaw = JSON.parse((await reader.readBuffer(manifestEntry, LIMITS.maxSmallJsonBytes)).toString('utf8'));
    } catch (e) {
      if (e instanceof BackupError) throw e;
      throw new BackupError('NOT_A_BACKUP', 'manifest.json is not valid JSON.');
    }
    const manifest = validateManifest(manifestRaw);

    // Every entry is listed with a checksum, and every listed entry exists.
    const listed = new Set(Object.keys(manifest.entries));
    const kinds = new Map<string, EntryKind>();
    for (const e of reader.entries) {
      const kind = classifyEntry(e.name);
      kinds.set(e.name, kind);
      if (kind.kind === 'manifest') continue;
      if (!listed.has(e.name)) throw new BackupError('UNLISTED_ENTRY', `${e.name} is not listed in the manifest.`);
    }
    for (const name of listed) if (!reader.entry(name)) throw new BackupError('MISSING_ENTRY', `${name} is listed in the manifest but missing.`);
    if (listed.has(ENTRY.manifest)) throw new BackupError('INVALID_RECORD', 'The manifest lists itself.');

    if (opts.dataDir) {
      const need = reader.totalSize + LIMITS.freeSpaceReserveBytes;
      const free = freeBytes(opts.dataDir);
      if (free < need) throw new BackupError('DISK_FULL', `Not enough free space: the backup needs ${Math.ceil(need / 1048576)} MB, ${Math.floor(free / 1048576)} MB are free.`);
    }

    const raw: RawData = { single: {}, perProject: { chats: {}, memory: {} }, objects: {} };
    const files = new Map<string, Array<{ entry: ZipEntry; path: string; sha256: string }>>();
    let secrets: Buffer | null = null;
    for (const e of reader.entries) {
      const kind = kinds.get(e.name)!;
      if (kind.kind === 'manifest') continue;
      const expected = manifest.entries[e.name];
      switch (kind.kind) {
        case 'jsonl': {
          const list: unknown[] = [];
          await readChecked(reader, e, expected, (line, n) => list.push(parseLine(e.name, line, n)));
          raw.single[kind.section] = list;
          break;
        }
        case 'perProject': {
          const list: unknown[] = [];
          await readChecked(reader, e, expected, (line, n) => list.push(parseLine(e.name, line, n)));
          raw.perProject[kind.section][kind.projectId] = list;
          break;
        }
        case 'json': {
          const buf = await reader.readBuffer(e, LIMITS.maxSmallJsonBytes);
          if (`sha256:${createHash('sha256').update(buf).digest('hex')}` !== expected) throw new BackupError('BAD_CHECKSUM', `${e.name} does not match its checksum; the file is damaged or was changed.`);
          raw.objects[kind.section] = parseLine(e.name, buf.toString('utf8'), 1);
          break;
        }
        case 'secrets': {
          const buf = await reader.readBuffer(e, LIMITS.maxSecretsBytes);
          if (`sha256:${createHash('sha256').update(buf).digest('hex')}` !== expected) throw new BackupError('BAD_CHECKSUM', `${e.name} does not match its checksum; the file is damaged or was changed.`);
          secrets = buf;
          break;
        }
        case 'file': {
          await readChecked(reader, e, expected);
          const list = files.get(kind.projectId) ?? [];
          list.push({ entry: e, path: kind.path, sha256: expected });
          files.set(kind.projectId, list);
          break;
        }
      }
    }
    if (manifest.secrets && !secrets) throw new BackupError('MISSING_ENTRY', 'The manifest says the backup has keys, but secrets.enc is missing.');
    if (secrets && !manifest.secrets) throw new BackupError('UNLISTED_ENTRY', 'secrets.enc is present but not described in the manifest.');

    const { data, steps } = upgradeData(raw, manifest.formatVersion, opts.upgraders);
    const validated = validateRecords(data);
    const result: ValidatedBackup = { reader, manifest, ...validated, files, secrets, upgradeSteps: steps };
    checkFileOwners(result);
    return result;
  } catch (e) {
    reader.close();
    throw e;
  }
}

type Records = Omit<ValidatedBackup, 'reader' | 'manifest' | 'files' | 'secrets' | 'upgradeSteps'>;

/** Schema of every record, unique ids, and references that resolve inside the file. */
function validateRecords(data: RawData): Records {
  const list = <T>(section: keyof typeof RECORD_CHECKS, values: unknown[] | undefined, label: string): T[] => {
    const check = RECORD_CHECKS[section];
    (values ?? []).forEach((v, i) => check(v, `${label}[${i + 1}]`));
    return (values ?? []) as T[];
  };
  const unique = (label: string, ids: string[]) => {
    const seen = new Set<string>();
    for (const x of ids) {
      if (seen.has(x)) throw new BackupError('DUPLICATE_ID', `Backup data is not valid: ${label} id ${x} appears twice.`);
      seen.add(x);
    }
    return seen;
  };
  const dangling = (what: string, ref: string) => new BackupError('DANGLING_REFERENCE', `Backup data is not valid: ${what} points at ${ref}, which is not in the file.`);

  const agents = list<AgentRecord>('agents', data.single.agents, 'agents');
  const providers = list<ProviderRecord>('providers', data.single.providers, 'providers');
  const skills = list<SkillRecord>('skills', data.single.skills, 'skills');
  const mcp = list<McpRecord>('mcp', data.single.mcp, 'mcp-servers');
  const budgets = list<BudgetRecord>('budgets', data.single.budgets, 'budgets');
  const projects = list<ProjectRecord>('projects', data.single.projects, 'projects');
  const schedules = list<ScheduleRecord>('schedules', data.single.schedules, 'schedules');
  const settings = data.objects.settings === undefined ? null : (RECORD_CHECKS.settings(data.objects.settings, 'model-groups.json'), data.objects.settings as SettingsRecord);
  const appPrefs = data.objects.appPrefs === undefined ? null : (RECORD_CHECKS.appPrefs(data.objects.appPrefs, 'app-prefs.json'), data.objects.appPrefs as AppPrefs);

  const agentIds = unique('agent', agents.map((a) => a.id));
  unique('provider', providers.map((p) => p.id));
  unique('provider name', providers.map((p) => p.name));
  const skillIds = unique('skill', skills.map((s) => s.id));
  unique('skill name', skills.map((s) => s.name));
  const mcpIds = unique('MCP server', mcp.map((m) => m.id));
  unique('MCP server name', mcp.map((m) => m.name));
  unique('budget', budgets.map((b) => b.id));
  const projectIds = unique('project', projects.map((p) => p.id));
  unique('project name', projects.map((p) => p.name));
  unique('schedule', schedules.map((s) => s.id));

  for (const a of agents) {
    if (!canonicalModelGroup(a.config.modelGroup ?? '@fast')) throw new BackupError('INVALID_RECORD', `Backup data is not valid: agent ${a.name} has an unknown model group.`);
    if ('model' in a.config) {
      try { validateAgentModel(a.config.model); } catch { throw new BackupError('INVALID_RECORD', `Backup data is not valid: agent ${a.name} pins an unknown model.`); }
    }
    unique(`agent ${a.name} skill link`, a.skillIds);
    unique(`agent ${a.name} MCP link`, a.mcp.map((m) => m.serverId));
    for (const s of a.skillIds) if (!skillIds.has(s)) throw dangling(`agent ${a.name}`, `skill ${s}`);
    for (const m of a.mcp) if (!mcpIds.has(m.serverId)) throw dangling(`agent ${a.name}`, `MCP server ${m.serverId}`);
  }
  for (const b of budgets) {
    if (b.scope === 'agent' ? !agentIds.has(b.scopeId) : !projectIds.has(b.scopeId)) throw dangling(`budget ${b.id}`, `${b.scope} ${b.scopeId}`);
  }
  for (const s of schedules) if (!agentIds.has(s.agentId)) throw dangling(`schedule ${s.id}`, `agent ${s.agentId}`);
  if (settings) {
    for (const [key, value] of Object.entries(settings.config)) {
      try {
        if (key === 'model_groups') validateModelGroupsConfig(JSON.parse(value));
        if (key === 'assist.model') validateWritingAssistModel(JSON.parse(value));
      } catch {
        throw new BackupError('INVALID_RECORD', `Backup data is not valid: setting ${key} is not a valid value.`);
      }
    }
  }

  const chats = new Map<string, SessionRecord[]>();
  for (const [pid, values] of Object.entries(data.perProject.chats ?? {})) {
    const sessions = list<SessionRecord>('chats', values, `chats/${pid}`);
    unique(`session in chats/${pid}`, sessions.map((s) => s.id));
    unique(`message in chats/${pid}`, sessions.flatMap((s) => s.messages.map((m) => m.id)));
    for (const s of sessions) {
      if (s.projectId !== pid) throw new BackupError('INVALID_RECORD', `Backup data is not valid: session ${s.id} is filed under the wrong project.`);
      if (!agentIds.has(s.agentId)) throw dangling(`session ${s.id}`, `agent ${s.agentId}`);
      const messageIds = new Set(s.messages.map((m) => m.id));
      unique(`compaction in session ${s.id}`, s.compactions.map((c) => c.id));
      unique(`client message id in session ${s.id}`, s.messages.filter((m) => m.clientMessageId !== null).map((m) => m.clientMessageId!));
      for (const m of s.messages) {
        for (const ref of [m.replyTo, m.editOf, m.parentMessageId]) if (ref !== null && !messageIds.has(ref)) throw dangling(`message ${m.id}`, `message ${ref}`);
      }
      for (const c of s.compactions) if (c.firstKeptMessageId !== null && !messageIds.has(c.firstKeptMessageId)) throw dangling(`compaction ${c.id}`, `message ${c.firstKeptMessageId}`);
    }
    chats.set(pid, sessions);
  }
  const memory = new Map<string, NoteRecord[]>();
  for (const [pid, values] of Object.entries(data.perProject.memory ?? {})) {
    const notes = list<NoteRecord>('memory', values, `memory/${pid}`);
    const noteIds = unique(`note in memory/${pid}`, notes.map((n) => n.id));
    for (const n of notes) {
      if (n.projectId !== pid) throw new BackupError('INVALID_RECORD', `Backup data is not valid: note ${n.id} is filed under the wrong project.`);
      if (n.supersededBy !== null && !noteIds.has(n.supersededBy)) throw dangling(`note ${n.id}`, `note ${n.supersededBy}`);
    }
    memory.set(pid, notes);
  }
  return { agents, providers, skills, mcp, budgets, projects, schedules, chats, memory, settings, appPrefs };
}

/** Project files must belong to a project in the file (checked separately: needs the file map). */
export function checkFileOwners(v: ValidatedBackup): void {
  const ids = new Set(v.projects.map((p) => p.id));
  for (const pid of v.files.keys()) if (!ids.has(pid)) throw new BackupError('DANGLING_REFERENCE', `Backup data is not valid: files for project ${pid}, which is not in the file.`);
}

export interface BackupPreview {
  format: { version: number; appVersion: string; createdAt: string; upgraded: string[] };
  sections: Partial<Record<Section, { count: number; bytes?: number }>>;
  agents: Array<{ id: string; name: string; projectId: string; clash: boolean }>;
  projects: Array<{ id: string; name: string; type: string; files: number; bytes: number; clash: boolean }>;
  skills: Array<{ id: string; name: string; clash: boolean }>;
  mcp: Array<{ id: string; name: string; clash: boolean }>;
  settings: string[];
  keys: { present: boolean; count: number };
  redo: string[];
  totalBytes: number;
  warnings: Array<{ code: string; message: string }>;
}

/** What the import screen shows: counts, clashes and the trust warnings. */
export function buildPreview(v: ValidatedBackup, target: { globalDb: Db; projects: ProjectManager }): BackupPreview {
  const db = target.globalDb;
  const lower = (s: string) => s.normalize('NFC').toLocaleLowerCase();
  const agentRows = db.query<{ id: string; name: string; project_id: string }>('SELECT id, name, project_id FROM agents');
  const agentIds = new Set(agentRows.map((r) => r.id));
  const agentNames = new Set(agentRows.map((r) => lower(r.name)));
  const projectRows = target.projects.listProjects();
  const skillRows = db.query<{ id: string; name: string }>('SELECT id, name FROM skills');
  const mcpRows = db.query<{ id: string; name: string }>('SELECT id, name FROM mcp_servers');
  const warnings: BackupPreview['warnings'] = [];

  const agents = v.agents.map((a) => ({ id: a.id, name: a.name, projectId: a.projectId, clash: agentIds.has(a.id) || agentNames.has(lower(a.name)) }));
  const projects = v.projects.map((p) => {
    const list = v.files.get(p.id) ?? [];
    return { id: p.id, name: p.name, type: p.type, files: list.length, bytes: list.reduce((s, f) => s + f.entry.size, 0), clash: projectRows.some((r) => r.id === p.id || r.name === p.name) };
  });
  const skills = v.skills.map((s) => ({ id: s.id, name: s.name, clash: skillRows.some((r) => r.id === s.id || r.name === s.name) }));
  const mcp = v.mcp.filter((m) => !m.bundled).map((m) => ({ id: m.id, name: m.name, clash: mcpRows.some((r) => r.id === m.id || r.name === m.name) }));

  const clashes = [...agents, ...projects, ...skills, ...mcp].filter((x) => x.clash).length;
  if (clashes) warnings.push({ code: 'NAME_CLASH', message: `${clashes} item${clashes === 1 ? ' has' : 's have'} the same name or id as one on this phone; merge adds ${clashes === 1 ? 'it' : 'them'} with a new name like "Name (2)".` });
  if (skills.length) warnings.push({ code: 'SKILLS_DISABLED', message: `${skills.length} skill${skills.length === 1 ? '' : 's'} will arrive turned off. Review before enabling.` });
  if (mcp.length) warnings.push({ code: 'MCP_DISABLED', message: `${mcp.length} MCP server${mcp.length === 1 ? '' : 's'} will arrive turned off. Review before enabling.` });
  if (v.schedules.length) warnings.push({ code: 'SCHEDULES_PAUSED', message: `${v.schedules.length} schedule${v.schedules.length === 1 ? '' : 's'} will arrive paused.` });
  const localGlobal = (() => { try { return db.query<{ n: number }>('SELECT COUNT(*) AS n FROM _migrations')[0]?.n ?? 0; } catch { return 0; } })();
  if (v.manifest.schema.global > localGlobal) warnings.push({ code: 'NEWER_SETTINGS', message: `Made by a newer PocketAgents (${v.manifest.appVersion}); settings this version does not know are skipped.` });
  if (v.upgradeSteps.length) warnings.push({ code: 'UPGRADED', message: `Made by an older PocketAgents (${v.manifest.appVersion}); its data was upgraded.` });

  const sections: BackupPreview['sections'] = {};
  const count = (s: Section, n: number, bytes?: number) => { sections[s] = bytes === undefined ? { count: n } : { count: n, bytes }; };
  if (v.manifest.sections.agents) count('agents', v.agents.length);
  if (v.settings) count('settings', Object.keys(v.settings.config).length);
  if (v.manifest.sections.providers) count('providers', v.providers.length);
  if (v.manifest.sections.skills) count('skills', v.skills.length);
  if (v.manifest.sections.mcp) count('mcp', mcp.length);
  if (v.manifest.sections.budgets) count('budgets', v.budgets.length);
  if (v.manifest.sections.projects) count('projects', v.projects.length, projects.reduce((s, p) => s + p.bytes, 0));
  if (v.manifest.sections.schedules) count('schedules', v.schedules.length);
  if (v.manifest.sections.chats) count('chats', [...v.chats.values()].reduce((s, l) => s + l.length, 0));
  if (v.manifest.sections.memory) count('memory', [...v.memory.values()].reduce((s, l) => s + l.length, 0));
  if (v.appPrefs) count('appPrefs', Object.keys(v.appPrefs).length);
  if (v.manifest.secrets) count('keys', v.manifest.secrets.count);

  return {
    format: { version: v.manifest.formatVersion, appVersion: v.manifest.appVersion, createdAt: v.manifest.createdAt, upgraded: v.upgradeSteps },
    sections, agents, projects, skills, mcp,
    settings: v.settings ? Object.keys(v.settings.config).sort() : [],
    keys: { present: Boolean(v.manifest.secrets), count: v.manifest.secrets?.count ?? 0 },
    redo: v.manifest.redo ?? [],
    totalBytes: v.reader.totalSize,
    warnings,
  };
}
