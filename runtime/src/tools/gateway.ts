import type { Db } from '../db/index.js';
import type { McpManager, McpToolDefinition, McpToolResult, ToolCallContext } from '../mcp/index.js';
import { riskFromAnnotations } from '../mcp/risk.js';
import type { UsageManager } from '../usage/index.js';
import type { ApprovalManager } from '../approval/index.js';
import type { ConfigManager } from '../config/index.js';
import { untrustedNonce, untrustedSource, withUntrustedNonce } from './untrusted.ts';

export function isToolSideEffecting(toolName: string): boolean {
  const lower = toolName.toLowerCase();
  if (
    lower.startsWith('read_') ||
    lower.startsWith('get_') ||
    lower.startsWith('list_') ||
    lower.startsWith('search_') ||
    lower.startsWith('find_') ||
    lower.startsWith('query_') ||
    lower === 'read' ||
    lower === 'search' ||
    lower === 'list' ||
    lower === 'query' ||
    lower === 'web_search'
  ) {
    return false;
  }
  return true;
}

export interface ToolSearchResult {
  tools: McpToolDefinition[];
}

export interface ToolCallResult {
  ok: boolean;
  status: 'ok' | 'error' | 'timeout' | 'unknown';
  serverId?: string;
  tool?: string;
  result?: unknown;
  error?: string;
  /**
   * R2: set when the output comes from outside the phone (browser, web search, a connected
   * MCP server). The caller labels the model-facing text with this source and nonce; the
   * browser server has already labelled its page text with the same nonce.
   */
  untrusted?: { source: string; nonce: string };
}

export interface ToolGatewayConfig {
  db: Db;
  mcpManager: McpManager;
  usageManager: UsageManager;
  approvalManager?: ApprovalManager;
  configManager?: ConfigManager;
  /** Maximum cost (USD) allowed for a single tool call. Undefined = no per-call ceiling. */
  costCeilingUsd?: number;
  /** Default purpose recorded for tool call usage/audit. */
  defaultPurpose?: 'chat' | 'job' | 'sub_agent' | 'embedding' | 'other';
}

/** Registration-authoritative classification of a tool (DR3). */
export interface ToolRegistration {
  serverId: string;
  /** Whether the call mutates state / has side effects. Defaults to true when unregistered. */
  sideEffecting: boolean;
  /** Whether the call targets the active project workspace. */
  mutatesProject: boolean;
  /**
   * Kind-scoped approval (G3): only an approval of exactly this kind, bound to the
   * calling agent/session, authorizes the tool. A generic `tool_call` or browser
   * approval never does, and these kinds never authorize any other tool.
   */
  approvalKind?: string;
  /** Per-call deadline for this tool when the caller sets none (network tools). */
  timeoutMs?: number;
}

/** Approval kinds that only authorize tools registered with the same `approvalKind`. */
export function isKindScopedApproval(kind: string | undefined): boolean {
  return typeof kind === 'string' && (kind.startsWith('git_') || kind.startsWith('github_') || kind.startsWith('setup_'));
}

/** A kind-scoped approval covers a call when kinds match and it names the same agent/session. */
export function kindScopedApprovalCovers(
  approval: { kind?: string; payload?: unknown },
  requiredKind: string | undefined,
  agentId: string,
  sessionId: string | undefined,
): boolean {
  if (requiredKind === undefined || approval.kind !== requiredKind) return false;
  const payload = approval.payload && typeof approval.payload === 'object' ? approval.payload as { agentId?: unknown; sessionId?: unknown } : {};
  if ((typeof payload.agentId === 'string' ? payload.agentId : '') !== (agentId || '')) return false;
  if (payload.sessionId !== undefined && payload.sessionId !== sessionId) return false;
  return true;
}

/** Owner-facing ask a tool's server builds for one call (kind, human copy, binding payload). */
export interface PreparedApproval {
  kind: string;
  toolName: string;
  summary: string;
  payload: Record<string, unknown>;
  policy?: string;
}

/** What a server's ask builder knows about the call. */
export interface ApprovalBuildContext {
  agentId?: string;
  sessionId?: string;
  agentName?: string;
  signal?: AbortSignal;
  /** R6: sources of untrusted content already in the chat (web, browser, mail, mcp:<name>). */
  untrustedSources?: string[];
}

/**
 * Builds the ask for a side-effecting call before it is requested, or refuses the call
 * outright (`{ error }`, e.g. nothing to push) so the owner is never asked for a no-op.
 * Null falls back to the generic `tool_call` ask.
 */
export type ApprovalBuilder = (
  tool: string,
  args: Record<string, unknown>,
  ctx: ApprovalBuildContext,
) => Promise<PreparedApproval | { error: string } | null>;

/**
 * Task-scoped approval resolver (B7 §3.2, owner decision M47): returns the
 * approvalId of an already-decided scope covering this call, or null.
 */
export type ApprovalScopeResolver = (
  tool: string,
  args: Record<string, unknown>,
  ctx: { agentId?: string; sessionId?: string },
) => string | null;

export class ToolGateway {
  private approvalScopes = new Map<string, ApprovalScopeResolver>();
  private approvalBuilders = new Map<string, ApprovalBuilder>();
  private db: Db;
  private mcpManager: McpManager;
  private usageManager: UsageManager;
  private approvalManager?: ApprovalManager;
  private configManager?: ConfigManager;
  private costCeilingUsd: number | undefined;
  private defaultPurpose: 'chat' | 'job' | 'sub_agent' | 'embedding' | 'other';
  /** Registration-authoritative tool classification (DR3). Keyed by tool name. */
  private toolRegistry: Map<string, ToolRegistration> = new Map();

  constructor(config: ToolGatewayConfig) {
    this.db = config.db;
    this.mcpManager = config.mcpManager;
    this.usageManager = config.usageManager;
    this.approvalManager = config.approvalManager;
    this.configManager = config.configManager;
    this.costCeilingUsd = config.costCeilingUsd;
    this.defaultPurpose = config.defaultPurpose ?? 'job';
  }

  private toolKey(serverId: string, tool: string): string {
    return `${serverId}:${tool}`;
  }

  /**
   * Register a tool's classification. Registration is authoritative: callTool
   * derives side-effecting from registration, never from caller opts.
   * Unregistered (unknown) tool names default to side-effecting (approval-required).
   * Keyed by (serverId, tool) so one server cannot exempt another's tool name.
   */
  registerTool(serverId: string, tool: string, registration: { sideEffecting: boolean; mutatesProject: boolean; approvalKind?: string; timeoutMs?: number }): void {
    this.toolRegistry.set(this.toolKey(serverId, tool), { serverId, ...registration });
  }

  /**
   * Register tools discovered from a remote MCP server. Risk comes from the
   * tool's own annotations and fails closed (G8a.4): only
   * `annotations.readOnlyHint === true` counts as read; everything else is
   * write/external and always asks. External tools never mutate the project.
   */
  registerToolsFromAnnotations(serverId: string, tools: McpToolDefinition[]): void {
    for (const tool of tools) {
      this.registerTool(serverId, tool.name, {
        sideEffecting: riskFromAnnotations(tool) === 'write',
        mutatesProject: false,
      });
    }
  }

  /** Register the ask builder for one server's kind-scoped tools (G3). */
  registerApprovalBuilder(serverId: string, builder: ApprovalBuilder): void {
    this.approvalBuilders.set(serverId, builder);
  }

  /** The ask for a call, a refusal, or null for the generic ask. Builder failures refuse. */
  async prepareApproval(
    serverId: string,
    tool: string,
    args: Record<string, unknown>,
    ctx: ApprovalBuildContext,
  ): Promise<PreparedApproval | { error: string } | null> {
    const builder = this.approvalBuilders.get(serverId);
    const requiredKind = this.toolRegistry.get(this.toolKey(serverId, tool))?.approvalKind;
    if (!builder) return requiredKind ? { error: 'APPROVAL_UNAVAILABLE' } : null;
    try {
      const prepared = await builder(tool, args, ctx);
      if (prepared && !('error' in prepared) && requiredKind !== undefined && prepared.kind !== requiredKind) {
        return { error: 'APPROVAL_KIND_MISMATCH' };
      }
      if (prepared === null && requiredKind !== undefined) return { error: 'APPROVAL_UNAVAILABLE' };
      return prepared;
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** Register the task-scoped approval resolver for one server (B7 §3.2). */
  registerApprovalScope(serverId: string, resolver: ApprovalScopeResolver): void {
    this.approvalScopes.set(serverId, resolver);
  }

  /**
   * Resolve an existing scoped approval for a call, or null. The returned id
   * is still validated by callTool's approval checks; a resolver can only
   * skip the per-call ask, never the approval requirement itself.
   */
  scopedApprovalFor(
    serverId: string,
    tool: string,
    args: Record<string, unknown>,
    ctx: { agentId?: string; sessionId?: string },
  ): string | null {
    const resolver = this.approvalScopes.get(serverId);
    if (!resolver) return null;
    try {
      const approvalId = resolver(tool, args, ctx);
      if (!approvalId || !this.approvalManager) return null;
      const approval = this.approvalManager.get(approvalId);
      if (!approval) return null;
      const decided = approval.status === 'approved' || (approval.status === 'edited' && approval.kind === 'browser_task');
      return decided ? approvalId : null;
    } catch {
      return null;
    }
  }

  /** Look up a tool's registration, if any. */
  toolRegistration(serverId: string, tool: string): ToolRegistration | undefined {
    return this.toolRegistry.get(this.toolKey(serverId, tool));
  }

  /** Discover all tools available to an agent, optionally filtered by a name/description query. */
  async searchTools(agentId: string, query?: string): Promise<ToolSearchResult> {
    const tools = await this.mcpManager.listToolsForAgent(agentId);
    if (!query) {
      return { tools };
    }
    const q = query.toLowerCase();
    const filtered = tools.filter(
      (t) =>
        t.name.toLowerCase().includes(q) ||
        (t.description ?? '').toLowerCase().includes(q),
    );
    return { tools: filtered };
  }

  /**
   * Execute a tool call with cost-ceiling and daily-cap enforcement.
   * Fail-closed: breaches are rejected without executing the tool, but an
   * immutable audit row is still recorded for the attempt.
   */
  async callTool(
    agentId: string,
    serverId: string,
    tool: string,
    args: Record<string, unknown>,
    opts: {
      costUsd?: number;
      purpose?: 'chat' | 'job' | 'sub_agent' | 'embedding' | 'other';
      approvalId?: string;
      signal?: AbortSignal;
      /** Active project workspace root the call targets, for audit isolation. */
      workspaceRoot?: string;
      /** Chat session the call belongs to (threaded to bundled handlers). */
      sessionId?: string;
      /** In-turn event sink (approval waits, browser card state). */
      notify?: ToolCallContext['notify'];
      /** Override the manager's per-call deadline (e.g. in-turn approval waits). */
      timeoutMs?: number;
    } = {},
  ): Promise<ToolCallResult> {
    const costUsd = Math.max(0, opts.costUsd ?? 0);
    const purpose = opts.purpose ?? this.defaultPurpose;
    const now = Date.now();
    const actor = agentId ? `agent:${agentId}` : 'system';
    const workspaceRoot = opts.workspaceRoot ?? process.cwd();

    // DR3: side-effecting classification comes from tool registration only.
    // Caller opts.isSideEffecting is removed; scoped to (serverId, tool) so
    // read-only tools on one server never exempt tools on another server.
    const registration = this.toolRegistry.get(this.toolKey(serverId, tool));
    const isSideEffect = registration?.sideEffecting ?? true;

    const recordAudit = (action: string, detail: Record<string, unknown>): void => {
      this.db.run(
        `INSERT INTO audit_log (ts, actor, action, entity_type, entity_id, detail_json) VALUES (?, ?, ?, ?, ?, ?)`,
        now,
        actor,
        action,
        'tool',
        tool,
        JSON.stringify({ ...detail, workspaceRoot }),
      );
    };

    // Enforce global tool enablement from settings
    if (this.configManager) {
      const enabledRaw = this.configManager.getConfig(`tool.${tool}.enabled`);
      let enabled = true;
      try {
        const parsed = JSON.parse(enabledRaw ?? '{}');
        enabled = parsed.enabled ?? true;
      } catch {
        enabled = enabledRaw !== 'false';
      }
      if (!enabled) {
        recordAudit('tool.call', {
          agentId,
          serverId,
          tool,
          args,
          costUsd,
          decision: 'rejected',
          reason: 'TOOL_DISABLED',
        });
        return {
          ok: false,
          serverId,
          tool,
          error: 'TOOL_DISABLED',
        };
      }
    }

    // 0. Enforce agent-server attachment if agentId is specified
    if (agentId) {
      const assignedServers = this.mcpManager.listAgentMcp(agentId);
      if (!assignedServers.some((s) => s.id === serverId)) {
        recordAudit('tool.call', {
          agentId,
          serverId,
          tool,
          args,
          costUsd,
          decision: 'rejected',
          reason: 'AGENT_MCP_NOT_ATTACHED',
        });
        return {
          ok: false,
          serverId,
          tool,
          error: 'AGENT_MCP_NOT_ATTACHED',
        };
      }
      // 0b. Enforce the per-agent tool grant (read-by-default, write opt-in).
      if (!this.mcpManager.isToolGrantedForAgent(agentId, serverId, tool)) {
        recordAudit('tool.call', {
          agentId,
          serverId,
          tool,
          args,
          costUsd,
          decision: 'rejected',
          reason: 'AGENT_TOOL_NOT_GRANTED',
        });
        return {
          ok: false,
          serverId,
          tool,
          error: 'AGENT_TOOL_NOT_GRANTED',
        };
      }
    }

    // 1. Require approval for side-effecting tools if approvalManager is configured (AGENTS.md:24)
    if (this.approvalManager && isSideEffect) {
      if (!opts.approvalId) {
        recordAudit('tool.call', {
          serverId,
          tool,
          args,
          costUsd,
          decision: 'rejected',
          reason: 'APPROVAL_REQUIRED',
        });
        return {
          ok: false,
          serverId,
          tool,
          error: 'APPROVAL_REQUIRED',
        };
      }
      const approval = this.approvalManager.get(opts.approvalId);
      // An owner-edited browser_task is an approval with amended scope (B7).
      const decided = approval?.status === 'approved' || (approval?.status === 'edited' && approval.kind === 'browser_task');
      if (!approval || !decided) {
        recordAudit('tool.call', {
          serverId,
          tool,
          args,
          costUsd,
          decision: 'rejected',
          reason: 'APPROVAL_INVALID_OR_NOT_APPROVED',
        });
        return {
          ok: false,
          serverId,
          tool,
          error: 'APPROVAL_INVALID_OR_NOT_APPROVED',
        };
      }

      // Kind-scoped approvals (G3): git/GitHub kinds authorize only their own tools and
      // only for the agent/session they were raised for; those tools accept nothing else.
      const requiredKind = registration?.approvalKind;
      if ((requiredKind !== undefined || isKindScopedApproval(approval.kind))
        && !kindScopedApprovalCovers(approval, requiredKind, agentId, opts.sessionId)) {
        recordAudit('tool.call', {
          serverId,
          tool,
          args,
          costUsd,
          decision: 'rejected',
          reason: 'APPROVAL_KIND_MISMATCH',
        });
        return {
          ok: false,
          status: 'error',
          serverId,
          tool,
          error: 'APPROVAL_INVALID_OR_NOT_APPROVED',
        };
      }

      // Browser task-scoped approval (B2): kind 'browser_task' or 'browser_commit'
      if (requiredKind !== undefined) {
        /* covered above */
      } else if (approval.kind === 'browser_task') {
        const payload = approval.payload as { taskId?: string } | undefined;
        if (!payload?.taskId || payload.taskId !== args.taskId) {
          recordAudit('tool.call', {
            serverId,
            tool,
            args,
            costUsd,
            decision: 'rejected',
            reason: 'APPROVAL_INVALID_OR_NOT_APPROVED',
          });
          return {
            ok: false,
            serverId,
            tool,
            error: 'APPROVAL_INVALID_OR_NOT_APPROVED',
          };
        }
        const allowedTools = ['browser_navigate', 'browser_act', 'browser_tab', 'browser_request_takeover'];
        if (!allowedTools.includes(tool)) {
          recordAudit('tool.call', {
            serverId,
            tool,
            args,
            costUsd,
            decision: 'rejected',
            reason: 'APPROVAL_INVALID_OR_NOT_APPROVED',
          });
          return {
            ok: false,
            serverId,
            tool,
            error: 'APPROVAL_INVALID_OR_NOT_APPROVED',
          };
        }
      } else if (approval.kind === 'browser_commit') {
        const payload = approval.payload as { taskId?: string; ref?: string; kind?: string } | undefined;
        if (!payload?.taskId || payload.taskId !== args.taskId) {
          recordAudit('tool.call', {
            serverId,
            tool,
            args,
            costUsd,
            decision: 'rejected',
            reason: 'APPROVAL_INVALID_OR_NOT_APPROVED',
          });
          return {
            ok: false,
            serverId,
            tool,
            error: 'APPROVAL_INVALID_OR_NOT_APPROVED',
          };
        }
        if (tool !== 'browser_act') {
          recordAudit('tool.call', {
            serverId,
            tool,
            args,
            costUsd,
            decision: 'rejected',
            reason: 'APPROVAL_INVALID_OR_NOT_APPROVED',
          });
          return {
            ok: false,
            serverId,
            tool,
            error: 'APPROVAL_INVALID_OR_NOT_APPROVED',
          };
        }
        if (payload.ref !== args.ref || payload.kind !== args.kind) {
          recordAudit('tool.call', {
            serverId,
            tool,
            args,
            costUsd,
            decision: 'rejected',
            reason: 'APPROVAL_INVALID_OR_NOT_APPROVED',
          });
          return {
            ok: false,
            serverId,
            tool,
            error: 'APPROVAL_INVALID_OR_NOT_APPROVED',
          };
        }
      } else if (approval.toolName && approval.toolName !== tool) {
        recordAudit('tool.call', {
          serverId,
          tool,
          args,
          costUsd,
          decision: 'rejected',
          reason: 'APPROVAL_INVALID_OR_NOT_APPROVED',
        });
        return {
          ok: false,
          serverId,
          tool,
          error: 'APPROVAL_INVALID_OR_NOT_APPROVED',
        };
      }
    }

    // 2. Per-call cost ceiling (fail closed before execution).
    if (this.costCeilingUsd !== undefined && costUsd > this.costCeilingUsd) {
      recordAudit('tool.call', {
        serverId,
        tool,
        args,
        costUsd,
        decision: 'rejected',
        reason: 'TOOL_COST_CEILING_EXCEEDED',
        ceilingUsd: this.costCeilingUsd,
      });
      return {
        ok: false,
        serverId,
        tool,
        error: 'TOOL_COST_CEILING_EXCEEDED',
      };
    }

    // 3. Daily cost cap (fail closed: project spend + this call against the cap).
    if (this.usageManager) {
      const budget = this.usageManager.getBudgetStatus({ agentId });
      if (budget.dailyLimitUsd !== null && budget.spendTodayUsd + costUsd > budget.dailyLimitUsd) {
        recordAudit('tool.call', {
          serverId,
          tool,
          args,
          costUsd,
          decision: 'rejected',
          reason: 'TOOL_DAILY_CAP_EXCEEDED',
          spendTodayUsd: budget.spendTodayUsd,
          dailyLimitUsd: budget.dailyLimitUsd,
        });
        return {
          ok: false,
          serverId,
          tool,
          error: 'TOOL_DAILY_CAP_EXCEEDED',
        };
      }
    }

    // 4. Delegate execution to the MCP manager. One nonce per call labels whatever external
    // content the call returns (R2).
    const source = this.untrustedSourceOf(serverId);
    const nonce = untrustedNonce();
    const mcpResult: McpToolResult = await withUntrustedNonce(nonce, () => this.mcpManager.callTool(serverId, tool, args, {
      signal: opts.signal,
      agentId: agentId || undefined,
      sessionId: opts.sessionId,
      notify: opts.notify,
      // The decided approval this call runs under (handlers of kind-scoped tools act on
      // exactly what the owner approved).
      ...(isSideEffect && opts.approvalId ? { approvalId: opts.approvalId } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : registration?.timeoutMs !== undefined ? { timeoutMs: registration.timeoutMs } : {}),
    }));

    // 5. Enforce cost ceiling and daily cap against ACTUAL measured cost (fail closed)
    // and record usage even when post-execution ceiling check rejects the result.
    const actualCostUsd = Math.max(
      0,
      mcpResult.result && (mcpResult.result as any)?.costUsdMicros !== undefined
        ? (mcpResult.result as any).costUsdMicros / 1_000_000
        : costUsd,
    );
    const costMicros = Math.round(actualCostUsd * 1_000_000);
    const recordActualUsage = () => {
      try {
        this.usageManager.recordEvent({
          ts: Date.now(),
          projectId: '',
          agentId: agentId ?? '',
          sessionId: '',
          turnId: '',
          round: 0,
          routeKind: 'mcp',
          provider: 'mcp',
          model: serverId,
          purpose: 'tool',
          tokensIn: 0,
          tokensOut: 0,
          tokensCached: 0,
          tokensReasoning: 0,
          estimated: 0,
          costUsdMicros: costMicros,
          free: actualCostUsd === 0 ? 1 : 0,
          latencyMs: 0,
          ok: 1,
        });
      } catch {
        /* usage recording must not fail a tool call */
      }
    };

    if (this.costCeilingUsd !== undefined && actualCostUsd > this.costCeilingUsd) {
      recordActualUsage();
      recordAudit('tool.call', {
        serverId,
        tool,
        args,
        costUsd: actualCostUsd,
        decision: 'rejected',
        reason: 'TOOL_COST_CEILING_EXCEEDED',
        ceilingUsd: this.costCeilingUsd,
      });
      return {
        ok: false,
        serverId,
        tool,
        error: 'TOOL_COST_CEILING_EXCEEDED',
      };
    }

    if (this.usageManager) {
      const updatedBudget = this.usageManager.getBudgetStatus({ agentId });
      if (updatedBudget.dailyLimitUsd !== null && updatedBudget.spendTodayUsd + actualCostUsd > updatedBudget.dailyLimitUsd) {
        recordActualUsage();
        recordAudit('tool.call', {
          serverId,
          tool,
          args,
          costUsd: actualCostUsd,
          decision: 'rejected',
          reason: 'TOOL_DAILY_CAP_EXCEEDED',
          spendTodayUsd: updatedBudget.spendTodayUsd,
          dailyLimitUsd: updatedBudget.dailyLimitUsd,
        });
        return {
          ok: false,
          serverId,
          tool,
          error: 'TOOL_DAILY_CAP_EXCEEDED',
        };
      }
    }

    recordActualUsage();

    // 6. Immutable audit row for the executed call (actual cost).
    recordAudit('tool.call', {
      serverId,
      tool,
      args,
      costUsd: actualCostUsd,
      decision: mcpResult.status === 'ok' ? 'executed' : mcpResult.status,
      reason: mcpResult.error,
      resultOk: mcpResult.ok,
      status: mcpResult.status,
    });

    return {
      ok: mcpResult.ok,
      status: mcpResult.status,
      serverId,
      tool,
      result: mcpResult.result,
      error: mcpResult.error,
      ...(source && mcpResult.ok ? { untrusted: { source, nonce } } : {}),
    };
  }

  /** Whether output of this server is labelled untrusted, and under which source (R2). */
  untrustedSourceOf(serverId: string): string | null {
    try {
      return untrustedSource(this.mcpManager.listServers().find((s) => s.id === serverId));
    } catch {
      // Unknown provenance is treated as external.
      return 'mcp:server';
    }
  }
}
