/**
 * R2 prompt and context: how one model request is put together.
 *
 * A request is a fixed head followed by an append-only transcript:
 *
 *   head        project context, agent instructions, operating contract, `<skills>` listing,
 *               frozen `<memory>` block (system messages; they change only when the owner
 *               changes the agent or its skills)
 *   summary     the saved compaction of the session, when one exists
 *   transcript  the stored message rows after the summary, with the runtime's own messages
 *               (environment block, forced skill, loop notes) placed where they were added
 *
 * Everything in the transcript is read from SQLite (`messages`, `session_context`), so the
 * request of one model call is a prefix of the next until a compaction rewrites it. Nothing
 * is edited in place: old tool results are only shortened by a compaction, which records the
 * point up to which they are shortened.
 */
import os from 'node:os';
import type { Db } from '../db/index.ts';
import type { ChatMessage, OpenAIToolDefinition } from '../router/client.ts';

/* ------------------------------------------------------------------ */
/* Deterministic serialisation                                        */
/* ------------------------------------------------------------------ */

/** A copy with object keys sorted at every level; array order is kept. */
export function canonicalize<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => canonicalize(v)) as unknown as T;
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = canonicalize(v);
    }
    return out as T;
  }
  return value;
}

/**
 * Tool definitions as they are sent: sorted by name, schema keys sorted, one fixed key order.
 * The same set of tools always serialises to the same bytes, whatever order the servers
 * listed them in.
 */
export function canonicalToolDefinitions(tools: readonly OpenAIToolDefinition[]): OpenAIToolDefinition[] {
  return [...tools]
    .sort((a, b) => (a.function.name < b.function.name ? -1 : a.function.name > b.function.name ? 1 : 0))
    .map((t) => ({
      type: 'function' as const,
      function: {
        name: t.function.name,
        description: t.function.description,
        parameters: canonicalize(t.function.parameters),
      },
    }));
}

/** Estimated tokens of the tool definitions of a request (4 characters per token). */
export function estimateToolTokens(tools: readonly OpenAIToolDefinition[] | undefined): number {
  if (!tools || tools.length === 0) return 0;
  return Math.ceil(JSON.stringify(tools).length / 4);
}

/* ------------------------------------------------------------------ */
/* Runtime messages stored with the session                           */
/* ------------------------------------------------------------------ */

/** Prefix of every message the runtime adds to a transcript for the model. */
export const RUNTIME_NOTE_PREFIX = '[Runtime note]';

/**
 * `env`    environment block (date, timezone, device, model)
 * `skill`  a skill the owner forced for the next message
 * `note`   a loop note (repeat nudge, step warning, cut-off notice, Continue)
 * `memory` the session's frozen list of note titles (sent in the head, not the transcript)
 * `attachment` what the model's copy of an owner message carries beyond the stored text (attached files)
 */
export type ContextKind = 'env' | 'skill' | 'note' | 'memory' | 'attachment';

export interface ContextEntry {
  id: number;
  /** The entry follows the message row with this seq (0 = before the first row). */
  afterSeq: number;
  kind: ContextKind;
  content: string;
  meta: Record<string, unknown> | null;
}

export function listSessionContext(db: Db | undefined, sessionId: string): ContextEntry[] {
  let rows: Array<{ id: number; after_seq: number; kind: string; content: string; meta_json: string | null }> = [];
  try {
    rows = db?.query<{ id: number; after_seq: number; kind: string; content: string; meta_json: string | null }>(
      'SELECT id, after_seq, kind, content, meta_json FROM session_context WHERE session_id = ? ORDER BY id', sessionId,
    ) ?? [];
  } catch {
    // A project database without the table (opened by an older build's migration set): no entries.
    return [];
  }
  return rows.map((r) => {
    let meta: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = r.meta_json ? JSON.parse(r.meta_json) : null;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) meta = parsed as Record<string, unknown>;
    } catch { /* unreadable meta: treated as absent */ }
    return { id: Number(r.id), afterSeq: Number(r.after_seq), kind: r.kind as ContextKind, content: r.content, meta };
  });
}

/**
 * Store one runtime message. Without `afterSeq` it follows the session's latest stored row,
 * which is where the transcript currently ends.
 */
export function addSessionContext(
  db: Db | undefined,
  input: { sessionId: string; kind: ContextKind; content: string; meta?: Record<string, unknown>; afterSeq?: number },
): void {
  if (!db) return;
  const afterSeq = input.afterSeq ?? Number(
    db.query<{ max: number }>('SELECT COALESCE(MAX(seq), 0) AS max FROM messages WHERE session_id = ?', input.sessionId)[0]?.max ?? 0,
  );
  db.run(
    'INSERT INTO session_context (session_id, after_seq, kind, content, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    input.sessionId, afterSeq, input.kind, input.content, input.meta ? JSON.stringify(input.meta) : null, Date.now(),
  );
}

/**
 * Place stored runtime messages between the transcript rows they were added after. Entries
 * that share a position keep the order they were stored in. `memory` entries are not part of
 * the transcript, and entries before `fromSeq` are covered by the saved summary.
 */
export function interleaveContext<T extends { seq: number }>(
  rows: readonly T[],
  entries: readonly ContextEntry[],
  fromSeq: number,
  toMessage: (row: T) => ChatMessage,
): ChatMessage[] {
  const pending = entries
    .filter((e) => e.kind !== 'memory' && e.afterSeq >= fromSeq && e.content)
    .sort((a, b) => a.afterSeq - b.afterSeq || a.id - b.id);
  const out: ChatMessage[] = [];
  let next = 0;
  for (const row of rows) {
    while (next < pending.length && pending[next].afterSeq < row.seq) out.push({ role: 'user', content: pending[next++].content });
    out.push(toMessage(row));
  }
  while (next < pending.length) out.push({ role: 'user', content: pending[next++].content });
  return out;
}

/* ------------------------------------------------------------------ */
/* Environment block                                                  */
/* ------------------------------------------------------------------ */

export interface EnvironmentValues {
  date: string;
  timezone: string;
  device: string;
  model: string;
}

/** Calendar date and weekday in `timeZone`; UTC when the runtime has no data for the zone. */
function localDate(now: Date, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'long' }).formatToParts(now);
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
    if (get('year') && get('month') && get('day')) return `${get('year')}-${get('month')}-${get('day')} (${get('weekday')})`;
  } catch { /* unknown zone or no ICU data */ }
  return now.toISOString().slice(0, 10);
}

/**
 * The values of the environment block. The date carries no time of day, so the block changes
 * at most once a day. The phone passes its zone and device name in `PA_TIMEZONE` and `PA_DEVICE` (the process zone is left alone, schedules depend on it).
 */
export function currentEnvironment(input: { now?: Date; model: string; device?: string; timeZone?: string }): EnvironmentValues {
  let timezone = input.timeZone ?? (process.env.PA_TIMEZONE || process.env.TZ || '');
  if (!timezone) {
    try { timezone = Intl.DateTimeFormat().resolvedOptions().timeZone ?? ''; } catch { /* no ICU */ }
  }
  timezone = timezone || 'UTC';
  const clean = (text: string) => text.replace(/[\r\n<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  return {
    date: localDate(input.now ?? new Date(), timezone),
    timezone: clean(timezone),
    device: clean(input.device ?? (process.env.PA_DEVICE || `${os.platform()} ${os.arch()}`)),
    model: clean(input.model),
  };
}

export function sameEnvironment(a: EnvironmentValues, b: Partial<EnvironmentValues> | null | undefined): boolean {
  return !!b && a.date === b.date && a.timezone === b.timezone && a.device === b.device && a.model === b.model;
}

/** The environment block as the model receives it; `changed` marks a block that replaces an earlier one. */
export function environmentNote(values: EnvironmentValues, changed = false): string {
  return [
    `${RUNTIME_NOTE_PREFIX} ${changed ? 'The environment changed. Current values:' : 'Environment of this chat:'}`,
    '<environment>',
    `date: ${values.date}`,
    `timezone: ${values.timezone}`,
    `device: ${values.device}`,
    `model: ${values.model}`,
    '</environment>',
  ].join('\n');
}

/* ------------------------------------------------------------------ */
/* Skills listing                                                     */
/* ------------------------------------------------------------------ */

/** Share of the context window the `<skills>` listing may take. */
export const SKILLS_LISTING_WINDOW_SHARE = 0.02;
/** One listed skill: name plus description, about 100 tokens. */
export const SKILL_ENTRY_MAX_CHARS = 400;

export interface ListedSkill {
  name: string;
  description: string;
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/**
 * The `<skills>` system message: one line per skill, sorted by name, inside the budget.
 * Skills that do not fit are counted in a closing line (`skill_read` without a name lists
 * all of them). Returns an empty string when there is nothing to list.
 */
export function skillsListing(skills: readonly ListedSkill[], windowTokens: number): { text: string; listed: number; omitted: number } {
  const sorted = [...skills]
    .filter((s) => s.name.trim())
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (sorted.length === 0) return { text: '', listed: 0, omitted: 0 };
  const budgetChars = Math.max(SKILL_ENTRY_MAX_CHARS, Math.floor(windowTokens * SKILLS_LISTING_WINDOW_SHARE * 4));
  const lines: string[] = [];
  let used = 0;
  for (const skill of sorted) {
    const name = oneLine(skill.name).slice(0, 80);
    const description = oneLine(skill.description);
    const room = SKILL_ENTRY_MAX_CHARS - name.length - 4;
    const line = `- ${name}: ${description.length > room ? `${description.slice(0, Math.max(0, room - 1))}…` : description}`;
    if (used + line.length + 1 > budgetChars && lines.length > 0) break;
    lines.push(line);
    used += line.length + 1;
  }
  const omitted = sorted.length - lines.length;
  const text = [
    '<skills>',
    'Skills are instructions for particular kinds of task. When a task matches a skill, call skill_read with its name before you start, then follow what it says.',
    ...lines,
    ...(omitted > 0 ? [`(${omitted} more not listed: call skill_read without a name to see every skill.)`] : []),
    '</skills>',
  ].join('\n');
  return { text, listed: lines.length, omitted };
}

/** A skill the owner asked for by name, as it is added to the transcript before their message. */
export function forcedSkillNote(name: string, body: string): string {
  const safeName = oneLine(name).replace(/["<>]/g, '').slice(0, 80);
  return `${RUNTIME_NOTE_PREFIX} The owner asked you to use the skill "${safeName}" for their next message. Follow it.\n<skill name="${safeName}">\n${body.trim()}\n</skill>`;
}

/* ------------------------------------------------------------------ */
/* Memory block                                                       */
/* ------------------------------------------------------------------ */

/** Notes listed in a session's memory block. */
export const MEMORY_BLOCK_MAX_NOTES = 20;
/** Size bound of the block (Hermes injects about 2,200 characters). */
export const MEMORY_BLOCK_MAX_CHARS = 2_200;

/**
 * The frozen `<memory>` block: titles and a one-line start of the newest notes, taken once
 * when the session starts. Later saves are found with memory_search; the block itself never
 * changes, so it never moves the cached prefix. Empty when there are no notes.
 */
export function memoryBlock(notes: ReadonlyArray<{ title: string; body: string }>): string {
  const lines: string[] = [];
  let used = 0;
  for (const note of notes.slice(0, MEMORY_BLOCK_MAX_NOTES)) {
    const title = oneLine(note.title).slice(0, 80);
    if (!title) continue;
    const first = oneLine(note.body.split('\n').find((l) => l.trim()) ?? '').slice(0, 100);
    const line = first && first !== title ? `- ${title}: ${first}` : `- ${title}`;
    if (used + line.length + 1 > MEMORY_BLOCK_MAX_CHARS) break;
    lines.push(line);
    used += line.length + 1;
  }
  if (lines.length === 0) return '';
  return [
    '<memory>',
    'Notes saved in this project when this chat started (titles only). Read one with memory_search; notes saved later are found the same way.',
    ...lines,
    '</memory>',
  ].join('\n');
}
