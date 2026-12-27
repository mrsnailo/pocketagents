import { randomUUID } from 'node:crypto';
import type { Db } from '../db/index.js';
import { canonicalModelGroup } from '../router/index.js';
import { validateAgentModel } from '../router/models.ts';
import type { AgentPayload, AgentsCreatePayload } from '../../../shared/types/frames.js';

export const AGENT_NAME_MAX = 40;
export const AGENT_DESCRIPTION_MAX = 200;
export const AGENT_INSTRUCTIONS_MAX = 20_000;
const AVATAR_FIELD_MAX = 64;
const APPROVAL_MODES = ['ask_first', 'accept_edits', 'plan_only'] as const;

/** Used when the owner leaves instructions blank; mirrors the built-in safety posture. */
export const DEFAULT_AGENT_INSTRUCTIONS =
  'Help the owner with their requests. State uncertainty and distinguish facts from assumptions. ' +
  'Ask before actions with side effects. Do not claim work was completed unless a tool result confirms it.';

export type AgentCreateError =
  | 'NAME_REQUIRED' | 'NAME_TOO_LONG' | 'NAME_TAKEN'
  | 'DESCRIPTION_TOO_LONG' | 'INSTRUCTIONS_TOO_LONG'
  | 'INVALID_AGENT_CONFIG' | 'INVALID_APPROVAL_MODE' | 'PROJECT_NOT_FOUND';

export type AgentDeleteError = 'AGENT_ID_REQUIRED' | 'AGENT_NOT_FOUND' | 'LAST_AGENT';

interface AgentRow {
  id: string; name: string; description: string; instructions: string; config_json: string;
  approval_mode: string; enabled: number; created_at: number; updated_at: number;
}

export const AGENT_COLUMNS = 'id, name, description, instructions, config_json, approval_mode, enabled, created_at, updated_at';

export function agentRowToPayload(r: AgentRow): AgentPayload {
  return {
    id: r.id, name: r.name, description: r.description, instructions: r.instructions,
    configJson: r.config_json, approvalMode: r.approval_mode as AgentPayload['approvalMode'],
    enabled: r.enabled === 1, createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

const length = (s: string) => [...s].length;
const nameKey = (s: string) => s.normalize('NFC').toLocaleLowerCase();

/** Build the stored config object from the optional config document plus convenience fields. */
function buildConfig(input: AgentsCreatePayload): Record<string, unknown> {
  let config: Record<string, unknown> = {};
  if (input.configJson !== undefined) {
    if (typeof input.configJson !== 'string') throw new Error('INVALID_AGENT_CONFIG');
    const parsed: unknown = JSON.parse(input.configJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('INVALID_AGENT_CONFIG');
    config = parsed as Record<string, unknown>;
  }
  const group = canonicalModelGroup(input.modelGroup ?? config.modelGroup ?? '@fast');
  if (!group) throw new Error('INVALID_AGENT_CONFIG');
  config.modelGroup = group;
  if ('model' in config) config.model = validateAgentModel(config.model);
  if (input.avatar !== undefined) {
    const avatar = input.avatar as unknown;
    if (!avatar || typeof avatar !== 'object' || Array.isArray(avatar)) throw new Error('INVALID_AGENT_CONFIG');
    for (const [field, key] of [['style', 'avatarStyle'], ['seed', 'avatarSeed']] as const) {
      const value = (avatar as Record<string, unknown>)[field];
      if (value === undefined) continue;
      if (typeof value !== 'string' || !value.trim() || value.length > AVATAR_FIELD_MAX) throw new Error('INVALID_AGENT_CONFIG');
      config[key] = value.trim();
    }
  }
  return config;
}

/**
 * Validate and insert a new agent profile into `projectId`. Names are trimmed,
 * required, at most [AGENT_NAME_MAX] characters and unique per project ignoring case.
 */
export function createAgent(
  db: Db, projectId: string, input: AgentsCreatePayload, now = Date.now(),
): { ok: true; agent: AgentPayload } | { ok: false; reason: AgentCreateError } {
  const name = typeof input?.name === 'string' ? input.name.trim() : '';
  if (!name) return { ok: false, reason: 'NAME_REQUIRED' };
  if (length(name) > AGENT_NAME_MAX) return { ok: false, reason: 'NAME_TOO_LONG' };
  const description = typeof input.description === 'string' ? input.description.trim() : '';
  if (length(description) > AGENT_DESCRIPTION_MAX) return { ok: false, reason: 'DESCRIPTION_TOO_LONG' };
  const instructions = (typeof input.instructions === 'string' ? input.instructions.trim() : '') || DEFAULT_AGENT_INSTRUCTIONS;
  if (length(instructions) > AGENT_INSTRUCTIONS_MAX) return { ok: false, reason: 'INSTRUCTIONS_TOO_LONG' };
  const approvalMode = input.approvalMode ?? 'ask_first';
  if (!(APPROVAL_MODES as readonly string[]).includes(approvalMode)) return { ok: false, reason: 'INVALID_APPROVAL_MODE' };
  let config: Record<string, unknown>;
  try { config = buildConfig(input); } catch { return { ok: false, reason: 'INVALID_AGENT_CONFIG' }; }

  return db.transaction(() => {
    if (!db.query<{ id: string }>('SELECT id FROM projects WHERE id = ?', projectId)[0]) {
      return { ok: false as const, reason: 'PROJECT_NOT_FOUND' as const };
    }
    const key = nameKey(name);
    const taken = db.query<{ name: string }>('SELECT name FROM agents WHERE project_id = ?', projectId)
      .some((row) => nameKey(row.name.trim()) === key);
    if (taken) return { ok: false as const, reason: 'NAME_TAKEN' as const };
    const id = `agent-${randomUUID()}`;
    db.run(
      `INSERT INTO agents
       (id, project_id, name, description, instructions, config_json, approval_mode, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      id, projectId, name, description, instructions, JSON.stringify(config), approvalMode, now, now,
    );
    const row = db.query<AgentRow>(`SELECT ${AGENT_COLUMNS} FROM agents WHERE id = ?`, id)[0];
    return { ok: true as const, agent: agentRowToPayload(row) };
  });
}

/**
 * Delete an agent and its conversations. Sessions are removed from every given
 * project database (messages cascade), together with the agent's schedules and
 * handoff; the agent row then goes, cascading skill/MCP grants and pre-auths.
 * Tasks, runs, approvals and usage stay as the audit trail. The last remaining
 * agent cannot be deleted.
 */
export function deleteAgent(
  globalDb: Db, agentId: string, projectDbs: Db[],
): { ok: true; deletedSessions: number } | { ok: false; reason: AgentDeleteError } {
  if (typeof agentId !== 'string' || !agentId) return { ok: false, reason: 'AGENT_ID_REQUIRED' };
  if (!globalDb.query<{ id: string }>('SELECT id FROM agents WHERE id = ?', agentId)[0]) return { ok: false, reason: 'AGENT_NOT_FOUND' };
  if ((globalDb.query<{ count: number }>('SELECT COUNT(*) AS count FROM agents')[0]?.count ?? 0) <= 1) {
    return { ok: false, reason: 'LAST_AGENT' };
  }
  let deletedSessions = 0;
  for (const db of new Set(projectDbs)) {
    deletedSessions += db.transaction(() => {
      const count = db.query<{ count: number }>('SELECT COUNT(*) AS count FROM sessions WHERE agent_id = ?', agentId)[0]?.count ?? 0;
      db.run('DELETE FROM sessions WHERE agent_id = ?', agentId);
      db.run('DELETE FROM schedules WHERE agent_id = ?', agentId);
      db.run('DELETE FROM handoffs WHERE agent_id = ?', agentId);
      return count;
    });
  }
  globalDb.run('DELETE FROM agents WHERE id = ?', agentId);
  return { ok: true, deletedSessions };
}
