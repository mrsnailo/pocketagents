/**
 * M1 autonomous tool-loop contract for the chat streaming path
 * (docs/tool-access-improvement-spec.md §3/§4). Pure, host-independent helpers
 * so the bridge loop stays thin and the invariants are directly unit-tested.
 *
 * Contract highlights:
 * - DR1: provider-native tool calls only (no text-tag/JSON protocol).
 * - DR5: continuation requests pin the candidate that produced the tool call.
 * - DR12: tool outcomes are truth-shaped; `{ok:false}` never hides in `{ok:true}`.
 * - §4.5: bounded context — per-result content cap, per-turn execution budget,
 *   ≤4 model requests per turn until M1d proves out multi-call turns.
 */
import type { AssistantToolCall, ChatMessage, OpenAIToolDefinition } from '../router/client.js';
import type { McpToolResult } from '../mcp/index.js';
import { createHash } from 'node:crypto';
import { RUNTIME_NOTE_PREFIX, canonicalToolDefinitions } from './context.ts';

/** Descriptor the model is offered per executable agent tool. */
export interface AgentToolDescriptor {
  serverId: string;
  tool: string;
  name: string;
  /** Human server name (e.g. `browser`), used for collision-safe wire names. */
  serverName?: string;
  /**
   * The tool comes from a server the owner connected (not a built-in one). Its name then
   * leads the description, so "use <server>" in a message maps to these tools.
   */
  connected?: boolean;
  description?: string;
  inputSchema?: unknown;
}

/**
 * B7 loop termination (docs/browser-agent-loop-design.md §3.4): the M1
 * per-turn step caps are retired. A turn ends when the model replies without
 * tool calls; progress/resource guards only *pause* a turn.
 */
/** Hard upper bound on model requests per turn, whatever an agent configures. */
export const LOOP_RUNAWAY_CEILING = 200;
/** R2 step budget: model requests one turn may make before a final answer is forced. */
export const DEFAULT_STEP_BUDGET = 100;
/** Rounds in a row with a malformed tool call (unknown name, unusable arguments) that end the turn. */
export const MALFORMED_ROUND_LIMIT = 3;
/** Responses in a row cut off at the output limit while calling tools that end the turn. */
export const OUTPUT_CUTOFF_LIMIT = 3;
/** Identical consecutive calls (same tool, arguments and result) that earn one nudge. */
export const IDENTICAL_CALL_NUDGE = 3;
/** Default per-turn token budget (prompt + completion, estimated). */
export const DEFAULT_TURN_TOKEN_BUDGET = 1_500_000;
/** Consecutive tool errors that pause a turn (`failing`). */
export const CONSECUTIVE_TOOL_ERROR_LIMIT = 3;
/** Conservative model context window when the provider window is unknown. */
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 32_000;
/** Most recent tool results always replayed verbatim. */
export const VERBATIM_TOOL_RESULTS = 3;
/** Cap on a tool result replayed to the model (F26 spill applies upstream). */
export const TOOL_RESULT_CONTENT_CAP = 8_000;
/** Cap on the one-line chip preview shown to the owner. */
export const TOOL_RESULT_SUMMARY_CAP = 120;
/** Cap on the args text echoed into the approval payload (bounded, never secrets). */
export const TOOL_ARGS_ECHO_CAP = 2_000;

const WIRE_NAME_BAD = /[^A-Za-z0-9_-]/g;
/** OpenAI function-name rule many gateways enforce (Kilo rejects the whole tools array otherwise). */
export const WIRE_NAME_RULE = /^[a-zA-Z0-9_-]{1,64}$/;

function shortHash(input: string, len = 8): string {
  return createHash('sha256').update(input).digest('hex').slice(0, len);
}

/** Coerce any name into a valid wire name; long names are truncated with a stable hash suffix. */
export function sanitizeWireName(raw: string): string {
  let name = raw.replace(WIRE_NAME_BAD, '_');
  if (!name) name = 'tool';
  if (name.length > 64) name = `${name.slice(0, 55)}_${shortHash(raw)}`;
  return name;
}

/**
 * Build the provider `tools` body parameter plus the wire-name → executable
 * descriptor map. Wire names are the bare tool name when it is unique among
 * the offered tools, else `<serverName>__<tool>`; every name satisfies
 * [WIRE_NAME_RULE]. Descriptors with a non-object schema fall back to an
 * empty object schema rather than being silently dropped.
 *
 * The result is deterministic (R2): descriptors are ordered by server and tool before names
 * are assigned, and the definitions are sorted by wire name with sorted schema keys, so the
 * same tools give the same bytes whatever order the servers listed them in.
 */
export function buildToolRequest(
  descriptors: AgentToolDescriptor[],
): { tools: OpenAIToolDefinition[]; index: Map<string, AgentToolDescriptor> } {
  const unique: AgentToolDescriptor[] = [];
  const seen = new Set<string>();
  for (const d of descriptors) {
    if (!d.serverId || !d.tool || !d.name) continue;
    const key = `${d.serverId}\u0000${d.tool}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(d);
  }
  const order = (d: AgentToolDescriptor) => `${d.tool}\u0000${d.serverName || ''}\u0000${d.serverId}`;
  unique.sort((a, b) => (order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0));
  const counts = new Map<string, number>();
  for (const d of unique) counts.set(d.tool, (counts.get(d.tool) ?? 0) + 1);
  const tools: OpenAIToolDefinition[] = [];
  const index = new Map<string, AgentToolDescriptor>();
  for (const d of unique) {
    let wire = counts.get(d.tool) === 1
      ? sanitizeWireName(d.tool)
      : sanitizeWireName(`${d.serverName || d.serverId}__${d.tool}`);
    if (index.has(wire)) wire = sanitizeWireName(`${wire.slice(0, 54)}_${shortHash(`${d.serverId}:${d.tool}`, 6)}`);
    const parameters = d.inputSchema !== null && typeof d.inputSchema === 'object'
      ? d.inputSchema
      : { type: 'object', properties: {} };
    const base = d.description ?? `Tool ${d.tool}`;
    const label = d.connected ? (d.serverName ?? '').replace(/[\[\]\r\n]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) : '';
    tools.push({
      type: 'function',
      function: { name: wire, description: label ? `[${label}] ${base}` : base, parameters },
    });
    index.set(wire, d);
  }
  const sorted = canonicalToolDefinitions(tools);
  return { tools: sorted, index: new Map(sorted.map((t) => [t.function.name, index.get(t.function.name)!])) };
}

/**
 * Lenient resolution of the name a model called: exact wire name →
 * case-insensitive → strip a prefix (`functions.`, `<anything>.`,
 * `<server>__`) → unique bare tool-name match (a server prefix may break a
 * tie). Returns the wire name and descriptor, or null when unknown/ambiguous.
 */
export function resolveToolCallName(
  index: ReadonlyMap<string, AgentToolDescriptor>,
  called: string,
): { wireName: string; descriptor: AgentToolDescriptor } | null {
  const name = (called ?? '').trim();
  if (!name) return null;
  const exact = index.get(name);
  if (exact) return { wireName: name, descriptor: exact };
  const entries = [...index.entries()];
  const ci = (target: string) => {
    const hits = entries.filter(([w]) => w.toLowerCase() === target.toLowerCase());
    return hits.length === 1 ? { wireName: hits[0][0], descriptor: hits[0][1] } : null;
  };
  const ciHit = ci(name);
  if (ciHit) return ciHit;
  let prefix = '';
  let bare = name;
  const dot = bare.lastIndexOf('.');
  if (dot >= 0) { prefix = bare.slice(0, dot); bare = bare.slice(dot + 1); }
  const sep = bare.lastIndexOf('__');
  if (sep >= 0) { prefix = bare.slice(0, sep); bare = bare.slice(sep + 2); }
  if (bare !== name) {
    const stripped = index.get(bare) ? { wireName: bare, descriptor: index.get(bare)! } : ci(bare);
    if (stripped) return stripped;
  }
  let candidates = entries.filter(([, d]) => d.tool.toLowerCase() === bare.toLowerCase());
  if (candidates.length > 1 && prefix) {
    const p = prefix.replace(/^functions\.?/i, '').toLowerCase();
    candidates = candidates.filter(([, d]) =>
      d.serverId.toLowerCase() === p
      || (d.serverName ?? '').toLowerCase() === p
      || sanitizeWireName(d.serverName ?? '').toLowerCase() === p);
  }
  return candidates.length === 1 ? { wireName: candidates[0][0], descriptor: candidates[0][1] } : null;
}

/** Parse assembled tool-call arguments into a plain args record. */
export function parseToolCallArguments(
  call: AssistantToolCall,
): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  const raw = (call.arguments ?? '').trim();
  if (raw.length === 0) return { ok: true, args: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'INVALID_ARGUMENTS: arguments are not valid JSON' };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'INVALID_ARGUMENTS: arguments must be a JSON object' };
  }
  return { ok: true, args: parsed as Record<string, unknown> };
}

/**
 * DR12: normalize an MCP result into the text the model next sees. Handler
 * failures carried as `{ok:false}` stays a failure; success payloads are
 * stringified with a bounded cap so tool output never floods the context.
 */
/**
 * What a refusal means and what to do next, sent to the model beside the bare code. Without it a
 * model sees only `APPROVAL_DENIED` and tends to repeat the call or report a vague failure. These
 * are refusals the runtime itself makes; a tool's own errors carry their own text.
 */
export const TOOL_REFUSAL_HINTS: Readonly<Record<string, string>> = {
  APPROVAL_DENIED: 'The owner declined this action, so it did not run. Do not repeat the same call. Continue with what does not need it, or say what you wanted to do and ask the owner how to proceed.',
  APPROVAL_EXPIRED: 'The owner did not answer the approval request in time, so the action did not run. Tell the owner what is waiting for their approval; call it again only when they ask.',
  APPROVAL_UNAVAILABLE: 'Approvals cannot be requested in this session, so actions that change something cannot run here. Tell the owner; do not retry.',
  AGENT_TOOL_NOT_GRANTED: 'This agent is not allowed to use this tool. Do not retry. Tell the owner which tool is needed and why; they can allow it in this agent\'s tool settings.',
  AGENT_MCP_NOT_ATTACHED: 'The connection this tool belongs to is not attached to this agent. Do not retry. Tell the owner; they can attach it in this agent\'s settings.',
  TOOL_DISABLED: 'The owner has switched this tool off for the whole app. Do not retry. Continue without it, or tell the owner it is needed so they can switch it on in Settings.',
};

/** Where a cut result was cut: the part the model sees and the totals. */
export interface ResultCut {
  /** `head`: the start is shown; `tail`: the end is shown. */
  from: 'head' | 'tail';
  shown: number;
  total: number;
}

/**
 * Tools whose output matters most at its end (command output with the outcome last): a cut
 * result shows the tail. Every other tool shows the head.
 */
export const TAIL_RESULT_TOOLS: ReadonlySet<string> = new Set(['git_pull', 'git_push', 'git_fetch', 'git_merge_session']);

/** The runtime's own tool that continues a cut result. */
export const READ_RESULT_NAME = 'read_result';

/**
 * Model-facing text of a tool result. Over the cap, the result is cut when it is produced.
 * With `callId` the cut keeps the head or tail (by tool) and ends with a notice that gives
 * the totals and the `read_result` call that continues; `full` then holds the whole text for
 * the caller to store. Without `callId` the text is cut with a plain marker.
 */
export function toolResultContent(
  result: McpToolResult,
  opts: { callId?: string; tool?: string } = {},
): { ok: boolean; content: string; full?: string; cut?: ResultCut; shown?: string; notice?: string } {
  if (!result.ok) {
    const error = result.error ?? result.status ?? 'TOOL_ERROR';
    const hint = TOOL_REFUSAL_HINTS[error];
    return { ok: false, content: JSON.stringify(hint ? { error, hint } : { error }) };
  }
  const body = result.result ?? result;
  // Tools that already render model-facing text (browser snapshots, navigation) are sent as
  // plain text with a one-line status header: escaping them inside a JSON envelope wastes the
  // budget and cuts the page text off mid-string.
  if (body && typeof body === 'object' && typeof (body as { text?: unknown }).text === 'string') {
    const b = body as { text: string; ok?: boolean; status?: string; error?: string; taskId?: string };
    const header = [
      `ok: ${b.ok !== false}`,
      b.status ? `status: ${b.status}` : '',
      b.error ? `error: ${b.error}` : '',
      b.taskId ? `taskId: ${b.taskId}` : '',
    ].filter(Boolean).join(' · ');
    return { ok: b.ok !== false, ...cutResult(`${header}\n${b.text}`, TOOL_TEXT_RESULT_CAP, opts) };
  }
  let text: string;
  try {
    text = typeof body === 'string' ? body : JSON.stringify(body);
  } catch {
    text = '"[unserializable tool result]"';
  }
  return { ok: true, ...cutResult(text, TOOL_RESULT_CONTENT_CAP, opts) };
}

/** Plain-text results (page snapshots) get a larger cap than JSON payloads. */
export const TOOL_TEXT_RESULT_CAP = 16_000;
/** Longest stored full result; `read_result` cannot go past it. */
export const STORED_RESULT_MAX_CHARS = 2_000_000;
/** Characters one `read_result` call returns. */
export const READ_RESULT_CHUNK = TOOL_RESULT_CONTENT_CAP;

function cutResult(text: string, cap: number, opts: { callId?: string; tool?: string }): { content: string; full?: string; cut?: ResultCut; shown?: string; notice?: string } {
  if (text.length <= cap) return { content: text };
  if (!opts.callId) return { content: `${text.slice(0, cap)}\n…[truncated ${text.length - cap} chars]` };
  const from = opts.tool && TAIL_RESULT_TOOLS.has(opts.tool) ? 'tail' : 'head';
  const total = text.length;
  const call = (offset: number) => `${READ_RESULT_NAME} {"callId":${JSON.stringify(opts.callId)},"offset":${offset}}`;
  const shown = from === 'head' ? text.slice(0, cap) : text.slice(total - cap);
  const notice = from === 'head'
    ? `[Result cut: the first ${cap} of ${total} characters are shown. The rest continues with ${call(cap)}.]`
    : `[Result cut: the last ${cap} of ${total} characters are shown. The start is read with ${call(0)}.]`;
  const content = from === 'head' ? `${shown}\n${notice}` : `${notice}\n${shown}`;
  return { content, full: text.slice(0, STORED_RESULT_MAX_CHARS), cut: { from, shown: cap, total }, shown, notice };
}

/**
 * One chunk of a stored full result for `read_result`, with a notice that says what is left.
 * `offset` is a character position in the full text.
 */
export function readResultChunk(full: string, callId: string, offset: number, chunk = READ_RESULT_CHUNK): string {
  const start = Math.max(0, Math.min(Math.floor(offset), full.length));
  const end = Math.min(full.length, start + chunk);
  const part = full.slice(start, end);
  const notice = end < full.length
    ? `[Characters ${start}–${end} of ${full.length}. Continue with ${READ_RESULT_NAME} {"callId":${JSON.stringify(callId)},"offset":${end}}.]`
    : `[Characters ${start}–${end} of ${full.length}. This is the end of the result.]`;
  return `${part}\n${notice}`;
}

export const READ_RESULT_DESCRIPTION = 'Read more of a tool result that was cut. Use the callId and offset given in the cut notice.';
export const READ_RESULT_SCHEMA = {
  type: 'object',
  properties: {
    callId: { type: 'string', description: 'callId named in the cut notice.' },
    offset: { type: 'integer', minimum: 0, description: 'Character position to continue from, as given in the notice.' },
  },
  required: ['callId'],
  additionalProperties: false,
};

/** One-line owner-facing summary for the tool chip (design-system §4.10). */
export function toolResultSummary(result: McpToolResult): string {
  if (!result.ok) return (result.error ?? result.status ?? 'ERROR').toUpperCase();
  const body = result.result ?? result;
  let list: unknown[] | null = null;
  if (Array.isArray(body)) list = body;
  else if (body && typeof body === 'object' && Array.isArray((body as { results?: unknown }).results)) {
    list = (body as { results: unknown[] }).results;
  }
  if (list) return `${list.length} RESULTS`;
  let text: string;
  try {
    text = typeof body === 'string' ? body : JSON.stringify(body) ?? '';
  } catch {
    text = '';
  }
  return text.trim().slice(0, TOOL_RESULT_SUMMARY_CAP);
}

/**
 * Poll an approval record to a decision. `signal` (turn cancellation) and the
 * approval's own expiry both break the wait; expired records resolve as
 * denied-with-expired so parked turns resume visibly instead of hanging.
 */
export async function waitForApprovalDecision(
  approvalManager: {
    get: (approvalId: string) => { status: string } | undefined;
    sweepExpired?: () => unknown;
  },
  approvalId: string,
  expiresAt: number,
  signal: AbortSignal | undefined,
): Promise<'approved' | 'denied' | 'expired'> {
  while (true) {
    if (signal?.aborted) return 'denied';
    approvalManager.sweepExpired?.();
    const record = approvalManager.get(approvalId);
    if (!record) return 'denied';
    if (record.status === 'approved') return 'approved';
    if (record.status === 'rejected' || record.status === 'edited') return 'denied';
    if (record.status === 'expired') return 'expired';
    // Still pending: the record's own expiry bounds the wait, never a loop timer.
    if (Date.now() > expiresAt) {
      approvalManager.sweepExpired?.();
      return 'expired';
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
}

/* ------------------------------------------------------------------ */
/* B7: termination guards, context management, operating contract     */
/* ------------------------------------------------------------------ */

export type LoopStopReason = 'completed' | 'stuck' | 'failing' | 'budget' | 'ceiling' | 'stopped' | 'error';
export type LoopPauseReason = 'stuck' | 'failing' | 'budget' | 'ceiling';

/** System message offered whenever tools are offered (§3.5.3). */
export const TOOL_OPERATING_CONTRACT = [
  'Operating contract for tool use:',
  '- Work step by step until the goal is fully met. Act by calling tools; never announce an action without calling the tool in the same reply.',
  '- Your turn ends when you reply without a tool call, so only do that with the final answer.',
  '- Final answer: Markdown, findings first, then a short "Steps" list of what you did.',
  '- If you cannot proceed, say exactly what blocks you and what the owner can do.',
  '- Close browser tasks (browser_close) when you are finished with them.',
].join('\n');

/** Tool-less request used when a guard pauses the turn. */
export const PAUSE_SUMMARY_PROMPT =
  `${RUNTIME_NOTE_PREFIX} The turn is paused here. In this one reply do not call any tools: summarise what you did, what you found and what remains to be done. Tools are available again afterwards.`;

/** Injected user note when the owner presses Continue without typing. */
export const CONTINUE_NOTE = 'Continue the task.';

/** Owner-facing explanation for each pause reason. */
export function pauseDetail(reason: LoopPauseReason): string {
  switch (reason) {
    case 'stuck': return 'Paused: the agent was repeating the same step without progress.';
    case 'failing': return 'Paused: several tool calls failed in a row.';
    case 'budget': return 'Paused: this turn reached its token budget.';
    case 'ceiling': return 'Paused: this turn reached its step limit.';
  }
}

export { RUNTIME_NOTE_PREFIX };

/** Sent instead of running the tool calls of a response that hit the output limit. */
export const OUTPUT_CUTOFF_NOTE = `${RUNTIME_NOTE_PREFIX} Your last reply was cut off at the output limit before its tool call was complete, so no tool ran. Send the tool call again. If the arguments are long, split the work into smaller calls.`;

/** Sent once when the step budget is nearly used up. */
export function stepWarningNote(remaining: number): string {
  return `${RUNTIME_NOTE_PREFIX} ${remaining} step${remaining === 1 ? '' : 's'} remain in this turn. Finish the most important work and give your final answer before they run out.`;
}

/** Sent once per streak of identical calls. */
export function identicalCallNote(tool: string, times: number): string {
  return `${RUNTIME_NOTE_PREFIX} You called ${tool} ${times} times in a row with the same arguments and got the same result. Repeating it will not change anything. Use the result you have, try a different step, or give your final answer.`;
}

/** Steps left at which the model is warned: a tenth of the budget, at least 2 and at most 10. */
export function stepWarningThreshold(budget: number): number {
  return Math.min(10, Math.max(2, Math.floor(budget / 10)));
}

/**
 * Per-turn count of faults that are the model's response, not a tool's outcome: rounds with a
 * malformed tool call and responses cut off at the output limit. Each ends the turn at its
 * limit; a sound round clears both.
 */
export class TurnFaults {
  malformedRounds = 0;
  cutoffs = 0;

  /** A response hit the output limit with tool calls pending. True when the turn must end. */
  recordCutoff(): boolean {
    this.cutoffs++;
    return this.cutoffs >= OUTPUT_CUTOFF_LIMIT;
  }

  /** A completed round of tool calls. True when the turn must end. */
  recordRound(malformedCalls: number): boolean {
    this.cutoffs = 0;
    this.malformedRounds = malformedCalls > 0 ? this.malformedRounds + 1 : 0;
    return this.malformedRounds >= MALFORMED_ROUND_LIMIT;
  }
}

/** Rough token estimate (≈ chars / 4) for prompt accounting. */
export function estimateTokens(messages: ChatMessage[]): number {
  let chars = 0;
  for (const m of messages) {
    chars += m.content.length;
    for (const t of m.toolCalls ?? []) chars += t.name.length + t.arguments.length;
  }
  return Math.ceil(chars / 4);
}

/** One executed tool step as seen by the stuck detector. */
export interface LoopStep {
  tool: string;
  args: string;
  result: string;
  ok: boolean;
}

/** Tools that legitimately poll and are exempt from the repeat rule. */
const POLLING_TOOLS = new Set(['browser_wait']);

/**
 * Stuck detector (after OpenHands): repeat, repeated-error and A-B-A-B
 * alternation patterns over the turn's executed tool steps. Also tracks
 * consecutive tool errors (`failing`).
 */
export class StuckDetector {
  private steps: LoopStep[] = [];
  private consecutiveErrors = 0;
  private pendingNudge: string | null = null;

  /** The nudge earned by the last recorded step, handed out once. */
  takeNudge(): string | null {
    const nudge = this.pendingNudge;
    this.pendingNudge = null;
    return nudge;
  }

  record(step: LoopStep): LoopPauseReason | null {
    this.steps.push(step);
    if (this.steps.length > 12) this.steps.shift();
    this.consecutiveErrors = step.ok ? 0 : this.consecutiveErrors + 1;
    // Exactly at the third identical call: one nudge per streak; the fourth pauses the turn.
    const n = this.steps.length;
    if (step.ok && !POLLING_TOOLS.has(step.tool) && n >= IDENTICAL_CALL_NUDGE) {
      const identical = (x: LoopStep) => x.tool === step.tool && x.args === step.args && x.result === step.result;
      const streak = this.steps.slice(n - IDENTICAL_CALL_NUDGE).every(identical);
      const longer = n > IDENTICAL_CALL_NUDGE && identical(this.steps[n - IDENTICAL_CALL_NUDGE - 1]);
      if (streak && !longer) this.pendingNudge = identicalCallNote(step.tool, IDENTICAL_CALL_NUDGE);
    }
    if (this.isStuck()) return 'stuck';
    if (this.consecutiveErrors >= CONSECUTIVE_TOOL_ERROR_LIMIT) return 'failing';
    return null;
  }

  private isStuck(): boolean {
    const s = this.steps;
    const n = s.length;
    const same = (a: LoopStep, b: LoopStep, withResult: boolean) =>
      a.tool === b.tool && a.args === b.args && (!withResult || a.result === b.result);
    const last = s[n - 1];
    // Same tool + args + result 4 times in a row (polling tools exempt).
    if (n >= 4 && !POLLING_TOOLS.has(last.tool)) {
      const tail = s.slice(n - 4);
      if (tail.every((x) => same(x, last, true))) return true;
    }
    // Same tool + args erroring 3 times in a row.
    if (n >= 3 && !last.ok) {
      const tail = s.slice(n - 3);
      if (tail.every((x) => !x.ok && same(x, last, false))) return true;
    }
    // A-B-A-B alternation of identical call/result pairs over 6 steps.
    if (n >= 6) {
      const t = s.slice(n - 6);
      const a = t[0];
      const b = t[1];
      if (!same(a, b, true)
        && same(t[2], a, true) && same(t[4], a, true)
        && same(t[3], b, true) && same(t[5], b, true)) return true;
    }
    return false;
  }
}

/** Per-turn resource guards: token budget and runaway ceiling. */
export class LoopGuards {
  readonly detector = new StuckDetector();
  requests = 0;
  tokens = 0;
  private warned = false;
  /** `ceiling` is the step budget: model requests before a final answer is forced. */
  constructor(readonly tokenBudget: number = DEFAULT_TURN_TOKEN_BUDGET, readonly ceiling: number = LOOP_RUNAWAY_CEILING) {}

  /** Steps left in the budget. */
  get stepsLeft(): number {
    return Math.max(0, this.ceiling - this.requests);
  }

  /** The step warning, once, when the remaining steps reach the threshold. */
  takeStepWarning(): string | null {
    if (this.warned || this.stepsLeft === 0 || this.stepsLeft > stepWarningThreshold(this.ceiling)) return null;
    this.warned = true;
    return stepWarningNote(this.stepsLeft);
  }

  /** The identical-call nudge earned by the last step, once. */
  takeNudge(): string | null {
    return this.detector.takeNudge();
  }

  /** Checked before every working model request. */
  beforeRequest(): LoopPauseReason | null {
    if (this.requests >= this.ceiling) return 'ceiling';
    if (this.tokens >= this.tokenBudget) return 'budget';
    return null;
  }

  /** Every request counts toward the token budget; compaction requests skip the ceiling. */
  recordRequest(promptTokens: number, completionTokens: number, countsTowardCeiling = true): void {
    if (countsTowardCeiling) this.requests++;
    this.tokens += promptTokens + completionTokens;
  }

  recordStep(step: LoopStep): LoopPauseReason | null {
    return this.detector.record(step);
  }
}

/** Metadata of a browser snapshot result, enough to render an elision stub. */
export interface SnapshotMeta {
  snapshotId: string;
  domain: string;
  elements: number;
}

export function snapshotStub(meta: SnapshotMeta): string {
  return `[snapshot ${meta.snapshotId || '?'} of ${meta.domain || 'page'} elided — ${meta.elements} elements]`;
}

/** System prompt for every compaction request (in-turn and saved between turns). */
export const COMPACTION_SYSTEM_PROMPT = 'You compress an agent transcript. Keep facts, findings, URLs, ids, decisions and the remaining steps. Be concise.';

/** Render older messages as plain text for a tool-less summarisation request. */
export function renderForSummary(messages: ChatMessage[], cap = 60_000): string {
  const lines = messages.map((m) => {
    const calls = (m.toolCalls ?? []).map((t) => ` [called ${t.name} ${t.arguments.slice(0, 200)}]`).join('');
    return `${m.role.toUpperCase()}: ${m.content.slice(0, 2_000)}${calls}`;
  });
  const text = lines.join('\n');
  return text.length > cap ? text.slice(text.length - cap) : text;
}

/** Per-agent loop configuration from `config_json.loop`. */
export interface AgentLoopConfig {
  tokenBudget: number;
  contextWindowTokens: number;
  /** Step budget (`loop.maxSteps`), never above [LOOP_RUNAWAY_CEILING]. */
  maxSteps: number;
}

/** `modelContextWindow` is the serving model's window; the agent's own setting wins over it. */
export function parseAgentLoopConfig(raw: unknown, modelContextWindow: number = DEFAULT_CONTEXT_WINDOW_TOKENS): AgentLoopConfig {
  const loop = raw && typeof raw === 'object' ? (raw as { loop?: unknown }).loop : undefined;
  const obj = loop && typeof loop === 'object' ? loop as { tokenBudget?: unknown; contextWindowTokens?: unknown; maxSteps?: unknown } : {};
  const positive = (v: unknown, fallback: number) =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback;
  return {
    tokenBudget: positive(obj.tokenBudget, DEFAULT_TURN_TOKEN_BUDGET),
    contextWindowTokens: positive(obj.contextWindowTokens, modelContextWindow),
    maxSteps: Math.min(LOOP_RUNAWAY_CEILING, positive(obj.maxSteps, DEFAULT_STEP_BUDGET)),
  };
}

/**
 * Effective per-turn token budget (U2 limits sheet): an explicit
 * `budgets.tokens_turn` row wins over the agent's `config_json.loop`
 * default; a non-positive or missing row falls back to the config.
 */
export function effectiveTurnTokenBudget(
  configBudget: number,
  budgetsRows: Array<{ limit_value: number }> | undefined,
): number {
  const first = budgetsRows?.[0];
  return first && Number.isFinite(first.limit_value) && first.limit_value > 0
    ? Math.floor(first.limit_value)
    : configBudget;
}

/**
 * Poll an approval to a decision for in-turn blocking waits. Unlike
 * [waitForApprovalDecision], an owner-edited decision counts as approval
 * (browser task asks let the owner edit domains/duration), and caller
 * cancellation is reported as `aborted`.
 */
export async function awaitApprovalOutcome(
  approvalManager: { get: (approvalId: string) => { status: string; expiresAt?: number } | undefined; sweepExpired?: () => unknown },
  approvalId: string,
  signal: AbortSignal | undefined,
  pollMs = 400,
): Promise<'approved' | 'rejected' | 'expired' | 'aborted'> {
  while (true) {
    if (signal?.aborted) return 'aborted';
    approvalManager.sweepExpired?.();
    const record = approvalManager.get(approvalId);
    if (!record) return 'rejected';
    if (record.status === 'approved' || record.status === 'edited') return 'approved';
    if (record.status === 'rejected') return 'rejected';
    if (record.status === 'expired') return 'expired';
    if (record.expiresAt !== undefined && Date.now() > record.expiresAt) return 'expired';
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

/** Result recorded for a tool call that has none: the turn was stopped or the runtime closed. */
export function openCallResult(cancelled: boolean): string {
  return JSON.stringify(cancelled
    ? { error: 'CANCELLED', message: 'The owner stopped the turn before this call finished. It may not have run.' }
    : { error: 'INTERRUPTED', message: 'No result was recorded for this call: the turn ended before it finished. It may or may not have run; check before repeating it.' });
}

/**
 * Repair a rebuilt transcript so providers accept it: an assistant tool call without a result
 * gets a synthetic one right after its message (the model must know the call was made and that
 * its outcome is unknown), and tool results without a preceding matching call (or duplicates)
 * are removed. Old broken sessions recover.
 */
export function sanitizeToolTranscript(messages: ChatMessage[]): ChatMessage[] {
  const resultIds = new Set(messages.filter((m) => m.role === 'tool' && m.toolCallId).map((m) => m.toolCallId!));
  const out: ChatMessage[] = [];
  const open = new Set<string>();
  for (const m of messages) {
    if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      out.push(m);
      for (const t of m.toolCalls) {
        if (resultIds.has(t.callId)) open.add(t.callId);
        else out.push({ role: 'tool', content: openCallResult(false), toolCallId: t.callId });
      }
      continue;
    }
    if (m.role === 'tool') {
      if (!m.toolCallId || !open.has(m.toolCallId)) continue;
      open.delete(m.toolCallId);
      out.push(m);
      continue;
    }
    out.push(m);
  }
  return out;
}
