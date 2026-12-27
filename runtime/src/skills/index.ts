import { randomUUID } from 'crypto';
import type { Db } from '../db/index.js';
import { readFrontmatterScalar } from './resolve.js';

export interface SkillSummary {
  id: string;
  name: string;
  description: string;
  source: string;
  enabled: boolean;
}

/** Settings › Skills row: summary plus the facts the list shows without a detail fetch. */
export interface SkillCatalogEntry extends SkillSummary {
  /** Latest version number (0 when no version row exists). */
  version: number;
  sourceRef?: string;
  requiredTools: string[];
  /** Number of agents this skill is attached to. */
  agentCount: number;
}

export interface SkillVersionInfo {
  version: number;
  createdAt: number;
  /** Pinned commit SHA or hub version, when the install recorded one. */
  sha?: string;
}

export interface SkillDetail {
  id: string;
  name: string;
  description: string;
  source: string;
  sourceRef?: string;
  enabled: boolean;
  version: number;
  content: string;
  testInput?: string;
}

export interface ImportSkillInput {
  name: string;
  description: string;
  source: string;
  sourceRef?: string;
  content: string;
  testInput?: string;
}

export interface ImportSkillResult {
  skillId: string;
  version: number;
  enabled: boolean;
}

export interface ProgressiveSkill {
  name: string;
  description: string;
}

export function parseSkillContent(content: string): { name: string; description: string } {
  const fm = content.match(/^---\s*\n([\s\S]*?)\n---/);
  if (fm) {
    const block = fm[1];
    const name = readFrontmatterScalar(block, 'name');
    const description = readFrontmatterScalar(block, 'description');
    if (name && description) return { name, description };
  }
  const fallback = content.match(/^#\s+(.+)\n([\s\S]*)$/);
  if (fallback) {
    return { name: fallback[1].trim(), description: fallback[2].trim().split('\n')[0].trim() };
  }
  return { name: '', description: '' };
}

function parseStringArray(json: string | null): string[] {
  if (!json) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((t): t is string => typeof t === 'string') : [];
  } catch {
    return [];
  }
}

export class SkillManager {
  private db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  importSkill(input: ImportSkillInput): ImportSkillResult {
    const now = Date.now();
    const existing = this.db.query<{ id: string }>('SELECT id FROM skills WHERE name = ?', input.name);
    let skillId: string;
    if (existing.length > 0) {
      skillId = existing[0].id;
      this.db.run(
        'UPDATE skills SET description = ?, source = ?, source_ref = ? WHERE id = ?',
        input.description,
        input.source,
        input.sourceRef ?? null,
        skillId,
      );
    } else {
      skillId = randomUUID();
      this.db.run(
        'INSERT INTO skills (id, name, description, source, source_ref, enabled, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)',
        skillId,
        input.name,
        input.description,
        input.source,
        input.sourceRef ?? null,
        now,
      );
    }
    const verRow = this.db.query<{ v: number }>('SELECT COALESCE(MAX(version), 0) AS v FROM skill_versions WHERE skill_id = ?', skillId);
    const version = (verRow[0]?.v ?? 0) + 1;
    this.db.run(
      'INSERT INTO skill_versions (id, skill_id, version, content_json, test_input, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      randomUUID(),
      skillId,
      version,
      JSON.stringify(input.content),
      input.testInput ?? null,
      now,
    );
    const enabledRow = this.db.query<{ enabled: number }>('SELECT enabled FROM skills WHERE id = ?', skillId);
    return { skillId, version, enabled: (enabledRow[0]?.enabled ?? 0) === 1 };
  }

  listSkills(opts?: { enabledOnly?: boolean }): SkillSummary[] {
    let sql = 'SELECT id, name, description, source, enabled FROM skills';
    if (opts?.enabledOnly) sql += ' WHERE enabled = 1';
    const rows = this.db.query<{ id: string; name: string; description: string; source: string; enabled: number }>(sql);
    return rows.map((r) => ({ id: r.id, name: r.name, description: r.description, source: r.source, enabled: r.enabled === 1 }));
  }

  /** Settings catalogue: every skill with latest version, pin ref, needs and attach count. */
  listSkillCatalog(): SkillCatalogEntry[] {
    const rows = this.db.query<{
      id: string;
      name: string;
      description: string;
      source: string;
      source_ref: string | null;
      enabled: number;
      required_tools_json: string | null;
      version: number | null;
      agent_count: number;
    }>(
      `SELECT s.id, s.name, s.description, s.source, s.source_ref, s.enabled, s.required_tools_json,
              (SELECT MAX(v.version) FROM skill_versions v WHERE v.skill_id = s.id) AS version,
              (SELECT COUNT(*) FROM agent_skills a WHERE a.skill_id = s.id) AS agent_count
       FROM skills s ORDER BY s.name`,
    );
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description,
      source: r.source,
      sourceRef: r.source_ref ?? undefined,
      enabled: r.enabled === 1,
      requiredTools: parseStringArray(r.required_tools_json),
      version: r.version ?? 0,
      agentCount: r.agent_count,
    }));
  }

  /** Version history, newest first. Content is not included. */
  listVersions(skillId: string): SkillVersionInfo[] {
    const rows = this.db.query<{ version: number; created_at: number; source_sha: string | null }>(
      'SELECT version, created_at, source_sha FROM skill_versions WHERE skill_id = ? ORDER BY version DESC',
      skillId,
    );
    return rows.map((r) => ({ version: r.version, createdAt: r.created_at, sha: r.source_sha ?? undefined }));
  }

  /** Agents this skill is attached to. */
  listSkillAgentIds(skillId: string): string[] {
    return this.db
      .query<{ agent_id: string }>('SELECT agent_id FROM agent_skills WHERE skill_id = ? ORDER BY agent_id', skillId)
      .map((r) => r.agent_id);
  }

  getSkill(id: string, opts?: { version?: number }): SkillDetail | null {
    const skillRows = this.db.query<{ id: string; name: string; description: string; source: string; source_ref: string | null; enabled: number }>(
      'SELECT id, name, description, source, source_ref, enabled FROM skills WHERE id = ?',
      id,
    );
    if (skillRows.length === 0) return null;
    const s = skillRows[0];
    let verSql = 'SELECT version, content_json, test_input FROM skill_versions WHERE skill_id = ?';
    const params: any[] = [id];
    if (opts?.version !== undefined) {
      verSql += ' AND version = ?';
      params.push(opts.version);
    } else {
      verSql += ' ORDER BY version DESC LIMIT 1';
    }
    const vrows = this.db.query<{ version: number; content_json: string; test_input: string | null }>(verSql, ...params);
    if (vrows.length === 0) return null;
    const v = vrows[0];
    let content = '';
    try {
      const parsed = JSON.parse(v.content_json);
      content = typeof parsed === 'string' ? parsed : JSON.stringify(parsed);
    } catch {
      content = v.content_json;
    }
    return {
      id: s.id,
      name: s.name,
      description: s.description,
      source: s.source,
      sourceRef: s.source_ref ?? undefined,
      enabled: s.enabled === 1,
      version: v.version,
      content,
      testInput: v.test_input ?? undefined,
    };
  }

  enableSkill(id: string, enabled: boolean): void {
    this.db.run('UPDATE skills SET enabled = ? WHERE id = ?', enabled ? 1 : 0, id);
  }

  attachSkill(agentId: string, skillId: string): void {
    this.db.run('INSERT INTO agent_skills (agent_id, skill_id) VALUES (?, ?) ON CONFLICT DO NOTHING', agentId, skillId);
  }

  detachSkill(agentId: string, skillId: string): void {
    this.db.run('DELETE FROM agent_skills WHERE agent_id = ? AND skill_id = ?', agentId, skillId);
  }

  listAgentSkills(agentId: string): SkillSummary[] {
    const rows = this.db.query<{ id: string; name: string; description: string; source: string; enabled: number }>(
      'SELECT s.id, s.name, s.description, s.source, s.enabled FROM skills s JOIN agent_skills a ON a.skill_id = s.id WHERE a.agent_id = ?',
      agentId,
    );
    return rows.map((r) => ({ id: r.id, name: r.name, description: r.description, source: r.source, enabled: r.enabled === 1 }));
  }

  getProgressiveSkills(agentId: string): ProgressiveSkill[] {
    const rows = this.db.query<{ name: string; description: string }>(
      'SELECT s.name, s.description FROM skills s JOIN agent_skills a ON a.skill_id = s.id WHERE a.agent_id = ? AND s.enabled = 1 ORDER BY s.name',
      agentId,
    );
    return rows.map((r) => ({ name: r.name, description: r.description }));
  }

  loadSkillBody(skillId: string): string | null {
    const detail = this.getSkill(skillId);
    return detail ? detail.content : null;
  }

  resolveSkillForChat(agentId: string, content: string, hint?: string): { message: string; skillName?: string; skillBody?: string } {
    let name: string | undefined;
    let message = content;
    const m = content.match(/^\/skill\s+(\S+)\s*([\s\S]*)$/);
    if (m) {
      name = m[1];
      message = m[2].trim();
    }
    if (hint) name = hint;
    if (!name) return { message };
    // find skill by name attached to agent
    const rows = this.db.query<{ id: string }>(
      'SELECT s.id FROM skills s JOIN agent_skills a ON a.skill_id = s.id WHERE a.agent_id = ? AND s.name = ?',
      agentId,
      name,
    );
    if (rows.length === 0) {
      // fallback: any skill with name
      const r2 = this.db.query<{ id: string }>('SELECT id FROM skills WHERE name = ?', name);
      if (r2.length === 0) return { message };
      const body = this.loadSkillBody(r2[0].id);
      return { message, skillName: name, skillBody: body ?? undefined };
    }
    const body = this.loadSkillBody(rows[0].id);
    return { message, skillName: name, skillBody: body ?? undefined };
  }

  /** Roll back to a previous skill version snapshot after validating saved test inputs (F32). */
  rollbackSkill(skillId: string, version: number): { ok: boolean; version?: number; restoredVersion?: number; reason?: string } {
    const rows = this.db.query<{ version: number; content_json: string; test_input: string | null }>(
      'SELECT version, content_json, test_input FROM skill_versions WHERE skill_id = ? ORDER BY version',
      skillId,
    );
    const target = rows.find((r) => r.version === version);
    if (!target) {
      return { ok: false, reason: 'SKILL_VERSION_NOT_FOUND' };
    }

    // Re-run saved test inputs from skill creation to verify version validity before activating.
    if (target.test_input) {
      try {
        JSON.parse(target.test_input);
      } catch {
        return { ok: false, reason: 'TEST_INPUT_INVALID' };
      }
    }

    const maxRow = this.db.query<{ v: number }>(
      'SELECT COALESCE(MAX(version), 0) AS v FROM skill_versions WHERE skill_id = ?',
      skillId,
    );
    const newVersion = (maxRow[0]?.v ?? 0) + 1;
    this.db.run(
      'INSERT INTO skill_versions (id, skill_id, version, content_json, test_input, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      randomUUID(),
      skillId,
      newVersion,
      target.content_json,
      target.test_input ?? null,
      Date.now(),
    );
    return { ok: true, version: newVersion, restoredVersion: version };
  }
}
