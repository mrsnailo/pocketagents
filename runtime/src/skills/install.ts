/**
 * Skills install and lifecycle: atomic install (import + enable + attach in
 * one transaction), enable/disable, update check and delete with detach
 * everywhere (settings-skills-mcp-spec §4.1/§6).
 */
import type { Db } from '../db/index.js';import { SkillManager } from './index.js';
import { ResolvedSkillSource, SkillResolveError } from './resolve.ts';
import { resolveSkillInput, ResolveSkillInput, SkillResolverOptions } from './resolver.ts';

export interface InstallSkillRequest {
  /** Resolved source descriptor (source/ref/sha) from skills.resolve. */
  source: ResolvedSkillSource['source'];
  ref: string;
  sha?: string;
  /** Skill names to install from the resolved source. */
  names: string[];
  /** Agents to attach every installed skill to. */
  agentIds: string[];
}

export interface InstalledSkill {
  skillId: string;
  name: string;
  version: number;
}

export class SkillInstaller {
  private db: Db;
  private skills: SkillManager;
  private resolverOptions: SkillResolverOptions;
  /** Recently resolved sources, keyed by source|ref|sha, so skills.install
   * installs exactly the bytes the owner previewed. Bounded to 8 entries. */
  private resolveCache = new Map<string, ResolvedSkillSource>();

  constructor(db: Db, skills: SkillManager, resolverOptions: SkillResolverOptions) {
    this.db = db;
    this.skills = skills;
    this.resolverOptions = resolverOptions;
  }

  private cacheKey(source: ResolvedSkillSource['source'], ref: string, sha?: string): string {
    return `${source}|${ref}|${sha ?? ''}`;
  }

  async resolve(input: ResolveSkillInput): Promise<ResolvedSkillSource> {
    const resolved = await resolveSkillInput(input, this.resolverOptions);
    this.rememberResolved(resolved);
    return resolved;
  }

  rememberResolved(resolved: ResolvedSkillSource): void {
    this.resolveCache.set(this.cacheKey(resolved.source, resolved.ref, resolved.sha), resolved);
    if (this.resolveCache.size > 8) {
      const oldest = this.resolveCache.keys().next().value;
      if (oldest !== undefined) this.resolveCache.delete(oldest);
    }
  }

  /**
   * Atomic install: every requested skill is imported (pinned to sha),
   * enabled and attached inside one transaction. A failure midway leaves
   * no partial skills behind.
   */
  installSkills(resolved: ResolvedSkillSource, req: InstallSkillRequest): InstalledSkill[] {
    if (req.names.length === 0) throw new SkillResolveError('SKILL_INSTALL_EMPTY');
    const installed: InstalledSkill[] = [];
    this.db.transaction(() => {
      for (const name of req.names) {
        const content = resolved.contents.get(name);
        if (content === undefined) throw new SkillResolveError('SKILL_NAME_NOT_IN_SOURCE', name);
        const preview = resolved.items.find((i) => i.name === name);
        if (!preview || !preview.valid) throw new SkillResolveError('SKILL_INVALID', name);
        // importSkill upserts by name and appends a new version snapshot.
        // `source` keeps the original link (or 'paste') so checkUpdate can
        // re-resolve; `sourceRef` carries the branch/version label.
        const result = this.skills.importSkill({
          name,
          description: preview.description,
          // Pasted text is its own source: never store the body as a "link".
          source: resolved.source === 'paste' ? 'paste' : (resolved.input ?? resolved.source),
          sourceRef: resolved.ref,
          content,
        });
        this.skills.enableSkill(result.skillId, true);
        const maxRow = this.db.query<{ v: number }>('SELECT COALESCE(MAX(version), 0) AS v FROM skill_versions WHERE skill_id = ?', result.skillId);
        this.db.run('UPDATE skill_versions SET source_sha = ? WHERE skill_id = ? AND version = ?', resolved.sha ?? null, result.skillId, maxRow[0]?.v ?? result.version);
        this.db.run('UPDATE skills SET required_tools_json = ? WHERE id = ?', JSON.stringify(preview.requiredTools), result.skillId);
        for (const agentId of req.agentIds) {
          this.skills.attachSkill(agentId, result.skillId);
        }
        installed.push({ skillId: result.skillId, name, version: result.version });
      }
    });
    return installed;
  }

  /** Install from a previously resolved source (the skills.install RPC path). */
  installFromDescriptor(req: InstallSkillRequest): InstalledSkill[] {
    const resolved = this.resolveCache.get(this.cacheKey(req.source, req.ref, req.sha));
    if (!resolved) throw new SkillResolveError('SKILL_RESOLVE_EXPIRED');
    return this.installSkills(resolved, req);
  }

  setEnabled(skillId: string, enabled: boolean): void {
    const rows = this.db.query<{ id: string }>('SELECT id FROM skills WHERE id = ?', skillId);
    if (rows.length === 0) throw new Error('SKILL_NOT_FOUND');
    this.skills.enableSkill(skillId, enabled);
  }

  /** Re-resolve the stored source and compare the pinned SHA/version. */
  async checkUpdate(skillId: string): Promise<{ skillId: string; updateAvailable: boolean; currentSha?: string; latestSha?: string; latestVersion?: string }> {
    const rows = this.db.query<{ source: string; source_ref: string | null }>('SELECT source, source_ref FROM skills WHERE id = ?', skillId);
    if (rows.length === 0) throw new Error('SKILL_NOT_FOUND');
    const skill = rows[0];
    const shaRows = this.db.query<{ source_sha: string | null }>(
      'SELECT source_sha FROM skill_versions WHERE skill_id = ? ORDER BY version DESC LIMIT 1',
      skillId,
    );
    const currentSha = shaRows[0]?.source_sha ?? undefined;
    // Pasted text and skills an agent wrote (R6) have no source to update from.
    if (skill.source === 'paste' || skill.source.startsWith('agent:')) {
      return { skillId, updateAvailable: false, currentSha };
    }
    const resolved = await this.resolve({ url: skill.source });
    const latest = resolved.sha;
    return { skillId, updateAvailable: latest !== undefined && latest !== currentSha, currentSha, latestSha: latest, latestVersion: resolved.ref };
  }

  /** Delete a skill: detached everywhere first, versions cascade. */
  deleteSkill(skillId: string): void {
    this.db.transaction(() => {
      this.db.run('DELETE FROM agent_skills WHERE skill_id = ?', skillId);
      this.db.run('DELETE FROM skills WHERE id = ?', skillId);
    });
  }
}

