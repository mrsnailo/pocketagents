/**
 * Saved compaction between turns.
 *
 * Every `chat.send` rebuilds the model request from the session's stored
 * messages. Once that history passes a share of the agent's context window
 * (or the owner asks with `chat.compact`), the older part is summarised once
 * and stored in `session_compactions`. Later turns send the latest summary
 * plus only the messages after the seq it covers. Raw messages are never
 * changed; the app keeps showing all of them with a divider where the
 * summary applies.
 */
import { attachmentBlocksOf, withAttachmentNote } from './attachments.js';
import { randomUUID } from 'node:crypto';
import type { Db } from '../db/index.ts';
import type { ChatMessage } from '../router/client.ts';
import { COMPACTION_SYSTEM_PROMPT, VERBATIM_TOOL_RESULTS, renderForSummary, snapshotStub, type SnapshotMeta } from './tool-loop.ts';

/** Room kept free below the context window: the larger of this share of the window and [COMPACTION_RESERVE_MIN_TOKENS]. */
export const COMPACTION_RESERVE_SHARE = 0.15;
export const COMPACTION_RESERVE_MIN_TOKENS = 16_000;
/** The reserve never takes more than this share of a small window. */
export const COMPACTION_RESERVE_MAX_SHARE = 0.5;
/** Share of the window an automatic compaction keeps verbatim at the end of the transcript. */
export const COMPACTION_TAIL_SHARE = 0.2;
export const COMPACTION_TAIL_MIN_TOKENS = 2_000;
/** A pruned tool result keeps this many characters of its start. */
export const PRUNED_RESULT_HEAD_CHARS = 200;
/** Results at or below this size are not worth pruning. */
export const PRUNED_RESULT_MIN_CHARS = 600;
/** Bound on the owner message repeated under a summary. */
export const COMPACTION_GOAL_MAX_CHARS = 2_000;
/** Rows kept verbatim by an owner-requested compaction: the latest turn. */
export const MANUAL_KEEP_LAST = 2;

export interface StoredCompaction {
  id: string;
  summary: string;
  coversThroughSeq: number;
  firstKeptMessageId: string | null;
  summarizedMessages: number;
  trigger: 'auto' | 'manual';
  createdAt: number;
  /** Tool results up to this seq are sent shortened (0 = none). Raw rows are never changed. */
  prunedThroughSeq: number;
}

/**
 * Prompt tokens at which a session is compacted: the window less the reserve
 * `max(15% of the window, 16k)`, the reserve bounded by half of a small window.
 */
export function compactionTriggerTokens(windowTokens: number): number {
  const reserve = Math.min(
    Math.max(windowTokens * COMPACTION_RESERVE_SHARE, COMPACTION_RESERVE_MIN_TOKENS),
    windowTokens * COMPACTION_RESERVE_MAX_SHARE,
  );
  return Math.floor(windowTokens - reserve);
}

/** One stored message row as the history loader reads it. */
export interface HistoryRow {
  id: string;
  seq: number;
  role: string;
  content: string;
  blocksJson: string;
}

/** Latest saved summary of `sessionId`, or null when the session was never compacted. */
export function latestCompaction(db: Db | undefined, sessionId: string): StoredCompaction | null {
  const row = db?.query<{
    id: string; summary: string; covers_through_seq: number; first_kept_message_id: string | null;
    summarized_messages: number; trigger: 'auto' | 'manual'; created_at: number; pruned_through_seq: number | null;
  }>(
    `SELECT id, summary, covers_through_seq, first_kept_message_id, summarized_messages, trigger, created_at, pruned_through_seq
     FROM session_compactions WHERE session_id = ? ORDER BY covers_through_seq DESC, created_at DESC LIMIT 1`,
    sessionId,
  )[0];
  if (!row) return null;
  return {
    id: row.id,
    summary: row.summary,
    coversThroughSeq: row.covers_through_seq,
    firstKeptMessageId: row.first_kept_message_id,
    summarizedMessages: row.summarized_messages,
    trigger: row.trigger,
    createdAt: row.created_at,
    prunedThroughSeq: Number(row.pruned_through_seq ?? 0),
  };
}

/** Stored rows the model still sees verbatim: everything after the latest summary. */
export function historyRowsAfter(db: Db | undefined, sessionId: string, afterSeq: number, excludeId?: string): HistoryRow[] {
  return db?.query<HistoryRow>(
    `SELECT id, seq, role, content, blocks_json AS blocksJson FROM messages
     WHERE session_id = ? AND seq > ? AND id != ? ORDER BY seq`,
    sessionId,
    afterSeq,
    excludeId ?? '',
  ) ?? [];
}

/**
 * Choose the rows to fold into a summary: everything before the last
 * [keepLast] rows, with the kept part moved back to start on a user turn so a
 * tool exchange is never split and the boundary is visible in the chat.
 * Returns null when nothing before the kept tail can be summarised.
 */
export function planSessionCompaction(
  rows: HistoryRow[],
  keepLast: number,
): { covered: HistoryRow[]; coversThroughSeq: number; firstKept: HistoryRow | null } | null {
  let tailStart = Math.max(0, rows.length - Math.max(1, keepLast));
  while (tailStart > 0 && rows[tailStart].role !== 'user') tailStart--;
  if (tailStart <= 0) return null;
  const covered = rows.slice(0, tailStart);
  return { covered, coversThroughSeq: covered[covered.length - 1].seq, firstKept: rows[tailStart] ?? null };
}

const rowTokens = (r: HistoryRow): number => Math.ceil((r.content.length + (r.role === 'assistant' ? Math.max(0, r.blocksJson.length - 2) : 0)) / 4);

/**
 * Choose what an automatic compaction folds into the summary. The end of the transcript is
 * kept verbatim up to [tailBudgetTokens] (walking back from the newest row, always keeping
 * at least it), and the kept part never starts on a tool result: it moves back to the
 * assistant message that made the call. Inside the kept part all but the last
 * [VERBATIM_TOOL_RESULTS] tool results are marked to be sent shortened.
 * Returns null when nothing lies before the kept part.
 */
export function planAutoCompaction(
  rows: HistoryRow[],
  tailBudgetTokens: number,
): { covered: HistoryRow[]; coversThroughSeq: number; firstKept: HistoryRow | null; prunedThroughSeq: number } | null {
  if (rows.length < 2) return null;
  let tailStart = rows.length - 1;
  let used = rowTokens(rows[tailStart]);
  while (tailStart > 0 && used + rowTokens(rows[tailStart - 1]) <= tailBudgetTokens) {
    tailStart--;
    used += rowTokens(rows[tailStart]);
  }
  // A tool result stays with the assistant message that requested it.
  while (tailStart > 0 && rows[tailStart].role === 'tool') tailStart--;
  if (tailStart <= 0) return null;
  const covered = rows.slice(0, tailStart);
  const tailTools = rows.slice(tailStart).filter((r) => r.role === 'tool');
  const prunedThroughSeq = tailTools.length > VERBATIM_TOOL_RESULTS
    ? tailTools[tailTools.length - VERBATIM_TOOL_RESULTS - 1].seq
    : 0;
  return { covered, coversThroughSeq: covered[covered.length - 1].seq, firstKept: rows[tailStart] ?? null, prunedThroughSeq };
}

/** Sections every summary has; a later compaction updates them instead of starting over. */
export const SUMMARY_SECTIONS = ['Goal', 'Instructions and preferences', 'Done', 'Findings', 'State', 'Next steps'] as const;

/** The tool-less request that folds the previous summary and the covered messages into one. */
export function sessionSummaryRequest(previousSummary: string | null, covered: ChatMessage[]): ChatMessage[] {
  const format = [
    'Write the summary under exactly these headings, in this order:',
    '## Goal — what the owner wants, in their words where possible.',
    '## Instructions and preferences — standing instructions, constraints and corrections from the owner.',
    '## Done — steps completed, briefly, in order.',
    '## Findings — facts, results, URLs, ids, file paths and decisions worth keeping. Exact values, not descriptions of them.',
    '## State — where things stand now: open browser tasks, branches, files being edited, pending approvals.',
    '## Next steps — what remains, most important first. This list is what the work continues from.',
    'Write "None" under a heading with nothing to report. Do not add other headings, greetings or commentary.',
  ].join('\n');
  const body = previousSummary
    ? `Update the summary below with the later messages. Keep what is still true, change what the later messages changed, drop what they made obsolete, and move finished items from "Next steps" to "Done".\n\nSummary so far:\n${previousSummary}\n\nLater messages:\n${renderForSummary(covered)}`
    : `Summarise this earlier part of the conversation so it can continue without it:\n\n${renderForSummary(covered)}`;
  return [
    { role: 'system', content: COMPACTION_SYSTEM_PROMPT },
    { role: 'user', content: `${body}\n\n${format}` },
  ];
}

/**
 * The summary as it is sent to the model in place of the messages it covers. [lastOwnerMessage]
 * is the newest owner message among the covered rows: it is repeated verbatim so the goal
 * survives in the owner's own words.
 */
export function compactionNote(summary: string, lastOwnerMessage?: string | null): ChatMessage {
  const goal = (lastOwnerMessage ?? '').trim();
  const repeated = goal
    ? `\n\nThe owner's last message in the summarised part, verbatim:\n${goal.length > COMPACTION_GOAL_MAX_CHARS ? `${goal.slice(0, COMPACTION_GOAL_MAX_CHARS)}…` : goal}`
    : '';
  return { role: 'system', content: `Summary of the earlier conversation (older messages are not repeated):\n${summary}${repeated}` };
}

/** Newest owner message at or before `throughSeq`, or null. */
export function lastOwnerMessageThrough(db: Db | undefined, sessionId: string, throughSeq: number): string | null {
  return db?.query<{ content: string }>(
    "SELECT content FROM messages WHERE session_id = ? AND role = 'user' AND seq <= ? ORDER BY seq DESC LIMIT 1", sessionId, throughSeq,
  )[0]?.content ?? null;
}

/** A tool result as it is sent once a compaction marked it as old: a stub with its start. */
export function prunedToolResult(content: string, snapshot?: SnapshotMeta): string {
  if (snapshot) return snapshotStub(snapshot);
  if (content.length <= PRUNED_RESULT_MIN_CHARS) return content;
  return `${content.slice(0, PRUNED_RESULT_HEAD_CHARS)}\n…[older tool result shortened: ${content.length} characters in full, ${content.length - PRUNED_RESULT_HEAD_CHARS} not shown]`;
}

export function saveCompaction(db: Db, input: {
  sessionId: string;
  summary: string;
  coversThroughSeq: number;
  firstKeptMessageId: string | null;
  summarizedMessages: number;
  trigger: 'auto' | 'manual';
  prunedThroughSeq?: number;
}): StoredCompaction {
  const stored: StoredCompaction = { id: randomUUID(), createdAt: Date.now(), ...input, prunedThroughSeq: input.prunedThroughSeq ?? 0 };
  db.run(
    `INSERT INTO session_compactions (id, session_id, covers_through_seq, first_kept_message_id, summary, trigger, summarized_messages, created_at, pruned_through_seq)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    stored.id, input.sessionId, input.coversThroughSeq, input.firstKeptMessageId, input.summary, input.trigger, input.summarizedMessages, stored.createdAt, stored.prunedThroughSeq,
  );
  return stored;
}

/** `compaction` field of a `chat.history` frame: where the app draws "Earlier messages summarized". */
export function historyCompactionMarker(c: StoredCompaction | null): Record<string, unknown> | undefined {
  if (!c) return undefined;
  return {
    coversThroughSeq: c.coversThroughSeq,
    firstKeptMessageId: c.firstKeptMessageId,
    summarizedMessages: c.summarizedMessages,
    trigger: c.trigger,
    createdAt: c.createdAt,
  };
}

/**
 * Rebuild one stored row as a model message. Tool-exchange anatomy (assistant
 * `tool_calls` / per-call tool results) comes from blocks_json so the provider
 * keeps a valid transcript across turns; snapshot metadata (by tool call id)
 * is collected so older snapshot results can be elided (§3.5.2).
 */
export function rowToChatMessage(
  r: Pick<HistoryRow, 'role' | 'content' | 'blocksJson'>,
  snapshotMeta?: Map<string, SnapshotMeta>,
  /** Send a tool result shortened (a compaction marked it as old). */
  pruned = false,
): ChatMessage {
  let blocks: unknown[] = [];
  try {
    const parsed = JSON.parse(r.blocksJson || '[]');
    if (Array.isArray(parsed)) blocks = parsed;
  } catch { /* Legacy rows may carry a malformed blocks blob. */ }
  if (r.role === 'tool') {
    const resultBlock = blocks.find((b) => b && typeof b === 'object' && (b as { type?: unknown }).type === 'tool_result') as { callId?: unknown; snapshot?: unknown } | undefined;
    const callId = typeof resultBlock?.callId === 'string' ? resultBlock.callId : '';
    const snap = resultBlock?.snapshot as Partial<SnapshotMeta> | undefined;
    const meta: SnapshotMeta | undefined = snap && typeof snap === 'object'
      ? { snapshotId: String(snap.snapshotId ?? ''), domain: String(snap.domain ?? ''), elements: Number(snap.elements ?? 0) }
      : undefined;
    if (snapshotMeta && callId && meta) snapshotMeta.set(callId, meta);
    return { role: 'tool', content: pruned ? prunedToolResult(r.content, meta) : r.content, toolCallId: callId };
  }
  if (r.role === 'assistant') {
    const toolCalls = blocks
      .filter((b) => b && typeof b === 'object' && (b as { type?: unknown }).type === 'tool_call')
      .map((b) => {
        const t = b as { callId?: unknown; name?: unknown; arguments?: unknown };
        return { callId: String(t.callId ?? ''), name: String(t.name ?? ''), arguments: String(t.arguments ?? '') };
      })
      .filter((t) => t.callId && t.name);
    if (toolCalls.length > 0) return { role: 'assistant', content: r.content, toolCalls };
  }
  if (r.role === 'user') {
    // Files attached to an older message: the model keeps their names and paths.
    const attached = attachmentBlocksOf(blocks);
    if (attached.length > 0) return { role: 'user', content: withAttachmentNote(r.content, attached) };
  }
  return { role: r.role as ChatMessage['role'], content: r.content };
}
