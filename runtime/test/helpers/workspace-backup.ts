import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { Db } from '../../src/db/index.ts';
import { ProjectManager } from '../../src/projects/manager.ts';
import { DbConfigManager } from '../../src/config/index.ts';
import { McpManager, InMemorySecretStore } from '../../src/mcp/index.ts';
import { WorkspaceBackupService } from '../../src/bridge/workspace-backup.ts';
import { ZipReader } from '../../src/backup/zip.ts';
import { defaultModelGroupsConfig } from '../../../shared/validation/model-groups.ts';
import { MIGRATIONS_DIR } from './test-utils.ts';

export interface TestWorkspace {
  dir: string;
  globalDb: Db;
  projects: ProjectManager;
  config: DbConfigManager;
  mcp: McpManager;
  service: WorkspaceBackupService;
  defaultId: string;
  logs: unknown[];
  setActive(id: string): void;
  busy: { value: boolean };
  cleanup(): void;
}

/** An isolated workspace (own data dir, databases and workspaces) with one Default project. */
export function makeWorkspace(label: string, opts: { withDefault?: boolean } = {}): TestWorkspace {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `pa-wb-${label}-`)));
  const globalDb = new Db({ path: join(dir, 'global.db'), migrationsDir: MIGRATIONS_DIR });
  const projects = new ProjectManager(globalDb, { dataDir: dir, workspacesRoot: join(dir, 'workspaces') });
  const config = new DbConfigManager(globalDb);
  const mcp = new McpManager(globalDb, new InMemorySecretStore());
  mcp.upsertServer({ name: 'web-search', kind: 'bundled', enabled: true });
  mcp.upsertServer({ name: 'memory', kind: 'bundled', enabled: true });
  const def = opts.withDefault === false ? null : projects.createProject({ name: 'Default', type: 'git_repo' });
  let active = def?.id ?? '';
  const logs: unknown[] = [];
  const busy = { value: false };
  const service = new WorkspaceBackupService({
    globalDb, projects, config, dataDir: dir, appVersion: '0.9.2', stagingDir: join(dir, 'staging'),
    secrets: { get: (n) => mcp.getSecret(n), set: (n, v) => mcp.setSecret(n, v), names: () => mcp.secretNames() },
    activeProjectId: () => active,
    isBusy: () => busy.value,
    log: (e) => logs.push(e),
  });
  service.start();
  return {
    dir, globalDb, projects, config, mcp, service, defaultId: def?.id ?? '', logs, busy,
    setActive: (id) => { active = id; },
    cleanup: () => {
      projects.close();
      try { globalDb.close(); } catch { /* closed */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export const BINARY = Buffer.from(Array.from({ length: 300_000 }, (_, i) => (i * 7919 + (i >> 3)) & 0xff));
export const PROVIDER_KEY = 'sk-or-PLAINTEXT-999-abcdef';
export const BRAVE_KEY = 'BRAVE-PLAINTEXT-123-zyx';
export const MCP_TOKEN = 'mcp-token-PLAINTEXT-777';

/** A source workspace with one of everything the backup covers (and things it must not carry). */
export function seedWorkspace(ws: TestWorkspace): { research: string; doc: string } {
  const db = ws.globalDb;
  const research = ws.projects.createProject({ name: 'Research', type: 'git_repo' });
  const doc = ws.projects.createProject({ name: 'Notes Doc', type: 'single_file', contextPath: 'doc.md' });
  writeFileSync(join(research.workspaceDir, 'README.md'), '# Research\n');
  mkdirSync(join(research.workspaceDir, 'src', 'deep'), { recursive: true });
  writeFileSync(join(research.workspaceDir, 'src', 'app.ts'), 'export const x = 1;\n');
  writeFileSync(join(research.workspaceDir, 'src', 'deep', 'data.bin'), BINARY);
  mkdirSync(join(research.workspaceDir, '.git'));
  writeFileSync(join(research.workspaceDir, '.git', 'config'), '[core]\n');
  writeFileSync(join(doc.workspaceDir, 'doc.md'), 'The document.\n');

  const t = 1_700_000_000_000;
  db.run(`INSERT INTO agents (id, project_id, name, description, instructions, config_json, approval_mode, enabled, created_at, updated_at)
          VALUES ('agent-1', ?, 'Research Scout', 'Finds things', 'Be careful.', ?, 'ask_first', 1, ?, ?)`,
    ws.defaultId, JSON.stringify({ modelGroup: '@reasoning', avatarStyle: 'shapes', avatarSeed: 'abc' }), t, t);
  db.run(`INSERT INTO agents (id, project_id, name, description, instructions, config_json, approval_mode, enabled, created_at, updated_at)
          VALUES ('agent-2', ?, 'Writer', '', 'Write.', '{"modelGroup":"@fast"}', 'plan_only', 1, ?, ?)`, research.id, t + 1, t + 1);
  db.run(`INSERT INTO skills (id, name, description, source, source_ref, enabled, created_at, required_tools_json) VALUES ('sk-1', 'summarize', 'Summaries', 'https://github.com/x/skills', 'main', 1, ?, '["web_search"]')`, t);
  db.run(`INSERT INTO skill_versions (id, skill_id, version, content_json, test_input, created_at, source_sha) VALUES ('v1', 'sk-1', 1, ?, NULL, ?, 'aaa')`, JSON.stringify('---\nname: summarize\ndescription: old\n---\nOld'), t);
  db.run(`INSERT INTO skill_versions (id, skill_id, version, content_json, test_input, created_at, source_sha) VALUES ('v2', 'sk-1', 2, ?, 'try me', ?, 'bbb')`, JSON.stringify('---\nname: summarize\ndescription: Summaries\n---\nBody'), t);
  db.run(`INSERT INTO agent_skills (agent_id, skill_id) VALUES ('agent-1', 'sk-1')`);
  const docs = ws.mcp.upsertServer({ id: 'mcp-docs', name: 'docs-server', kind: 'remote', url: 'https://mcp.example.com/mcp', transport: 'streamable_http', enabled: true, auth: 'token', envJson: '{"API_KEY":"${SECRET:docs_key}"}', allowedTools: ['search'] });
  db.run(`INSERT INTO agent_mcp (agent_id, server_id, tools_json) VALUES ('agent-2', ?, '["search"]')`, docs.serverId);
  const webSearch = db.query<{ id: string }>("SELECT id FROM mcp_servers WHERE name = 'web-search'")[0].id;
  db.run(`INSERT INTO agent_mcp (agent_id, server_id, tools_json) VALUES ('agent-1', ?, '[]')`, webSearch);
  db.run(`INSERT INTO budgets (id, scope, scope_id, kind, limit_value, updated_at) VALUES ('b-1', 'agent', 'agent-1', 'cost_day', 500000, ?)`, t);
  db.run(`INSERT INTO budgets (id, scope, scope_id, kind, limit_value, updated_at) VALUES ('b-2', 'project', ?, 'tokens_day', 10000, ?)`, research.id, t);
  db.run(`INSERT INTO preauthorizations (id, project_id, agent_id, action_pattern, scope, created_at) VALUES ('pre-1', ?, 'agent-1', 'http_fetch:POST:https://x.example/*', 'agent', ?)`, ws.defaultId, t);
  db.run(`INSERT INTO approvals (approval_id, kind, tool_name, summary, expires_at, status, created_at) VALUES ('ap-1', 'tool_call', 'git_push', 'push', ?, 'pending', ?)`, t + 1e9, t);
  db.run(`INSERT INTO providers (id, name, base_url, models_json, free_tier, enabled, config_json) VALUES ('custom', 'Custom', 'https://llm.example.com/v1', '["m1"]', 0, 1, '{}')`);
  const groups = defaultModelGroupsConfig();
  groups.groups['@fast'].order.reverse();
  ws.config.setConfig('model_groups', JSON.stringify(groups), 'test');
  ws.config.setConfig('tool.web_search.enabled', 'true', 'test');
  db.run(`INSERT INTO app_config (key, value_json, updated_at) VALUES ('git.accounts', '[{"host":"github.com","login":"me"}]', ?)`, t);
  db.run(`INSERT INTO app_config (key, value_json, updated_at) VALUES ('git.push.allowDefaultBranch', 'true', ?)`, t);

  const pdb = ws.projects.openProjectDb(ws.defaultId);
  pdb.run(`INSERT INTO schedules (id, project_id, agent_id, cron_expr, run_at, next_run, enabled, wake_policy, preauth_json, created_at, title, prompt, notify) VALUES ('s-1', ?, 'agent-1', '0 9 * * *', NULL, ?, 1, 'scoped_preauth', '{"tools":["*"]}', ?, 'Morning', 'Brief me.', 0)`, ws.defaultId, t + 5000, t);
  pdb.run(`INSERT INTO sessions (id, project_id, agent_id, title, started_at, last_message_at) VALUES ('ses-1', ?, 'agent-1', 'First chat', ?, ?)`, ws.defaultId, t, t + 3);
  pdb.run(`INSERT INTO messages (id, session_id, role, content, blocks_json, tokens, ts, seq, client_message_id) VALUES ('m-1', 'ses-1', 'user', 'hello', '[]', 1, ?, 1, 'c-1')`, t);
  pdb.run(`INSERT INTO messages (id, session_id, role, content, blocks_json, tokens, ts, seq, reply_to) VALUES ('m-2', 'ses-1', 'assistant', '**hi**', '[{"type":"text"}]', 2, ?, 2, 'm-1')`, t + 1);
  pdb.run(`INSERT INTO messages (id, session_id, role, content, blocks_json, tokens, ts, seq, edit_of) VALUES ('m-3', 'ses-1', 'user', 'hello again', '[]', 1, ?, 3, 'm-1')`, t + 2);
  pdb.run(`INSERT INTO session_compactions (id, session_id, covers_through_seq, first_kept_message_id, summary, trigger, summarized_messages, created_at) VALUES ('c-1', 'ses-1', 1, 'm-2', 'They said hello.', 'manual', 1, ?)`, t + 3);
  pdb.run(`INSERT INTO notes (id, project_id, title, body, tags, source, created_at, updated_at) VALUES ('n-2', ?, 'Deploy', 'Fridays frozen', '["ops"]', 'user', ?, ?)`, ws.defaultId, t, t);
  pdb.run(`INSERT INTO notes (id, project_id, title, body, tags, source, superseded_by, created_at, updated_at) VALUES ('n-1', ?, 'Deploy old', 'Thursdays', '[]', 'agent', 'n-2', ?, ?)`, ws.defaultId, t, t);

  ws.mcp.setSecret('docs_key', 'docs-secret-value');
  ws.mcp.setSecret('brave_api_key', BRAVE_KEY);
  ws.mcp.setSecret(`mcp_${docs.serverId}_token`, MCP_TOKEN);
  ws.mcp.setSecret('openrouter_api_key', PROVIDER_KEY);
  return { research: research.id, doc: doc.id };
}

/** Every row and file the backup is responsible for, for before/after comparisons. */
export function snapshot(ws: TestWorkspace): Record<string, unknown> {
  const g = ws.globalDb;
  const out: Record<string, unknown> = {
    projects: g.query('SELECT id, name, type, context_path FROM projects ORDER BY id'),
    agents: g.query('SELECT id, project_id, name, description, instructions, config_json, approval_mode, enabled FROM agents ORDER BY id'),
    skills: g.query('SELECT id, name, enabled FROM skills ORDER BY id'),
    agent_skills: g.query('SELECT * FROM agent_skills ORDER BY agent_id, skill_id'),
    mcp: g.query('SELECT id, name, transport, endpoint, enabled, config_json FROM mcp_servers ORDER BY id'),
    agent_mcp: g.query('SELECT * FROM agent_mcp ORDER BY agent_id, server_id'),
    budgets: g.query('SELECT * FROM budgets ORDER BY id'),
    providers: g.query('SELECT * FROM providers ORDER BY id'),
    preauth: g.query('SELECT * FROM preauthorizations ORDER BY id'),
    config: g.query("SELECT key, value_json FROM app_config WHERE key NOT LIKE 'mcp.seed%' ORDER BY key"),
  };
  for (const p of ws.projects.listProjects()) {
    const pdb = ws.projects.openProjectDb(p.id);
    out[`p:${p.id}:schedules`] = pdb.query('SELECT * FROM schedules ORDER BY id');
    out[`p:${p.id}:sessions`] = pdb.query('SELECT * FROM sessions ORDER BY id');
    out[`p:${p.id}:messages`] = pdb.query('SELECT * FROM messages ORDER BY id');
    out[`p:${p.id}:notes`] = pdb.query('SELECT * FROM notes ORDER BY id');
    out[`p:${p.id}:files`] = listFiles(p.workspaceDir);
  }
  return out;
}

export function listFiles(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(root)) return out;
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out[relative(root, p)] = createHash('sha256').update(readFileSync(p)).digest('hex');
    }
  };
  walk(root);
  return out;
}

/** Copies a backup into another workspace's staging folder; returns its staging id. */
export function stageInto(ws: TestWorkspace, file: string): string {
  const id = randomUUID();
  mkdirSync(ws.service.stagingDir, { recursive: true });
  copyFileSync(file, ws.service.stagingPath(id));
  return id;
}

export interface RawEntry {
  name: string;
  data: Buffer;
  /** Unix mode in the external attributes (default regular file 0644). */
  mode?: number;
  method?: 0 | 8;
  /** Lie about the uncompressed size in the directory. */
  declaredSize?: number;
}

/** Hand-built ZIP for hostile-file tests: anything the writer refuses can be expressed here. */
export function craftZip(entries: RawEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const method = e.method ?? 8;
    const name = Buffer.from(e.name, 'utf8');
    const body = method === 8 ? deflateRawSync(e.data) : e.data;
    const crc = crc32(e.data);
    const size = e.declaredSize ?? e.data.length;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(size, 22); lh.writeUInt16LE(name.length, 26);
    locals.push(lh, name, body);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE((3 << 8) | 20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(body.length, 20); ch.writeUInt32LE(size, 24); ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE((((e.mode ?? 0o100644) & 0xffff) << 16) >>> 0, 38); ch.writeUInt32LE(offset, 42);
    centrals.push(ch, name);
    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

/** Every entry of a real backup, decompressed, so a test can tamper with it and re-pack. */
export async function unpack(file: string): Promise<RawEntry[]> {
  const reader = ZipReader.open(file);
  try {
    const out: RawEntry[] = [];
    for (const e of reader.entries) out.push({ name: e.name, data: await reader.readBuffer(e, 1 << 30) });
    return out;
  } finally {
    reader.close();
  }
}

export const sha = (b: Buffer) => `sha256:${createHash('sha256').update(b).digest('hex')}`;

/** Re-packs entries; `fixManifest` recomputes every checksum so only the intended defect remains. */
export function repack(entries: RawEntry[], fixManifest = true): Buffer {
  if (!fixManifest) return craftZip(entries);
  const manifestEntry = entries.find((e) => e.name === 'manifest.json')!;
  const manifest = JSON.parse(manifestEntry.data.toString('utf8'));
  manifest.entries = {};
  for (const e of entries) if (e.name !== 'manifest.json') manifest.entries[e.name] = sha(e.data);
  manifestEntry.data = Buffer.from(JSON.stringify(manifest));
  return craftZip(entries);
}

export function writeTemp(buf: Buffer): string {
  const dir = mkdtempSync(join(tmpdir(), 'pa-wb-file-'));
  const p = join(dir, 'b.zip');
  writeFileSync(p, buf);
  return p;
}
