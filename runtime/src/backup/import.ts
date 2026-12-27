import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import type { Db } from '../db/index.js';
import type { ConfigManager } from '../config/index.js';
import type { ProjectManager, ProjectType } from '../projects/manager.js';
import { BackupError } from './errors.ts';
import {
  SECTIONS, isPortableConfigKey, suffixedName,
  type AppPrefs, type MessageRecord, type ProjectRecord, type Section,
} from './format.ts';
import type { ValidatedBackup } from './inspect.ts';

export interface ImportTarget {
  globalDb: Db;
  projects: ProjectManager;
  config?: ConfigManager;
  /** Project that receives agents and content whose own project is not imported. */
  activeProjectId: () => string;
  /** Where project DB files live (`<DATA_DIR>/projects`). */
  projectDbDir: () => string;
}

export interface ApplyOptions {
  mode: 'merge' | 'replace';
  /** Sections to import; default: every section in the file. */
  sections?: Section[];
  projectIds?: string[];
  agentIds?: string[];
  /** Merge: project for agents and content whose project is not imported (default: active project). */
  targetProjectId?: string;
  /** Merge: also take app settings and Android preferences from the backup. Replace always does. */
  useBackupSettings?: boolean;
  signal?: { aborted: boolean };
  onProgress?: (p: { phase: 'files' | 'database' | 'finish'; done: number; total: number }) => void;
  /**
   * Undo of a Replace only: the file is the phone's own automatic backup, so skills, MCP
   * servers and schedules keep the on/off state they had. Never set for a picked file.
   */
  trusted?: boolean;
  /** Test-only fault injection: throws when the named step is reached. */
  inject?: (step: 'files' | 'global' | 'projectDb' | 'rename') => void;
}

export interface ImportSummary {
  mode: 'merge' | 'replace';
  added: Record<string, number>;
  renamed: Array<{ kind: string; from: string; to: string }>;
  review: { skills: Array<{ id: string; name: string }>; mcp: Array<{ id: string; name: string }>; providers: Array<{ id: string; name: string }> };
  pausedSchedules: number;
  skipped: Array<{ kind: string; name: string; reason: string }>;
  warnings: string[];
  todo: string[];
  appPrefs: AppPrefs | null;
  ids: { projects: Record<string, string>; agents: Record<string, string>; skills: Record<string, string>; mcp: Record<string, string> };
  /** Projects whose files still need a first commit (done after the database phase). */
  gitProjects: Array<{ id: string; hasFiles: boolean }>;
  activeProjectId: string;
}

const lower = (s: string) => s.normalize('NFC').toLocaleLowerCase();
const now = () => Date.now();

function workspaceLeaf(type: ProjectType): string { return type === 'notes_only' ? 'notes' : 'repo'; }

/**
 * Applies a validated backup. All checks already passed; this writes. Order:
 * 1. project files are extracted into `workspaces/.import-<token>/` (async, checksummed again);
 * 2. one synchronous phase writes the global DB (one transaction), each project DB
 *    (one transaction each) and renames the folders into place. Any failure in step 2
 *    rolls every database and folder back to how it was.
 */
export async function applyBackup(v: ValidatedBackup, target: ImportTarget, opts: ApplyOptions): Promise<ImportSummary> {
  const signal = opts.signal ?? { aborted: false };
  const replace = opts.mode === 'replace';
  const S = new Set<Section>(opts.sections ?? SECTIONS);
  for (const s of S) if (!(SECTIONS as readonly string[]).includes(s)) throw new BackupError('INVALID_SECTION', `Unknown section ${String(s)}.`);
  const useSettings = replace || opts.useBackupSettings === true;
  const db = target.globalDb;
  const projectSelected = (pid: string) => !opts.projectIds || opts.projectIds.includes(pid);
  const agentSelected = (id: string) => S.has('agents') && (!opts.agentIds || opts.agentIds.includes(id));

  const summary: ImportSummary = {
    mode: opts.mode, added: {}, renamed: [], review: { skills: [], mcp: [], providers: [] }, pausedSchedules: 0,
    skipped: [], warnings: [], todo: [], appPrefs: null, ids: { projects: {}, agents: {}, skills: {}, mcp: {} }, gitProjects: [], activeProjectId: '',
  };
  const add = (k: string, n = 1) => { summary.added[k] = (summary.added[k] ?? 0) + n; };

  // ---------------------------------------------------------------- plan (reads only)
  const existingProjects = replace ? [] : target.projects.listProjects();
  const takenProjectIds = new Set(existingProjects.map((p) => p.id));
  const takenProjectNames = new Set(existingProjects.map((p) => p.name));
  const projectPlan: Array<{ src: ProjectRecord; id: string; name: string }> = [];
  if (S.has('projects')) {
    for (const p of v.projects) {
      if (!projectSelected(p.id)) continue;
      let id = p.id;
      let name = p.name;
      if (takenProjectIds.has(id) || takenProjectNames.has(name)) {
        id = randomUUID();
        if (takenProjectNames.has(name)) {
          name = suffixedName(p.name, (c) => takenProjectNames.has(c), 200);
          summary.renamed.push({ kind: 'project', from: p.name, to: name });
        }
      }
      takenProjectIds.add(id);
      takenProjectNames.add(name);
      projectPlan.push({ src: p, id, name });
      summary.ids.projects[p.id] = id;
    }
  }
  // Replace with no project in the file: a fresh Default project receives the agents.
  let createdDefault: { id: string; name: string } | null = null;
  if (replace && projectPlan.length === 0) createdDefault = { id: randomUUID(), name: 'Default' };
  let targetProjectId: string;
  if (replace) {
    targetProjectId = createdDefault ? createdDefault.id : projectPlan[0].id;
  } else {
    targetProjectId = opts.targetProjectId ?? target.activeProjectId();
  }
  summary.activeProjectId = targetProjectId;
  const targetExists = replace || Boolean(targetProjectId && target.projects.getProject(targetProjectId));
  const placeProject = (srcPid: string) => {
    const mapped = summary.ids.projects[srcPid];
    if (mapped) return mapped;
    // Checked while planning, before anything is written.
    if (!targetExists) throw new BackupError('PROJECT_NOT_FOUND', 'The project chosen for imported agents does not exist.');
    return targetProjectId;
  };

  const skillRows = replace ? [] : db.query<{ id: string; name: string }>('SELECT id, name FROM skills');
  const takenSkillIds = new Set(skillRows.map((r) => r.id));
  const takenSkillNames = new Set(skillRows.map((r) => r.name));
  const skillPlan: Array<{ src: ValidatedBackup['skills'][number]; id: string; name: string }> = [];
  if (S.has('skills')) {
    for (const s of v.skills) {
      let id = s.id;
      let name = s.name;
      if (takenSkillIds.has(id) || takenSkillNames.has(name)) {
        id = randomUUID();
        if (takenSkillNames.has(name)) { name = suffixedName(s.name, (c) => takenSkillNames.has(c), 128); summary.renamed.push({ kind: 'skill', from: s.name, to: name }); }
      }
      takenSkillIds.add(id); takenSkillNames.add(name);
      skillPlan.push({ src: s, id, name });
      summary.ids.skills[s.id] = id;
    }
  }

  // Bundled (app-provided) servers survive a replace, so their names stay taken.
  const mcpRows = db.query<{ id: string; name: string; transport: string }>('SELECT id, name, transport FROM mcp_servers');
  const liveMcp = replace ? mcpRows.filter((r) => r.transport === 'bundled_js') : mcpRows;
  const takenMcpIds = new Set(liveMcp.map((r) => r.id));
  const takenMcpNames = new Set(liveMcp.map((r) => r.name));
  const mcpPlan: Array<{ src: Extract<ValidatedBackup['mcp'][number], { bundled: false }>; id: string; name: string }> = [];
  for (const m of v.mcp) {
    if (m.bundled) {
      const local = mcpRows.find((r) => r.transport === 'bundled_js' && r.name === m.name);
      if (local) summary.ids.mcp[m.id] = local.id;
      continue;
    }
    if (!S.has('mcp')) continue;
    let id = m.id;
    let name = m.name;
    if (takenMcpIds.has(id) || takenMcpNames.has(name)) {
      id = randomUUID();
      if (takenMcpNames.has(name)) { name = suffixedName(m.name, (c) => takenMcpNames.has(c), 80); summary.renamed.push({ kind: 'mcp', from: m.name, to: name }); }
    }
    takenMcpIds.add(id); takenMcpNames.add(name);
    mcpPlan.push({ src: m, id, name });
    summary.ids.mcp[m.id] = id;
  }

  const agentRows = replace ? [] : db.query<{ id: string; name: string; project_id: string }>('SELECT id, name, project_id FROM agents');
  const takenAgentIds = new Set(agentRows.map((r) => r.id));
  const agentNamesByProject = new Map<string, Set<string>>();
  for (const r of agentRows) {
    const set = agentNamesByProject.get(r.project_id) ?? new Set<string>();
    set.add(lower(r.name.trim()));
    agentNamesByProject.set(r.project_id, set);
  }
  const agentPlan: Array<{ src: ValidatedBackup['agents'][number]; id: string; name: string; projectId: string }> = [];
  for (const a of v.agents) {
    if (!agentSelected(a.id)) continue;
    const projectId = placeProject(a.projectId);
    const names = agentNamesByProject.get(projectId) ?? new Set<string>();
    agentNamesByProject.set(projectId, names);
    let id = a.id;
    let name = a.name;
    const nameTaken = names.has(lower(name.trim()));
    if (takenAgentIds.has(id) || nameTaken) {
      id = `agent-${randomUUID()}`;
      if (nameTaken) { name = suffixedName(a.name, (c) => names.has(lower(c)), 40); summary.renamed.push({ kind: 'agent', from: a.name, to: name }); }
    }
    takenAgentIds.add(id);
    names.add(lower(name.trim()));
    agentPlan.push({ src: a, id, name, projectId });
    summary.ids.agents[a.id] = id;
  }
  const mapAgent = (srcId: string) => summary.ids.agents[srcId];

  // ---------------------------------------------------------------- phase A: files
  const workspacesRoot = target.projects.workspacesRoot();
  mkdirSync(workspacesRoot, { recursive: true });
  const rootReal = realpathSync(workspacesRoot);
  const stage = join(rootReal, `.import-${randomUUID()}`);
  const totalFiles = projectPlan.reduce((s, p) => s + (v.files.get(p.src.id)?.length ?? 0), 0);
  let filesDone = 0;
  try {
    mkdirSync(stage, { mode: 0o700 });
    opts.inject?.('files');
    for (const p of projectPlan) {
      const dir = join(stage, p.id);
      mkdirSync(dir);
      for (const f of v.files.get(p.src.id) ?? []) {
        if (signal.aborted) throw new BackupError('CANCELLED', 'Import cancelled; nothing was changed.');
        const dest = join(dir, ...f.path.split('/'));
        const rel = relative(dir, dest);
        if (rel.startsWith('..') || rel.split(sep).includes('..')) throw new BackupError('UNSAFE_PATH', `Unsafe path ${f.path}`);
        mkdirSync(dirname(dest), { recursive: true });
        const fd = openSync(dest, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
        const hash = createHash('sha256');
        try {
          let offset = 0;
          for await (const chunk of v.reader.read(f.entry)) {
            hash.update(chunk);
            let w = 0;
            while (w < chunk.length) w += writeSync(fd, chunk, w, chunk.length - w, offset + w);
            offset += chunk.length;
          }
        } finally {
          closeSync(fd);
        }
        if (`sha256:${hash.digest('hex')}` !== f.sha256) throw new BackupError('BAD_CHECKSUM', `${f.entry.name} changed while it was being imported.`);
        filesDone++;
        if (filesDone % 50 === 0) opts.onProgress?.({ phase: 'files', done: filesDone, total: totalFiles });
      }
    }
  } catch (e) {
    rmSync(stage, { recursive: true, force: true });
    throw e;
  }
  if (signal.aborted) { rmSync(stage, { recursive: true, force: true }); throw new BackupError('CANCELLED', 'Import cancelled; nothing was changed.'); }
  opts.onProgress?.({ phase: 'database', done: totalFiles, total: totalFiles });

  // ---------------------------------------------------------------- phase B: databases + folders (synchronous)
  const finalDir = (id: string, type: ProjectType) => join(rootReal, id, workspaceLeaf(type));
  const newProjectDbs: string[] = [];
  const touchedProjectDbs: Array<{ db: Db; undo: () => void }> = [];
  const placedDirs: string[] = [];
  const trash = join(dirname(target.projectDbDir()), `.replace-trash-${randomUUID()}`);
  const trashed: Array<{ from: string; to: string }> = [];

  const rollback = () => {
    for (const dir of placedDirs.reverse()) rmSync(dir, { recursive: true, force: true });
    for (const t of touchedProjectDbs.reverse()) { try { t.undo(); } catch { /* best effort */ } }
    for (const id of newProjectDbs) {
      target.projects.closeProjectDb(id);
      for (const suffix of ['', '-wal', '-shm']) rmSync(join(target.projectDbDir(), `${id}.db${suffix}`), { force: true });
    }
    let restoredAll = true;
    for (const t of [...trashed].reverse()) {
      if (!existsSync(t.to)) continue;
      try { renameSync(t.to, t.from); } catch { restoredAll = false; }
    }
    rmSync(stage, { recursive: true, force: true });
    // Keep the moved-aside data if any of it could not go back: the next start retries.
    if (restoredAll) rmSync(trash, { recursive: true, force: true });
    return restoredAll;
  };

  const oldProjects = replace ? target.projects.listProjects() : [];
  try {
    if (replace) {
      // Move every current project database and generated workspace aside; they come
      // back if anything below fails, and are deleted once the restore is committed.
      target.projects.close();
      mkdirSync(trash, { recursive: true });
      // The journal names each move before it happens, so a crash can always be undone.
      const moveAside = (from: string, to: string) => {
        if (!existsSync(from)) return;
        trashed.push({ from, to });
        writeJournal(trash, 'pending', trashed);
        renameSync(from, to);
      };
      for (const p of oldProjects) {
        for (const suffix of ['', '-wal', '-shm']) moveAside(join(target.projectDbDir(), `${p.id}.db${suffix}`), join(trash, `${p.id}.db${suffix}`));
        moveAside(join(rootReal, p.id), join(trash, `ws-${p.id}`));
      }
      writeJournal(trash, 'pending', trashed);
    }

    db.transaction(() => {
      if (replace) {
        db.run('DELETE FROM agents');
        db.run("DELETE FROM mcp_servers WHERE transport != 'bundled_js'");
        db.run('DELETE FROM skills');
        db.run('DELETE FROM budgets');
        db.run('DELETE FROM preauthorizations');
        db.run('DELETE FROM projects');
        if (S.has('providers')) db.run('DELETE FROM providers');
        if (S.has('settings')) for (const r of db.query<{ key: string }>('SELECT key FROM app_config')) if (isPortableConfigKey(r.key)) db.run('DELETE FROM app_config WHERE key = ?', r.key);
      }
      const t = now();
      for (const p of projectPlan) {
        db.run('INSERT INTO projects (id, name, type, workspace_dir, context_path, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          p.id, p.name, p.src.type, finalDir(p.id, p.src.type), p.src.contextPath, p.src.createdAt);
        add('projects');
        if (p.src.type === 'git_repo') summary.gitProjects.push({ id: p.id, hasFiles: (v.files.get(p.src.id)?.length ?? 0) > 0 });
      }
      if (createdDefault) {
        db.run('INSERT INTO projects (id, name, type, workspace_dir, context_path, created_at) VALUES (?, ?, ?, ?, NULL, ?)',
          createdDefault.id, createdDefault.name, 'git_repo', finalDir(createdDefault.id, 'git_repo'), t);
        summary.gitProjects.push({ id: createdDefault.id, hasFiles: false });
      }
      for (const s of skillPlan) {
        // Imported skills arrive turned off; the owner reviews them first.
        db.run('INSERT INTO skills (id, name, description, source, source_ref, enabled, created_at, required_tools_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          s.id, s.name, s.src.description, s.src.source, s.src.sourceRef, opts.trusted && s.src.enabled ? 1 : 0, s.src.createdAt, JSON.stringify(s.src.requiredTools));
        db.run('INSERT INTO skill_versions (id, skill_id, version, content_json, test_input, created_at, source_sha) VALUES (?, ?, ?, ?, ?, ?, ?)',
          randomUUID(), s.id, s.src.version, s.src.contentJson, s.src.testInput, t, s.src.sourceSha);
        add('skills');
        if (!opts.trusted) summary.review.skills.push({ id: s.id, name: s.name });
      }
      for (const m of mcpPlan) {
        // Imported servers arrive turned off and can never carry a command.
        const config = { kind: 'remote', command: null, args: [], env: m.src.env, auth: m.src.auth, allowedTools: m.src.allowedTools };
        db.run('INSERT INTO mcp_servers (id, name, transport, endpoint, enabled, config_json) VALUES (?, ?, ?, ?, ?, ?)',
          m.id, m.name, m.src.transport, m.src.endpoint, opts.trusted && m.src.enabled ? 1 : 0, JSON.stringify(config));
        add('mcp');
        if (!opts.trusted) summary.review.mcp.push({ id: m.id, name: m.name });
      }
      if (S.has('providers')) {
        const rows = db.query<{ id: string; name: string }>('SELECT id, name FROM providers');
        for (const p of v.providers) {
          if (rows.some((r) => r.id === p.id || r.name === p.name)) { summary.skipped.push({ kind: 'provider', name: p.name, reason: 'already on this phone' }); continue; }
          db.run('INSERT INTO providers (id, name, base_url, models_json, free_tier, enabled, config_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
            p.id, p.name, p.baseUrl, JSON.stringify(p.models), p.freeTier ? 1 : 0, opts.trusted && p.enabled ? 1 : 0, JSON.stringify(p.config));
          add('providers');
          if (!opts.trusted) summary.review.providers.push({ id: p.id, name: p.name });
        }
      }
      for (const a of agentPlan) {
        db.run(`INSERT INTO agents (id, project_id, name, description, instructions, config_json, approval_mode, enabled, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          a.id, a.projectId, a.name, a.src.description, a.src.instructions, JSON.stringify(a.src.config), a.src.approvalMode, a.src.enabled ? 1 : 0, a.src.createdAt, a.src.updatedAt);
        add('agents');
        for (const sid of a.src.skillIds) {
          const mapped = summary.ids.skills[sid];
          if (mapped) db.run('INSERT OR IGNORE INTO agent_skills (agent_id, skill_id) VALUES (?, ?)', a.id, mapped);
        }
        for (const link of a.src.mcp) {
          const mapped = summary.ids.mcp[link.serverId];
          if (mapped) db.run('INSERT OR IGNORE INTO agent_mcp (agent_id, server_id, tools_json) VALUES (?, ?, ?)', a.id, mapped, JSON.stringify(link.tools));
          else if (v.mcp.find((m) => m.id === link.serverId)?.bundled) summary.warnings.push(`${a.name}: the built-in tool server ${v.mcp.find((m) => m.id === link.serverId)!.name} is not on this phone.`);
        }
      }
      if (S.has('budgets')) {
        for (const b of v.budgets) {
          const scopeId = b.scope === 'agent' ? mapAgent(b.scopeId) : summary.ids.projects[b.scopeId];
          if (!scopeId) continue;
          if (db.query('SELECT 1 FROM budgets WHERE scope = ? AND scope_id = ? AND kind = ?', b.scope, scopeId, b.kind).length) {
            summary.skipped.push({ kind: 'budget', name: `${b.scope} ${b.kind}`, reason: 'a limit is already set' });
            continue;
          }
          const id = db.query('SELECT 1 FROM budgets WHERE id = ?', b.id).length ? randomUUID() : b.id;
          db.run('INSERT INTO budgets (id, scope, scope_id, kind, limit_value, updated_at) VALUES (?, ?, ?, ?, ?, ?)', id, b.scope, scopeId, b.kind, b.limitValue, b.updatedAt);
          add('budgets');
        }
      }
      opts.inject?.('global');

      // Project databases: one transaction each. Inside the global transaction's callback,
      // so a failure here also rolls the global database back.
      writeProjectContent(v, target, S, { trusted: opts.trusted === true, projectSelected, agentSelected, mapAgent, placeProject, summary, add, newProjectDbs, touchedProjectDbs, freshProjects: new Set([...projectPlan.map((p) => p.id), ...(createdDefault ? [createdDefault.id] : [])]) });
      opts.inject?.('projectDb');

      // Folders into place.
      for (const p of projectPlan) {
        const from = join(stage, p.id);
        const to = finalDir(p.id, p.src.type);
        if (existsSync(to)) throw new BackupError('CONFLICT', `A folder for project ${p.name} already exists.`);
        mkdirSync(dirname(to), { recursive: true });
        renameSync(from, to);
        placedDirs.push(dirname(to));
      }
      if (createdDefault) { const to = finalDir(createdDefault.id, 'git_repo'); mkdirSync(to, { recursive: true }); placedDirs.push(dirname(to)); }
      opts.inject?.('rename');
    });
    if (replace) writeJournal(trash, 'committed', trashed);
  } catch (e) {
    if (!rollback()) {
      throw new BackupError('ROLLBACK_INCOMPLETE', 'The restore failed and part of the earlier workspace could not be put back yet; restart the app to finish restoring it.');
    }
    throw e;
  }
  rmSync(stage, { recursive: true, force: true });
  rmSync(trash, { recursive: true, force: true });

  // Settings go through ConfigManager so the shared validators and revision history apply.
  if (S.has('settings') && v.settings) {
    if (useSettings && target.config) {
      for (const [key, value] of Object.entries(v.settings.config)) {
        try { target.config.setConfig(key, value, 'backup:import'); add('settings'); }
        catch { summary.warnings.push(`Setting ${key} from the backup was not valid here and was skipped.`); }
      }
    } else if (Object.keys(v.settings.config).length) {
      summary.skipped.push({ kind: 'settings', name: `${Object.keys(v.settings.config).length} settings`, reason: 'kept the settings on this phone' });
    }
  }
  if (S.has('appPrefs') && v.appPrefs && useSettings) summary.appPrefs = v.appPrefs;

  if (summary.review.skills.length) summary.todo.push('review_skills');
  if (summary.review.mcp.length) summary.todo.push('review_mcp');
  if (summary.pausedSchedules) summary.todo.push('paused_schedules');
  for (const item of v.manifest.redo ?? []) summary.todo.push(item);
  opts.onProgress?.({ phase: 'finish', done: totalFiles, total: totalFiles });
  return summary;
}

interface ContentCtx {
  trusted: boolean;
  projectSelected: (pid: string) => boolean;
  agentSelected: (id: string) => boolean;
  mapAgent: (id: string) => string | undefined;
  placeProject: (pid: string) => string;
  summary: ImportSummary;
  add: (k: string, n?: number) => void;
  newProjectDbs: string[];
  touchedProjectDbs: Array<{ db: Db; undo: () => void }>;
  freshProjects: Set<string>;
}

/** Schedules (paused), chats and memory, grouped by the project they land in. */
function writeProjectContent(v: ValidatedBackup, target: ImportTarget, S: Set<Section>, c: ContentCtx): void {
  const byProject = new Map<string, { schedules: ValidatedBackup['schedules']; sessions: ValidatedBackup['chats'] extends Map<string, infer T> ? T : never; notes: ValidatedBackup['memory'] extends Map<string, infer T> ? T : never }>();
  const bucket = (pid: string) => {
    let b = byProject.get(pid);
    if (!b) { b = { schedules: [], sessions: [], notes: [] }; byProject.set(pid, b); }
    return b;
  };
  if (S.has('schedules')) for (const s of v.schedules) if (c.projectSelected(s.projectId) && c.mapAgent(s.agentId)) bucket(c.placeProject(s.projectId)).schedules.push(s);
  if (S.has('chats')) for (const [pid, sessions] of v.chats) if (c.projectSelected(pid)) for (const s of sessions) if (c.mapAgent(s.agentId)) bucket(c.placeProject(pid)).sessions.push(s);
  if (S.has('memory')) for (const [pid, notes] of v.memory) if (c.projectSelected(pid)) bucket(c.placeProject(pid)).notes.push(...notes);
  for (const pid of c.freshProjects) bucket(pid); // fresh projects get their database now

  for (const [pid, content] of byProject) {
    const fresh = c.freshProjects.has(pid);
    if (fresh) c.newProjectDbs.push(pid);
    const pdb = target.projects.openProjectDb(pid);
    const inserted: Array<{ table: string; id: string }> = [];
    pdb.transaction(() => {
      const exists = (table: string, id: string) => pdb.query(`SELECT 1 FROM ${table} WHERE id = ?`, id).length > 0;
      for (const s of content.schedules) {
        const id = exists('schedules', s.id) ? randomUUID() : s.id;
        // Imported schedules arrive paused and never carry pre-authorisation.
        const enabled = c.trusted && s.enabled;
        pdb.run(`INSERT INTO schedules (id, project_id, agent_id, cron_expr, run_at, next_run, enabled, wake_policy, preauth_json, last_run_at, last_status, created_at, title, prompt, notify,
                                        mode, delay_ms, notify_policy, max_runs, until_at, agent_can_end)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id, pid, c.mapAgent(s.agentId)!, s.cronExpr, s.runAt, s.nextRun, enabled ? 1 : 0, s.wakePolicy, s.lastRunAt, s.lastStatus, s.createdAt,
          typeof s.title === 'string' ? s.title.slice(0, 80) : null, typeof s.prompt === 'string' ? s.prompt.slice(0, 4_000) : null, s.notify === false ? 0 : 1,
          s.mode ?? null, s.delayMs ?? null, s.notifyPolicy ?? null, s.maxRuns ?? null, s.untilAt ?? null, s.agentCanEnd ? 1 : 0);
        inserted.push({ table: 'schedules', id });
        c.add('schedules');
        if (!enabled) c.summary.pausedSchedules++;
      }
      for (const s of content.sessions) {
        const clash = exists('sessions', s.id) || s.messages.some((m) => exists('messages', m.id)) || s.compactions.some((x) => exists('session_compactions', x.id));
        const sessionId = clash ? randomUUID() : s.id;
        const msgId = new Map<string, string>(s.messages.map((m) => [m.id, clash ? randomUUID() : m.id]));
        pdb.run('INSERT INTO sessions (id, project_id, agent_id, title, started_at, ended_at, last_message_at, archived_at, unread_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)',
          sessionId, pid, c.mapAgent(s.agentId)!, s.title, s.startedAt, s.endedAt, s.lastMessageAt, s.archivedAt);
        inserted.push({ table: 'sessions', id: sessionId });
        const refs: Array<{ id: string; m: MessageRecord }> = [];
        for (const m of s.messages) {
          const id = msgId.get(m.id)!;
          pdb.run(`INSERT INTO messages (id, session_id, role, content, blocks_json, tokens, ts, seq, reply_to, edited_at, edit_of, parent_message_id, client_message_id)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, ?)`,
            id, sessionId, m.role, m.content, m.blocksJson, m.tokens, m.ts, m.seq, m.editedAt, m.clientMessageId);
          if (m.replyTo || m.editOf || m.parentMessageId) refs.push({ id, m });
        }
        for (const { id, m } of refs) {
          pdb.run('UPDATE messages SET reply_to = ?, edit_of = ?, parent_message_id = ? WHERE id = ?',
            m.replyTo ? msgId.get(m.replyTo)! : null, m.editOf ? msgId.get(m.editOf)! : null, m.parentMessageId ? msgId.get(m.parentMessageId)! : null, id);
        }
        for (const x of s.compactions) {
          pdb.run(`INSERT INTO session_compactions (id, session_id, covers_through_seq, first_kept_message_id, summary, trigger, summarized_messages, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            clash ? randomUUID() : x.id, sessionId, x.coversThroughSeq, x.firstKeptMessageId ? msgId.get(x.firstKeptMessageId)! : null, x.summary, x.trigger, x.summarizedMessages, x.createdAt);
        }
        c.add('sessions');
        c.add('messages', s.messages.length);
      }
      const noteId = new Map<string, string>();
      for (const n of content.notes) noteId.set(n.id, exists('notes', n.id) || [...noteId.values()].includes(n.id) ? randomUUID() : n.id);
      for (const n of content.notes) {
        const id = noteId.get(n.id)!;
        pdb.run(`INSERT INTO notes (id, project_id, title, body, tags, source, superseded_by, valid_until, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
          id, pid, n.title, n.body, JSON.stringify(n.tags), n.source, n.validUntil, n.createdAt, n.updatedAt);
        inserted.push({ table: 'notes', id });
        c.add('notes');
      }
      for (const n of content.notes) if (n.supersededBy) pdb.run('UPDATE notes SET superseded_by = ? WHERE id = ?', noteId.get(n.supersededBy)!, noteId.get(n.id)!);
    });
    if (!fresh && inserted.length) {
      c.touchedProjectDbs.push({
        db: pdb,
        undo: () => pdb.transaction(() => {
          // Children first: messages/compactions cascade from sessions; notes may reference each other.
          for (const r of inserted) if (r.table === 'notes') pdb.run('UPDATE notes SET superseded_by = NULL WHERE id = ?', r.id);
          for (const r of inserted.reverse()) pdb.run(`DELETE FROM ${r.table} WHERE id = ?`, r.id);
        }),
      });
    }
  }
}

const JOURNAL = 'journal.json';

function writeJournal(trash: string, state: 'pending' | 'committed', items: Array<{ from: string; to: string }>): void {
  const tmp = join(trash, `${JOURNAL}.tmp`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o600);
  try { writeSync(fd, JSON.stringify({ state, items })); } finally { closeSync(fd); }
  renameSync(tmp, join(trash, JOURNAL));
}

/**
 * After a crash in the middle of an import: staging folders are deleted. A replace that
 * never committed is undone (its moved-aside databases and folders go back); one that
 * committed only has its leftovers deleted. Run at start, before any database is opened.
 */
export function recoverInterruptedImports(workspacesRoot: string, dataDir: string): Array<{ trash: string; state: string }> {
  const recovered: Array<{ trash: string; state: string }> = [];
  try {
    for (const name of readdirSync(workspacesRoot)) if (name.startsWith('.import-')) rmSync(join(workspacesRoot, name), { recursive: true, force: true });
  } catch { /* no workspaces yet */ }
  let names: string[] = [];
  try { names = readdirSync(dataDir).filter((n) => n.startsWith('.replace-trash-')); } catch { return recovered; }
  for (const name of names) {
    const trash = join(dataDir, name);
    let journal: { state?: string; items?: Array<{ from: string; to: string }> } = {};
    try { journal = JSON.parse(readFileSync(join(trash, JOURNAL), 'utf8')); } catch { /* moved nothing yet */ }
    if (journal.state === 'pending') {
      for (const item of [...(journal.items ?? [])].reverse()) {
        if (!existsSync(item.to)) continue;
        rmSync(item.from, { recursive: true, force: true });
        mkdirSync(dirname(item.from), { recursive: true });
        renameSync(item.to, item.from);
      }
    }
    rmSync(trash, { recursive: true, force: true });
    recovered.push({ trash: name, state: journal.state ?? 'empty' });
  }
  return recovered;
}
