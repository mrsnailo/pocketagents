import { BackupError } from './errors.ts';
import { checkEntryName } from './zip.ts';

/**
 * Workspace backup format, version 1 (docs/workspace-backup-spec.md "File format").
 *
 * Records are plain JSON, one per line, and every record is checked against a strict
 * schema: unknown fields, wrong types and out-of-range values reject the whole file.
 */

export const FORMAT = 'pocketagents.workspace';
export const FORMAT_VERSION = 1;

export const SECTIONS = [
  'agents', 'settings', 'providers', 'skills', 'mcp', 'budgets', 'projects',
  'schedules', 'chats', 'memory', 'appPrefs', 'keys',
] as const;
export type Section = (typeof SECTIONS)[number];

/** Sections that are on unless the owner turns them off (spec table "Default"). */
export const DEFAULT_SECTIONS: Record<Section, boolean> = {
  agents: true, settings: true, providers: true, skills: true, mcp: true, budgets: true, projects: true,
  schedules: true, chats: false, memory: false, appPrefs: true, keys: false,
};

export const ENTRY = {
  manifest: 'manifest.json',
  agents: 'data/agents.jsonl',
  settings: 'data/model-groups.json',
  providers: 'data/providers.jsonl',
  skills: 'data/skills.jsonl',
  mcp: 'data/mcp-servers.jsonl',
  budgets: 'data/budgets.jsonl',
  projects: 'data/projects.jsonl',
  schedules: 'data/schedules.jsonl',
  appPrefs: 'data/app-prefs.json',
  secrets: 'secrets.enc',
} as const;

export const chatsEntry = (projectId: string) => `data/chats/${projectId}.jsonl`;
export const memoryEntry = (projectId: string) => `data/memory/${projectId}.jsonl`;
export const projectFilesPrefix = (projectId: string) => `projects/${projectId}/files/`;

export const LIMITS = {
  /** One JSONL line. */
  maxLineBytes: 8 * 1024 * 1024,
  /** manifest.json, model-groups.json, app-prefs.json. */
  maxSmallJsonBytes: 4 * 1024 * 1024,
  /** secrets.enc. */
  maxSecretsBytes: 1024 * 1024,
  /** Space left free on the phone after an import. */
  freeSpaceReserveBytes: 256 * 1024 * 1024,
};

export const PROJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * app_config keys a backup may carry. Device-bound and safety settings (git accounts,
 * the GitHub client, default-branch push, seed markers, the gateway) never travel.
 */
const CONFIG_KEY_PATTERNS: RegExp[] = [
  /^model_groups$/,
  /^assist\.model$/,
  /^browser\.http_hosts$/,
  /^browser\.site_memory$/,
  /^tool\.[a-z0-9_-]{1,64}$/,
  /^tool\.[a-z0-9_-]{1,64}\.enabled$/,
  /^max_parallel_tasks$/,
  /^retention\.days$/,
  /^quiet_hours$/,
  /^embeddings\.provider$/,
  /^git\.clone\.maxBytes$/,
];
export function isPortableConfigKey(key: string): boolean {
  return CONFIG_KEY_PATTERNS.some((re) => re.test(key));
}

/** Things the owner redoes by hand after a restore (spec "Non-goals"). */
export const REDO_ITEMS = ['git_sign_in', 'remote_access_pairing', 'writing_assist_accessibility', 'notifications', 'battery_optimisation'] as const;
export type RedoItem = (typeof REDO_ITEMS)[number];

// ---------------------------------------------------------------- records

export interface AgentRecord {
  id: string; projectId: string; name: string; description: string; instructions: string;
  config: Record<string, unknown>; approvalMode: 'ask_first' | 'accept_edits' | 'plan_only'; enabled: boolean;
  createdAt: number; updatedAt: number; skillIds: string[]; mcp: Array<{ serverId: string; tools: string[] }>;
}
export interface ProviderRecord {
  id: string; name: string; baseUrl: string; models: unknown[]; freeTier: boolean; enabled: boolean; config: Record<string, unknown>;
}
export interface SkillRecord {
  id: string; name: string; description: string; source: string; sourceRef: string | null; requiredTools: string[];
  enabled: boolean; createdAt: number; version: number; contentJson: string; testInput: string | null; sourceSha: string | null;
}
export type McpRecord =
  | { id: string; name: string; bundled: true }
  | { id: string; name: string; bundled: false; transport: 'streamable_http' | 'sse'; endpoint: string; enabled: boolean;
      auth: 'none' | 'token' | 'oauth'; allowedTools: string[]; env: Record<string, string> };
export interface BudgetRecord {
  id: string; scope: 'project' | 'agent'; scopeId: string; kind: 'tokens_day' | 'tokens_job' | 'cost_day' | 'wall_clock_ms' | 'tokens_turn';
  limitValue: number; updatedAt: number;
}
export interface ProjectRecord {
  id: string; name: string; type: 'git_repo' | 'single_file' | 'notes_only'; contextPath: string | null; createdAt: number;
}
export interface ScheduleRecord {
  id: string; projectId: string; agentId: string; cronExpr: string | null; runAt: number | null; nextRun: number; enabled: boolean;
  wakePolicy: 'wake_and_ask' | 'auto_reject'; lastRunAt: number | null; lastStatus: string | null; createdAt: number;
  /** R4 (optional: older archives have none): the task, its name and whether runs notify. */
  title?: string | null; prompt?: string | null; notify?: boolean;
  /** R6 jobs (optional: older archives have none). */
  mode?: 'once' | 'recurring' | 'continuous'; delayMs?: number | null; notifyPolicy?: 'always' | 'changes' | 'never';
  maxRuns?: number | null; untilAt?: number | null; agentCanEnd?: boolean;
}
export interface MessageRecord {
  id: string; role: 'user' | 'assistant' | 'tool' | 'system'; content: string; blocksJson: string; tokens: number; ts: number; seq: number;
  replyTo: string | null; editedAt: number | null; editOf: string | null; parentMessageId: string | null; clientMessageId: string | null;
}
export interface CompactionRecord {
  id: string; coversThroughSeq: number; firstKeptMessageId: string | null; summary: string; trigger: 'auto' | 'manual';
  summarizedMessages: number; createdAt: number;
}
export interface SessionRecord {
  id: string; projectId: string; agentId: string; title: string | null; startedAt: number; endedAt: number | null;
  lastMessageAt: number | null; archivedAt: number | null; messages: MessageRecord[]; compactions: CompactionRecord[];
}
export interface NoteRecord {
  id: string; projectId: string; title: string; body: string; tags: string[]; source: 'agent' | 'user' | 'summary';
  supersededBy: string | null; validUntil: number | null; createdAt: number; updatedAt: number;
}
export interface SettingsRecord { config: Record<string, string> }
export type AppPrefs = Record<string, unknown>;

export interface Manifest {
  format: typeof FORMAT;
  formatVersion: number;
  appVersion: string;
  createdAt: string;
  schema: { global: number; project: number };
  sections: Partial<Record<Section, { count: number; bytes?: number }>>;
  secrets?: { present: true; kdf: 'scrypt'; count: number };
  redo?: RedoItem[];
  entries: Record<string, string>;
}

// ---------------------------------------------------------------- validation

type Check = (value: unknown, path: string) => void;

const fail = (path: string, why: string): never => {
  throw new BackupError('INVALID_RECORD', `Backup data is not valid: ${path} ${why}.`, { path });
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export const str = (max: number, min = 0): Check => (v, p) => {
  if (typeof v !== 'string') fail(p, 'must be text');
  const s = v as string;
  if (s.length < min) fail(p, 'is empty');
  if (s.length > max) fail(p, `is longer than ${max} characters`);
};
const id: Check = (v, p) => {
  str(128, 1)(v, p);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f/\\]/.test(v as string)) fail(p, 'has characters an id cannot have');
};
const projectId: Check = (v, p) => {
  if (typeof v !== 'string' || !PROJECT_ID_RE.test(v)) fail(p, 'is not a valid project id');
};
const int = (min = 0, max = Number.MAX_SAFE_INTEGER): Check => (v, p) => {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) fail(p, `must be a whole number from ${min}`);
};
const bool: Check = (v, p) => { if (typeof v !== 'boolean') fail(p, 'must be true or false'); };
const oneOf = (...values: readonly string[]): Check => (v, p) => { if (typeof v !== 'string' || !values.includes(v)) fail(p, `must be one of ${values.join(', ')}`); };
const nullable = (inner: Check): Check => (v, p) => { if (v !== null) inner(v, p); };
/** A field later versions added: it may be absent from older archives. */
const OPTIONAL = new WeakSet<Check>();
const optional = (inner: Check): Check => {
  const check: Check = (v, p) => { if (v !== undefined) inner(v, p); };
  OPTIONAL.add(check);
  return check;
};
const arrayOf = (inner: Check, max = 10_000): Check => (v, p) => {
  if (!Array.isArray(v)) fail(p, 'must be a list');
  const a = v as unknown[];
  if (a.length > max) fail(p, `has more than ${max} items`);
  a.forEach((item, i) => inner(item, `${p}[${i}]`));
};
const jsonText = (max: number): Check => (v, p) => {
  str(max)(v, p);
  try { JSON.parse(v as string); } catch { fail(p, 'is not valid JSON'); }
};
/** Any JSON object, bounded in size; its own fields are owned by the feature that reads it. */
const plainObject = (maxBytes: number): Check => (v, p) => {
  if (!isObj(v)) fail(p, 'must be an object');
  if (JSON.stringify(v).length > maxBytes) fail(p, `is larger than ${maxBytes} bytes`);
};
const relPath: Check = (v, p) => {
  if (typeof v !== 'string') fail(p, 'must be text');
  try { checkEntryName(v as string); } catch { fail(p, 'is not a safe relative path'); }
  if ((v as string).split('/').some((s) => s.toLowerCase() === '.git')) fail(p, 'points into .git');
};

function shape(spec: Record<string, Check>): Check {
  return (v, p) => {
    if (!isObj(v)) fail(p, 'must be an object');
    const o = v as Record<string, unknown>;
    for (const key of Object.keys(o)) if (!(key in spec)) fail(`${p}.${key}`, 'is not a known field');
    for (const [key, check] of Object.entries(spec)) {
      if (!(key in o)) {
        if (OPTIONAL.has(check)) continue;
        fail(`${p}.${key}`, 'is missing');
      }
      check(o[key], `${p}.${key}`);
    }
  };
}

const agentShape = shape({
  id: id, projectId: projectId, name: str(40, 1), description: str(200), instructions: str(20_000),
  config: plainObject(64 * 1024), approvalMode: oneOf('ask_first', 'accept_edits', 'plan_only'), enabled: bool,
  createdAt: int(), updatedAt: int(), skillIds: arrayOf(id, 1000),
  mcp: arrayOf(shape({ serverId: id, tools: arrayOf(str(200, 1), 1000) }), 1000),
});
const providerShape = shape({
  id: id, name: str(200, 1), baseUrl: str(2048), models: arrayOf(() => {}, 5000), freeTier: bool, enabled: bool, config: plainObject(64 * 1024),
});
const skillShape = shape({
  id: id, name: str(128, 1), description: str(4000), source: str(2048), sourceRef: nullable(str(512)), requiredTools: arrayOf(str(200, 1), 500),
  enabled: bool, createdAt: int(), version: int(1), contentJson: jsonText(LIMITS.maxLineBytes), testInput: nullable(str(100_000)), sourceSha: nullable(str(128)),
});
const mcpBundledShape = shape({ id: id, name: str(80, 1), bundled: (v, p) => { if (v !== true) fail(p, 'must be true'); } });
const mcpRemoteShape = shape({
  id: id, name: str(80, 1), bundled: (v, p) => { if (v !== false) fail(p, 'must be false'); },
  transport: oneOf('streamable_http', 'sse'),
  endpoint: (v, p) => {
    str(2048, 1)(v, p);
    let u: URL | undefined;
    try { u = new URL(v as string); } catch { fail(p, 'is not a URL'); }
    if (u!.protocol !== 'https:') fail(p, 'must be an https URL');
  },
  enabled: bool, auth: oneOf('none', 'token', 'oauth'), allowedTools: arrayOf(str(200, 1), 1000),
  env: (v, p) => {
    if (!isObj(v)) fail(p, 'must be an object');
    const entries = Object.entries(v as Record<string, unknown>);
    if (entries.length > 100) fail(p, 'has too many variables');
    for (const [k, value] of entries) {
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(k)) fail(`${p}.${k}`, 'is not a valid variable name');
      str(4096)(value, `${p}.${k}`);
    }
  },
});
const mcpShape: Check = (v, p) => (isObj(v) && v.bundled === true ? mcpBundledShape : mcpRemoteShape)(v, p);
const budgetShape = shape({
  id: id, scope: oneOf('project', 'agent'), scopeId: id, kind: oneOf('tokens_day', 'tokens_job', 'cost_day', 'wall_clock_ms', 'tokens_turn'),
  limitValue: int(), updatedAt: int(),
});
const projectShape = shape({
  id: projectId, name: str(200, 1), type: oneOf('git_repo', 'single_file', 'notes_only'), contextPath: nullable(relPath), createdAt: int(),
});
const scheduleShape = shape({
  id: id, projectId: projectId, agentId: id, cronExpr: nullable(str(200, 1)), runAt: nullable(int()), nextRun: int(), enabled: bool,
  wakePolicy: oneOf('wake_and_ask', 'auto_reject'), lastRunAt: nullable(int()), lastStatus: nullable(str(200)), createdAt: int(),
  title: optional(nullable(str(80))), prompt: optional(nullable(str(4_000))), notify: optional(bool),
  mode: optional(oneOf('once', 'recurring', 'continuous')), delayMs: optional(nullable(int())), notifyPolicy: optional(oneOf('always', 'changes', 'never')),
  maxRuns: optional(nullable(int())), untilAt: optional(nullable(int())), agentCanEnd: optional(bool),
});
const messageShape = shape({
  id: id, role: oneOf('user', 'assistant', 'tool', 'system'), content: str(LIMITS.maxLineBytes), blocksJson: jsonText(LIMITS.maxLineBytes),
  tokens: int(), ts: int(), seq: int(), replyTo: nullable(id), editedAt: nullable(int()), editOf: nullable(id),
  parentMessageId: nullable(id), clientMessageId: nullable(str(128, 1)),
});
const compactionShape = shape({
  id: id, coversThroughSeq: int(), firstKeptMessageId: nullable(id), summary: str(LIMITS.maxLineBytes), trigger: oneOf('auto', 'manual'),
  summarizedMessages: int(), createdAt: int(),
});
const sessionShape = shape({
  id: id, projectId: projectId, agentId: id, title: nullable(str(1000)), startedAt: int(), endedAt: nullable(int()),
  lastMessageAt: nullable(int()), archivedAt: nullable(int()), messages: arrayOf(messageShape, 1_000_000), compactions: arrayOf(compactionShape, 10_000),
});
const noteShape = shape({
  id: id, projectId: projectId, title: str(10_000, 1), body: str(LIMITS.maxLineBytes, 1), tags: arrayOf(str(200), 200),
  source: oneOf('agent', 'user', 'summary'), supersededBy: nullable(id), validUntil: nullable(int()), createdAt: int(), updatedAt: int(),
});
const settingsShape: Check = (v, p) => {
  shape({ config: (c, cp) => { if (!isObj(c)) fail(cp, 'must be an object'); } })(v, p);
  for (const [key, value] of Object.entries((v as SettingsRecord).config)) {
    if (!isPortableConfigKey(key)) fail(`${p}.config.${key}`, 'is not a setting a backup may carry');
    jsonText(256 * 1024)(value, `${p}.config.${key}`);
  }
};
/** Android preferences: names and simple values only; Android checks the names it knows. */
const appPrefsShape: Check = (v, p) => {
  const walk = (node: unknown, path: string, depth: number): void => {
    if (node === null || typeof node === 'boolean' || (typeof node === 'number' && Number.isFinite(node))) return;
    if (typeof node === 'string') { str(16_384)(node, path); return; }
    if (depth > 4) fail(path, 'is nested too deeply');
    if (Array.isArray(node)) { if (node.length > 1000) fail(path, 'has too many items'); node.forEach((x, i) => walk(x, `${path}[${i}]`, depth + 1)); return; }
    if (!isObj(node)) fail(path, 'has an unsupported value');
    for (const [k, x] of Object.entries(node as Record<string, unknown>)) {
      if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(k)) fail(`${path}.${k}`, 'is not a valid preference name');
      walk(x, `${path}.${k}`, depth + 1);
    }
  };
  if (!isObj(v)) fail(p, 'must be an object');
  if (JSON.stringify(v).length > 512 * 1024) fail(p, 'is too large');
  walk(v, p, 0);
};

export const RECORD_CHECKS = {
  agents: agentShape, providers: providerShape, skills: skillShape, mcp: mcpShape, budgets: budgetShape,
  projects: projectShape, schedules: scheduleShape, chats: sessionShape, memory: noteShape,
  settings: settingsShape, appPrefs: appPrefsShape,
} satisfies Record<string, Check>;

const sectionsShape: Check = (v, p) => {
  if (!isObj(v)) fail(p, 'must be an object');
  for (const [name, info] of Object.entries(v as Record<string, unknown>)) {
    if (!(SECTIONS as readonly string[]).includes(name)) fail(`${p}.${name}`, 'is not a known section');
    if (!isObj(info)) fail(`${p}.${name}`, 'must be an object');
    const i = info as Record<string, unknown>;
    for (const k of Object.keys(i)) if (k !== 'count' && k !== 'bytes') fail(`${p}.${name}.${k}`, 'is not a known field');
    int()(i.count, `${p}.${name}.count`);
    if ('bytes' in i) int()(i.bytes, `${p}.${name}.bytes`);
  }
};

/** Checks the manifest of a file this app version can read. */
export function validateManifest(raw: unknown): Manifest {
  if (!isObj(raw)) fail('manifest', 'must be an object');
  const m = raw as Record<string, unknown>;
  if (m.format !== FORMAT) throw new BackupError('NOT_A_BACKUP', 'This is not a PocketAgents backup.');
  if (typeof m.formatVersion !== 'number' || !Number.isSafeInteger(m.formatVersion) || m.formatVersion < 1) fail('manifest.formatVersion', 'is not valid');
  if ((m.formatVersion as number) > FORMAT_VERSION) {
    const by = typeof m.appVersion === 'string' ? m.appVersion.slice(0, 32) : 'a newer version';
    throw new BackupError('NEWER_FORMAT', `Made by a newer PocketAgents (${by}). Update the app to import it.`, { formatVersion: m.formatVersion });
  }
  const allowed: Record<string, Check> = {
    format: () => {}, formatVersion: () => {}, appVersion: str(32, 1), createdAt: str(40, 1),
    schema: shape({ global: int(), project: int() }), sections: sectionsShape,
    entries: (v, p) => {
      if (!isObj(v)) fail(p, 'must be an object');
      for (const [name, digest] of Object.entries(v as Record<string, unknown>)) {
        checkEntryName(name);
        if (typeof digest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(digest)) fail(`${p}.${name}`, 'is not a sha256 checksum');
      }
    },
  };
  const optional: Record<string, Check> = {
    secrets: shape({ present: (v, p) => { if (v !== true) fail(p, 'must be true'); }, kdf: oneOf('scrypt'), count: int() }),
    redo: arrayOf(oneOf(...REDO_ITEMS), 20),
  };
  for (const key of Object.keys(m)) if (!(key in allowed) && !(key in optional)) fail(`manifest.${key}`, 'is not a known field');
  for (const [key, check] of Object.entries(allowed)) {
    if (!(key in m)) fail(`manifest.${key}`, 'is missing');
    check(m[key], `manifest.${key}`);
  }
  for (const [key, check] of Object.entries(optional)) if (key in m) check(m[key], `manifest.${key}`);
  if (Number.isNaN(Date.parse(m.createdAt as string))) fail('manifest.createdAt', 'is not a date');
  return m as unknown as Manifest;
}

/** The manifest with its `entries` removed, canonically serialised (AAD of secrets.enc). */
export function manifestForAad(manifest: Manifest): Buffer {
  const { entries: _entries, ...rest } = manifest;
  return Buffer.from(canonicalJson(rest), 'utf8');
}

/** JSON with object keys sorted, so the same manifest always gives the same bytes. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isObj(value)) return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}

/** "Research Scout" → "Research Scout (2)", kept within [max] characters. */
export function suffixedName(name: string, taken: (candidate: string) => boolean, max: number): string {
  for (let n = 2; n < 10_000; n++) {
    const suffix = ` (${n})`;
    const base = [...name].slice(0, Math.max(1, max - suffix.length)).join('').trimEnd();
    const candidate = `${base}${suffix}`;
    if (!taken(candidate)) return candidate;
  }
  throw new BackupError('NAME_CLASH', `Too many items named ${name}.`);
}
