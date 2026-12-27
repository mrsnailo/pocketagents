/**
 * R6 self-setup: the bundled `setup` server ("Self-setup" in an agent's built-in tools). An
 * agent proposes a change to its own setup and the owner approves every one:
 *
 *   skill_create / skill_update   a skill (text only) attached to the agent
 *   mcp_add                       a remote MCP server attached to the agent
 *   agent_request_tools           built-in tools or connected apps for the agent
 *   job_create / job_stop         a background job of the agent (R4 scheduled runs)
 *   job_list                      read only
 *
 * Every writing tool is kind-scoped (`setup_*` approvals, see ToolGateway): only an approval
 * of exactly its kind, raised for this agent and chat, lets it run, and the handler applies
 * exactly what that approval showed. There is no task scope and no "always allow"; scheduled
 * runs never get these tools (scheduler/runs.ts).
 */
import { createHash } from 'node:crypto';
import type { McpToolDefinition, BundledToolContext } from '../mcp/index.js';
import type { PreparedApproval } from '../tools/gateway.ts';
import type { Approval } from '../approval/index.js';
import type { SkillManager } from '../skills/index.js';
import type { Db } from '../db/index.js';
import type { BridgeFrameExtension } from '../bridge/extensions.ts';
import { SetupChangeStore, type SetupChange } from './changes.ts';
import { agentSkillSource, checkSkillDraft, skillBody, skillMaker, skillMarkdown } from './skill-text.ts';
import { lineDiff } from './diff.ts';
import { connectTools } from './connect.ts';
import { jobTools, type JobsAccess } from './jobs.ts';
import type { McpManager } from '../mcp/index.js';

export const SETUP_SERVER_NAME = 'setup';
/** Prefix of every self-setup approval kind. */
export const SETUP_KIND_PREFIX = 'setup_';

export interface SetupToolRegistration {
  tool: string;
  sideEffecting: boolean;
  mutatesProject: boolean;
  approvalKind?: string;
}

/** Context a tool's ask is built with. */
export interface SetupAskContext {
  agentId: string;
  sessionId?: string;
  agentName?: string;
  /** Sources of untrusted content already in the chat (R2 labels): web, browser, mcp:<name>, mail. */
  untrustedSources: string[];
}

/** Context a tool runs with once approved. */
export interface SetupApplyContext {
  agentId: string;
  sessionId?: string;
  projectId?: string;
  approvalId: string;
}

interface SetupTool {
  definition: McpToolDefinition;
  /** Approval kind; absent for read-only tools. */
  kind?: string;
  /** The ask (title and what the owner reviews), or the fault in words the model can act on. */
  prepare?(args: Record<string, unknown>, ctx: SetupAskContext): Promise<{ summary: string; payload: Record<string, unknown> } | { error: string }> | { summary: string; payload: Record<string, unknown> } | { error: string };
  /** Apply exactly what the owner approved. */
  apply?(payload: Record<string, unknown>, ctx: SetupApplyContext): Promise<unknown> | unknown;
  /** Read-only tools. */
  read?(args: Record<string, unknown>, ctx: { agentId: string; sessionId?: string }): Promise<unknown> | unknown;
}

export interface SetupDeps {
  /** The global database (skills, MCP servers, grants, the change record). */
  db: Db;
  skills: SkillManager;
  changes: SetupChangeStore;
  /** A decided approval, by id. */
  approval(approvalId: string): Approval | undefined;
  agentName(agentId: string): string | undefined;
  projectOfSession(sessionId: string): string | undefined;
  /** A change was applied (Settings and skill lists refresh). */
  onChange?(change: SetupChange): void;
  /** MCP servers and grants (`mcp_add`, `agent_request_tools`). */
  mcp?: McpManager;
  /** Debug builds: plain HTTP to the phone itself is allowed for `mcp_add`. */
  allowLoopbackHttp?: () => boolean;
  /** Tests: fetch for the first connection after `mcp_add`. */
  mcpFetch?: typeof fetch;
  /** Jobs (`job_create`, `job_list`, `job_stop`): every project's job store. */
  jobs?: JobsAccess;
}

/** Stable digest of a call's arguments: the approval binds to exactly these. */
export function argsDigest(tool: string, args: Record<string, unknown>): string {
  const canonical = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(canonical);
    if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]));
    return v;
  };
  return createHash('sha256').update(`${tool}\n${JSON.stringify(canonical(args ?? {}))}`).digest('hex');
}

export function isSetupKind(kind: string | undefined): boolean {
  return typeof kind === 'string' && kind.startsWith(SETUP_KIND_PREFIX);
}

const ERROR = (code: string, message: string) => ({ ok: false, error: code, message });

function skillTools(deps: SetupDeps): SetupTool[] {
  const byName = (name: string) => deps.skills.listSkills().find((s) => s.name === name);
  return [
    {
      kind: 'setup_skill_create',
      definition: {
        name: 'skill_create',
        description: 'Propose a new skill for yourself (Agent Skills format). The owner reviews the full text and approves; then it is attached to you. Text only.',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'lowercase-with-hyphens, at most 64 characters' },
            description: { type: 'string', description: 'What it does and when to use it, at most 1024 characters' },
            body: { type: 'string', description: 'Markdown instructions, at most 500 lines' },
          },
          required: ['name', 'description', 'body'],
        },
      },
      prepare(args, ctx) {
        const checked = checkSkillDraft(args);
        if ('fault' in checked) return { error: `INVALID_ARGUMENT: ${checked.fault}` };
        const { draft } = checked;
        const existing = byName(draft.name);
        if (existing) {
          return skillMaker(existing.source) === ctx.agentId
            ? { error: `SKILL_EXISTS: you already made the skill "${draft.name}"; use skill_update to change it` }
            : { error: `SKILL_EXISTS: a skill named "${draft.name}" already exists; choose another name` };
        }
        const content = skillMarkdown(draft);
        return {
          summary: `${ctx.agentName ?? 'Your agent'} wants to create the skill ${draft.name}`,
          payload: { name: draft.name, description: draft.description, content, lineCount: draft.body.split('\n').length },
        };
      },
      apply(payload, ctx) {
        const name = String(payload.name);
        if (byName(name)) return ERROR('SKILL_EXISTS', `A skill named "${name}" was created meanwhile; nothing was changed.`);
        const content = String(payload.content);
        const result = deps.db.transaction(() => {
          const imported = deps.skills.importSkill({ name, description: String(payload.description), source: agentSkillSource(ctx.agentId), content });
          deps.skills.enableSkill(imported.skillId, true);
          deps.skills.attachSkill(ctx.agentId, imported.skillId);
          return imported;
        });
        const change = deps.changes.record({
          agentId: ctx.agentId, sessionId: ctx.sessionId, projectId: ctx.projectId, approvalId: ctx.approvalId,
          kind: 'skill_create', targetId: result.skillId, title: `Created skill ${name}`, detail: { name, version: result.version },
        });
        deps.onChange?.(change);
        return { ok: true, skillId: result.skillId, version: result.version, text: `Created the skill "${name}" and attached it to you. It is in your skills list from the next message; read it with skill_read.` };
      },
    },
    {
      kind: 'setup_skill_update',
      definition: {
        name: 'skill_update',
        description: 'Propose a new version of a skill you made. The owner sees the diff and approves.',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Name of a skill you made' },
            description: { type: 'string', description: 'New description; omit to keep it' },
            body: { type: 'string', description: 'The whole new Markdown body, at most 500 lines' },
          },
          required: ['name', 'body'],
        },
      },
      prepare(args, ctx) {
        const name = typeof args.name === 'string' ? args.name.trim() : '';
        const existing = name ? byName(name) : undefined;
        if (!existing) return { error: `SKILL_NOT_FOUND: no skill is named "${name.slice(0, 80)}"` };
        if (skillMaker(existing.source) !== ctx.agentId) return { error: `SKILL_NOT_YOURS: "${name}" was not made by you; you can only update skills you created` };
        const current = deps.skills.getSkill(existing.id);
        if (!current) return { error: 'SKILL_NOT_FOUND' };
        const checked = checkSkillDraft({ ...args, description: typeof args.description === 'string' && args.description.trim() ? args.description : current.description });
        if ('fault' in checked) return { error: `INVALID_ARGUMENT: ${checked.fault}` };
        const content = skillMarkdown(checked.draft);
        if (content === current.content) return { error: 'NO_CHANGE: the new text is the same as the current version' };
        const diff = lineDiff(current.content, content);
        return {
          summary: `${ctx.agentName ?? 'Your agent'} wants to change the skill ${name}`,
          payload: {
            skillId: existing.id, name, fromVersion: current.version, description: checked.draft.description, content,
            diff: diff.lines, added: diff.added, removed: diff.removed, lineCount: checked.draft.body.split('\n').length,
          },
        };
      },
      apply(payload, ctx) {
        const skillId = String(payload.skillId);
        const current = deps.skills.getSkill(skillId);
        if (!current) return ERROR('SKILL_NOT_FOUND', 'The skill was deleted meanwhile; nothing was changed.');
        if (current.version !== payload.fromVersion) return ERROR('SKILL_CHANGED', 'The skill changed since the owner reviewed this; nothing was changed. Read it again and propose the update anew.');
        const result = deps.skills.importSkill({ name: current.name, description: String(payload.description), source: current.source, sourceRef: current.sourceRef, content: String(payload.content) });
        const change = deps.changes.record({
          agentId: ctx.agentId, sessionId: ctx.sessionId, projectId: ctx.projectId, approvalId: ctx.approvalId,
          kind: 'skill_update', targetId: skillId, title: `Changed skill ${current.name}`,
          detail: { name: current.name, fromVersion: current.version, toVersion: result.version, fromDescription: current.description },
        });
        deps.onChange?.(change);
        return { ok: true, version: result.version, text: `Updated the skill "${current.name}" to version ${result.version}.` };
      },
    },
  ];
}

export function createSetupTools(deps: SetupDeps, extra: SetupTool[] = []) {
  let broadcast: ((type: string, payload: unknown) => void) | undefined;
  const ownerHook = deps.onChange;
  // Every applied change and every undo reaches the app's open screens.
  deps = { ...deps, onChange: (change) => { ownerHook?.(change); broadcast?.('setup.changed', { change }); } };
  const tools = [
    ...skillTools(deps),
    ...(deps.mcp ? connectTools({ mcp: deps.mcp, changes: deps.changes, allowLoopbackHttp: deps.allowLoopbackHttp, fetchImpl: deps.mcpFetch, onChange: deps.onChange }) : []),
    ...(deps.jobs ? jobTools({ jobs: deps.jobs, changes: deps.changes, onChange: deps.onChange }) : []),
    ...extra,
  ];
  /** Approvals already applied: one approval, one change. */
  const used = new Set<string>();
  const byTool = new Map(tools.map((t) => [t.definition.name, t]));

  deps.changes.registerUndo('skill_create', (change) => {
    const skillId = change.targetId ?? '';
    const skill = deps.skills.getSkill(skillId);
    if (!skill) return; // already gone: undone in effect
    deps.db.transaction(() => {
      deps.db.run('DELETE FROM agent_skills WHERE skill_id = ?', skillId);
      deps.db.run('DELETE FROM skills WHERE id = ?', skillId);
    });
  });
  deps.changes.registerUndo('skill_update', (change) => {
    const skillId = change.targetId ?? '';
    const from = Number(change.detail.fromVersion);
    if (!deps.skills.getSkill(skillId)) throw new Error('SKILL_NOT_FOUND');
    const previous = deps.skills.getSkill(skillId, { version: from });
    if (!previous) throw new Error('SKILL_VERSION_NOT_FOUND');
    const restored = deps.skills.rollbackSkill(skillId, from);
    if (!restored.ok) throw new Error(restored.reason ?? 'ROLLBACK_FAILED');
    const description = typeof change.detail.fromDescription === 'string' ? change.detail.fromDescription : previous.description;
    deps.db.run('UPDATE skills SET description = ? WHERE id = ?', description, skillId);
  });

  const registrations: SetupToolRegistration[] = tools.map((t) => ({
    tool: t.definition.name,
    sideEffecting: t.kind !== undefined,
    mutatesProject: false,
    ...(t.kind ? { approvalKind: t.kind } : {}),
  }));

  async function buildApproval(
    tool: string,
    args: Record<string, unknown>,
    ctx: { agentId?: string; sessionId?: string; agentName?: string; untrustedSources?: string[] },
  ): Promise<PreparedApproval | { error: string } | null> {
    const spec = byTool.get(tool);
    if (!spec?.kind || !spec.prepare) return null;
    if (!ctx.agentId) return { error: 'SETUP_NEEDS_AGENT' };
    const agentName = ctx.agentName ?? deps.agentName(ctx.agentId);
    const untrusted = [...new Set(ctx.untrustedSources ?? [])].slice(0, 6);
    const prepared = await spec.prepare(args, { agentId: ctx.agentId, sessionId: ctx.sessionId, agentName, untrustedSources: untrusted });
    if ('error' in prepared) return prepared;
    return {
      kind: spec.kind,
      toolName: tool,
      summary: prepared.summary,
      payload: {
        ...prepared.payload,
        agentId: ctx.agentId,
        ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
        ...(agentName ? { agentName } : {}),
        why: typeof args.why === 'string' ? args.why.trim().slice(0, 500) : undefined,
        untrusted,
        digest: argsDigest(tool, args),
      },
    };
  }

  async function handler(tool: string, args: Record<string, unknown>, ctx: BundledToolContext): Promise<unknown> {
    const spec = byTool.get(tool);
    if (!spec) return ERROR('UNKNOWN_TOOL', `Unknown self-setup tool: ${tool}`);
    const agentId = ctx.agentId ?? '';
    if (!agentId) return ERROR('SETUP_NEEDS_AGENT', 'Self-setup tools run only for an agent.');
    try {
      if (!spec.kind) return await spec.read?.(args ?? {}, { agentId, sessionId: ctx.sessionId });
      // Defence in depth: the gateway already checked kind, agent and chat.
      const approval = ctx.approvalId ? deps.approval(ctx.approvalId) : undefined;
      const payload = (approval?.payload ?? {}) as Record<string, unknown>;
      if (!approval || approval.status !== 'approved' || approval.kind !== spec.kind || payload.agentId !== agentId) {
        return ERROR('APPROVAL_REQUIRED', 'This change needs the owner\'s approval.');
      }
      if (payload.digest !== argsDigest(tool, args ?? {})) return ERROR('APPROVAL_MISMATCH', 'The approval was for different arguments.');
      if (used.has(approval.approvalId)) return ERROR('APPROVAL_USED', 'This approval was already used.');
      used.add(approval.approvalId);
      const projectId = ctx.sessionId ? deps.projectOfSession(ctx.sessionId) : undefined;
      return await spec.apply!(payload, { agentId, sessionId: ctx.sessionId, projectId, approvalId: approval.approvalId });
    } catch (e) {
      return ERROR('SETUP_FAILED', e instanceof Error ? e.message : String(e));
    }
  }

  /** `setup.changes.list` (read) and `setup.changes.undo` (owner). */
  const extension: BridgeFrameExtension = {
    async handleFrame(conn, type, payload) {
      const p = (payload ?? {}) as { limit?: unknown; agentId?: unknown; id?: unknown };
      switch (type) {
        case 'setup.changes.list': {
          const changes = deps.changes.list({
            ...(typeof p.limit === 'number' ? { limit: p.limit } : {}),
            ...(typeof p.agentId === 'string' && p.agentId ? { agentId: p.agentId } : {}),
          });
          conn.send('setup.changes', { changes });
          return true;
        }
        case 'setup.changes.undo': {
          const id = typeof p.id === 'string' ? p.id : '';
          const result = await deps.changes.undo(id);
          if (result.ok) {
            conn.send('setup.changes.undone', { id, ok: true, change: result.change });
            broadcast?.('setup.changed', { change: result.change, undone: true });
          } else {
            conn.send('setup.changes.undone', { id, ok: false, reason: result.reason });
          }
          return true;
        }
        default:
          return false;
      }
    },
  };

  return {
    definitions: tools.map((t) => t.definition),
    registrations,
    buildApproval,
    handler,
    extension,
    setBroadcast(fn: (type: string, payload: unknown) => void) { broadcast = fn; },
  };
}

export type { SetupTool };
export { skillBody };
