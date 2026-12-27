/**
 * The bundled `memory` tool server: agents save and search notes in the project of the
 * chat they run in (the same notes the Memory tab shows for that project).
 *
 *   memory_search  read: notes of the chat's project, ranked. Honours the owner's
 *                  `tool.memory_search` setting (mode, maxResults; off = TOOL_DISABLED
 *                  through the ToolGateway).
 *   memory_save    a note with source 'agent'. No per-call ask: it stays on the phone,
 *                  changes nothing outside the owner's notes, and the owner sees, edits
 *                  and deletes it in the Memory tab. The owner opts an agent in by
 *                  switching Memory on in its built-in tools (never granted silently).
 *                  Saving under an existing agent note's title supersedes that note,
 *                  so its history is kept.
 */
import type { McpToolDefinition, BundledToolContext } from '../mcp/index.js';
import type { Note, NotesManager } from './index.js';

export const MEMORY_SERVER_NAME = 'memory';

const TITLE_MAX = 200;
const BODY_MAX = 20_000;
const TAGS_MAX = 10;
const TAG_MAX = 40;
const RESULT_BODY_MAX = 2_000;
const DEFAULT_LIMIT = 8;
const HARD_LIMIT = 50;

export interface MemoryToolRegistration {
  tool: string;
  sideEffecting: boolean;
  mutatesProject: boolean;
}

export const MEMORY_TOOL_REGISTRATIONS: readonly MemoryToolRegistration[] = [
  { tool: 'memory_search', sideEffecting: false, mutatesProject: false },
  { tool: 'memory_save', sideEffecting: false, mutatesProject: false },
];

export const MEMORY_TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  {
    name: 'memory_save',
    description: 'Save a durable note to this project\'s memory (the owner sees it in the Memory tab). Use for facts, decisions and preferences worth remembering in later chats. Saving again with the same title replaces that note and keeps its history.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', maxLength: TITLE_MAX, description: 'Short title' },
        body: { type: 'string', maxLength: BODY_MAX, description: 'What to remember' },
        tags: { type: 'array', items: { type: 'string', maxLength: TAG_MAX }, maxItems: TAGS_MAX },
      },
      required: ['title', 'body'],
    },
  },
  {
    name: 'memory_search',
    description: 'Search this project\'s memory (notes saved by agents and the owner). An empty query lists the most recent notes.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words to look for' },
        limit: { type: 'number', description: `Maximum notes to return (default ${DEFAULT_LIMIT})` },
      },
    },
  },
];

export interface MemoryToolsDeps {
  /** Notes of a project (its own project database). */
  notesFor: (projectId: string) => NotesManager;
  /** Project a chat session belongs to. */
  projectOfSession: (sessionId: string) => string | undefined;
  activeProjectId: () => string;
  config: { getConfig(key: string): string | null };
}

interface SearchSettings {
  mode: 'local' | 'fts' | 'semantic';
  maxResults: number;
}

type Args = Record<string, unknown>;

function searchSettings(config: MemoryToolsDeps['config']): SearchSettings {
  const settings: SearchSettings = { mode: 'local', maxResults: 20 };
  try {
    const raw = config.getConfig('tool.memory_search');
    if (!raw) return settings;
    const parsed = JSON.parse(raw) as { config?: { mode?: unknown; maxResults?: unknown } };
    const cfg = parsed.config ?? {};
    if (cfg.mode === 'fts' || cfg.mode === 'semantic' || cfg.mode === 'local') settings.mode = cfg.mode;
    if (typeof cfg.maxResults === 'number' && Number.isFinite(cfg.maxResults) && cfg.maxResults >= 1) {
      settings.maxResults = Math.min(Math.trunc(cfg.maxResults), HARD_LIMIT);
    }
  } catch {
    /* malformed setting: defaults */
  }
  return settings;
}

function cleanTags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const tags = value
    .filter((t): t is string => typeof t === 'string')
    .map((t) => t.trim().slice(0, TAG_MAX))
    .filter(Boolean);
  return [...new Set(tags)].slice(0, TAGS_MAX);
}

function view(note: Note) {
  const clipped = note.body.length > RESULT_BODY_MAX;
  return {
    id: note.id,
    title: note.title,
    body: clipped ? `${note.body.slice(0, RESULT_BODY_MAX)}…` : note.body,
    ...(clipped ? { truncated: true } : {}),
    tags: note.tags,
    source: note.source,
    updatedAt: new Date(note.updatedAt).toISOString(),
  };
}

export function createMemoryTools(deps: MemoryToolsDeps) {
  const projectIdFor = (ctx: { sessionId?: string }): string =>
    (ctx.sessionId && deps.projectOfSession(ctx.sessionId)) || deps.activeProjectId();

  async function run(tool: string, args: Args, ctx: BundledToolContext): Promise<unknown> {
    const projectId = projectIdFor(ctx);
    const notes = deps.notesFor(projectId);
    switch (tool) {
      case 'memory_save': {
        const title = typeof args.title === 'string' ? args.title.trim() : '';
        const body = typeof args.body === 'string' ? args.body.trim() : '';
        if (!title || title.length > TITLE_MAX) return { ok: false, error: `INVALID_ARGUMENT: title is required (at most ${TITLE_MAX} characters)` };
        if (!body) return { ok: false, error: 'INVALID_ARGUMENT: body is required' };
        if (body.length > BODY_MAX) return { ok: false, error: `INVALID_ARGUMENT: body is longer than ${BODY_MAX} characters; save the essentials` };
        const tags = cleanTags(args.tags);
        const existing = notes.listNotes({ source: 'agent' }).find((n) => n.title.toLowerCase() === title.toLowerCase());
        const note = existing
          ? notes.supersedeNote(existing.id, { title, body, tags })
          : notes.createNote({ title, body, tags, source: 'agent' });
        return {
          ok: true,
          id: note.id,
          projectId,
          title: note.title,
          updated: Boolean(existing),
          text: existing ? `Updated memory “${note.title}”.` : `Saved to memory: “${note.title}”.`,
        };
      }
      case 'memory_search': {
        const settings = searchSettings(deps.config);
        const query = typeof args.query === 'string' ? args.query.slice(0, 500) : '';
        const requested = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.trunc(args.limit) : DEFAULT_LIMIT;
        const limit = Math.max(1, Math.min(requested, settings.maxResults));
        const results = settings.mode === 'semantic' && query.trim()
          ? await notes.hybridSearch(query, { limit })
          : notes.searchNotes(query, { limit });
        return { projectId, query, count: results.length, results: results.map(view) };
      }
      default:
        return { ok: false, error: `Unknown memory tool: ${tool}` };
    }
  }

  async function handler(tool: string, args: Args, ctx: BundledToolContext): Promise<unknown> {
    try {
      return await run(tool, args ?? {}, ctx);
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  return {
    definitions: MEMORY_TOOL_DEFINITIONS,
    registrations: MEMORY_TOOL_REGISTRATIONS,
    handler,
  };
}
