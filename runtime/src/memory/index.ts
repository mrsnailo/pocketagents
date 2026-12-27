import { randomUUID } from 'crypto';
import { type EmbeddingProvider, cosineSimilarity } from './embeddings.ts';
import type { Db } from '../db/index.js';

export type NoteSource = 'agent' | 'user' | 'summary';

const NOTE_SOURCES: NoteSource[] = ['agent', 'user', 'summary'];

export interface Note {
  id: string;
  projectId: string;
  title: string;
  body: string;
  tags: string[];
  source: NoteSource;
  supersededBy: string | null;
  validUntil: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface NoteInput {
  id?: string;
  /** Optional: the manager is already scoped to a project on construction. */
  projectId?: string;
  title: string;
  body: string;
  tags?: string[];
  source?: NoteSource;
  validUntil?: number | null;
}

export interface NotePatch {
  id: string;
  title?: string;
  body?: string;
  tags?: string[];
  source?: NoteSource;
  validUntil?: number | null;
}

interface NoteRow {
  id: string;
  project_id: string;
  title: string;
  body: string;
  tags: string;
  source: string;
  superseded_by: string | null;
  valid_until: number | null;
  created_at: number;
  updated_at: number;
}

function isNoteSource(value: unknown): value is NoteSource {
  return typeof value === 'string' && NOTE_SOURCES.includes(value as NoteSource);
}

function parseTags(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) {
      return parsed.filter((t): t is string => typeof t === 'string');
    }
  } catch {
    /* malformed stored tags -> tolerate */
  }
  return [];
}

function toNote(row: NoteRow): Note {
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    body: row.body,
    tags: parseTags(row.tags),
    source: isNoteSource(row.source) ? row.source : 'agent',
    supersededBy: row.superseded_by,
    validUntil: row.valid_until,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Escape FTS5 special characters so malformed queries cannot throw. */
function sanitizeFtsQuery(query: string): string {
  return query
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => {
      if (token.endsWith('*')) {
        const base = token.slice(0, -1).replace(/[\[\]()*"':^~<>+\-]/g, '');
        if (!base) return '';
        return `${base}*`;
      }
      let t = token.replace(/[\[\]()*"':^~<>+\-]/g, '');
      t = t.replace(/"/g, '""');
      if (!t) return '';
      return `"${t}"`;
    })
    .filter(Boolean)
    .join(' AND ');
}

export class NotesManager {
  private db: Db;
  private projectId: string;
  private embeddingProvider?: EmbeddingProvider;

  constructor(db: Db, projectId: string, embeddingProvider?: EmbeddingProvider) {
    this.db = db;
    this.projectId = projectId;
    this.embeddingProvider = embeddingProvider;
  }

  createNote(input: NoteInput): Note {
    const id = input.id ?? randomUUID();
    const now = Date.now();
    const title = input.title.trim();
    const body = input.body.trim();
    if (!title) throw new Error('NOTE_INVALID_TITLE');
    if (!body) throw new Error('NOTE_INVALID_BODY');
    const source = input.source ?? 'agent';
    if (!isNoteSource(source)) throw new Error('NOTE_INVALID_SOURCE');
    const tags = JSON.stringify(input.tags ?? []);
    const validUntil = input.validUntil ?? null;

    this.db.run(
      `INSERT INTO notes (id, project_id, title, body, tags, source, superseded_by, valid_until, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
      id,
      this.projectId,
      title,
      body,
      tags,
      source,
        validUntil,
        now,
        now,
      );
      this.indexNote(id, `${title} ${body}`).catch(() => {});
      return this.getNote(id)!;
    }

  upsertNote(input: NoteInput): Note {
    if (input.id) {
      const existing = this.getNote(input.id);
      if (existing) {
        const now = Date.now();
        const title = input.title !== undefined ? input.title.trim() : existing.title;
        const body = input.body !== undefined ? input.body.trim() : existing.body;
        if (!title) throw new Error('NOTE_INVALID_TITLE');
        if (!body) throw new Error('NOTE_INVALID_BODY');
        const source = input.source !== undefined ? input.source : existing.source;
        if (!isNoteSource(source)) throw new Error('NOTE_INVALID_SOURCE');
        const tags =
          input.tags !== undefined ? JSON.stringify(input.tags) : JSON.stringify(existing.tags);
        const validUntil =
          input.validUntil !== undefined ? input.validUntil : existing.validUntil;

        this.db.run(
          `UPDATE notes SET title=?, body=?, tags=?, source=?, valid_until=?, updated_at=? WHERE id=?`,
          title,
          body,
          tags,
          source,
          validUntil,
          now,
          input.id,
        );
        this.indexNote(input.id, `${title} ${body}`).catch(() => {});
        return this.getNote(input.id)!;
      }
    }
    return this.createNote(input);
  }

  getNote(id: string): Note | undefined {
    const rows = this.db.query<NoteRow>('SELECT * FROM notes WHERE id = ?', id);
    const row = rows[0];
    return row ? toNote(row) : undefined;
  }

  listNotes(opts: { tag?: string; source?: NoteSource; includeSuperseded?: boolean } = {}): Note[] {
    const conditions: string[] = [];
    const params: (string | number)[] = [];
    if (!opts.includeSuperseded) {
      conditions.push('superseded_by IS NULL');
    }
    if (opts.tag) {
      conditions.push('EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)');
      params.push(opts.tag);
    }
    if (opts.source) {
      if (!isNoteSource(opts.source)) throw new Error(`Invalid note source: ${opts.source}`);
      conditions.push('source = ?');
      params.push(opts.source);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const sql = `SELECT * FROM notes ${where} ORDER BY updated_at DESC`;
    return this.db.query<NoteRow>(sql, ...params).map(toNote);
  }

  private ftsSearch(query: string, limit: number): Array<{ note: Note; rank: number }> {
    const trimmed = query.trim();
    if (!trimmed) {
      return this.listNotes({ includeSuperseded: false }).slice(0, limit).map((note) => ({ note, rank: 0 }));
    }

    const sanitized = sanitizeFtsQuery(trimmed);
    if (!sanitized) {
      const like = `%${trimmed}%`;
      const rows = this.db.query<NoteRow>(
        `SELECT n.* FROM notes n
         WHERE n.superseded_by IS NULL
           AND (n.title LIKE ? OR n.body LIKE ? OR n.tags LIKE ?)
         ORDER BY n.updated_at DESC
         LIMIT ?`,
        like,
        like,
        like,
        limit,
      );
      return rows.map((row) => ({ note: toNote(row), rank: 0 }));
    }

    const ftsSql = `SELECT n.*, bm25(notes_fts) AS rank
      FROM notes n
      JOIN notes_fts f ON n.rowid = f.rowid
      WHERE notes_fts MATCH ? AND n.superseded_by IS NULL
      ORDER BY rank
      LIMIT ?`;

    try {
      const rows = this.db.query<NoteRow & { rank: number }>(ftsSql, sanitized, limit);
      return rows.map((row) => ({ note: toNote(row), rank: row.rank }));
    } catch {
      /* Fall back to a safe substring LIKE match when FTS syntax is unusable. */
      const like = `%${trimmed}%`;
      const rows = this.db.query<NoteRow>(
        `SELECT n.* FROM notes n
         WHERE n.superseded_by IS NULL
           AND (n.title LIKE ? OR n.body LIKE ? OR n.tags LIKE ?)
         ORDER BY n.updated_at DESC
         LIMIT ?`,
        like,
        like,
        like,
        limit,
      );
      return rows.map((row) => ({ note: toNote(row), rank: 0 }));
    }
  }

  searchNotes(query: string, opts: { limit?: number } = {}): Note[] {
    return this.ftsSearch(query, opts.limit ?? 20).map(({ note }) => note);
  }

  /** Persist the embedding for a note so it is retrievable by semantic search. */
  async indexNote(noteId: string, text: string): Promise<void> {
    if (!this.embeddingProvider) return;
    const vector = await this.embeddingProvider.embed(text);
    this.db.run(
      `INSERT OR REPLACE INTO note_embeddings (note_id, dim, embedding, updated_at)
       VALUES (?, ?, ?, ?)`,
      noteId,
      vector.length,
      JSON.stringify(vector),
      Date.now(),
    );
  }

  private async semanticSearchScored(
    query: string,
    opts: { limit?: number; threshold?: number },
  ): Promise<Array<{ note: Note; similarity: number }>> {
    const limit = opts.limit ?? 20;
    const threshold = opts.threshold ?? 0;
    if (!this.embeddingProvider) {
      console.warn('Embeddings: no provider configured; falling back to FTS5 search');
      return this.ftsSearch(query, limit).map(({ note }) => ({ note, similarity: 0 }));
    }
    let queryVector: number[];
    try {
      queryVector = await this.embeddingProvider.embed(query);
    } catch {
      console.warn('Embeddings: query embedding failed; falling back to FTS5 search');
      return this.ftsSearch(query, limit).map(({ note }) => ({ note, similarity: 0 }));
    }
    const rows = this.db.query<NoteRow & { embedding: string; dim: number }>(
      `SELECT n.*, ne.dim, ne.embedding
       FROM notes n
       JOIN note_embeddings ne ON n.id = ne.note_id
       WHERE n.superseded_by IS NULL`,
    );
    const scored = rows
      .map((row) => {
        let vector: number[];
        try {
          vector = JSON.parse(row.embedding);
        } catch {
          return null;
        }
        if (vector.length !== queryVector.length) return null;
        const similarity = cosineSimilarity(queryVector, vector);
        return { note: toNote(row), similarity };
      })
      .filter((s): s is { note: Note; similarity: number } => s !== null && s.similarity >= threshold)
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, limit);
    return scored;
  }

  async semanticSearch(
    query: string,
    opts: { limit?: number; threshold?: number } = {},
  ): Promise<Note[]> {
    const scored = await this.semanticSearchScored(query, opts);
    return scored.map(({ note }) => note);
  }

  async hybridSearch(
    query: string,
    opts: { limit?: number; threshold?: number } = {},
  ): Promise<Note[]> {
    const limit = opts.limit ?? 20;
    const threshold = opts.threshold ?? 0;
    const semantic = await this.semanticSearchScored(query, { limit: limit * 2, threshold });
    const fts = this.ftsSearch(query, limit * 2);

    const combined = new Map<string, { note: Note; score: number }>();
    for (const s of semantic) {
      combined.set(s.note.id, {
        note: s.note,
        score: 0.6 * Math.max(0, Math.min(1, s.similarity)),
      });
    }
    for (const f of fts) {
      const ftsScore = 1 / (1 + f.rank);
      const existing = combined.get(f.note.id);
      if (existing) {
        existing.score += 0.4 * ftsScore;
      } else {
        combined.set(f.note.id, { note: f.note, score: 0.4 * ftsScore });
      }
    }
    return [...combined.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(({ note }) => note);
  }

  supersedeNote(oldId: string, input: { title?: string; body?: string; tags?: string[] }): Note {
    const old = this.getNote(oldId);
    if (!old) throw new Error(`Note not found: ${oldId}`);
    const now = Date.now();
    const newId = randomUUID();
    const title = input.title ?? old.title;
    const body = input.body ?? old.body;
    const tags = JSON.stringify(input.tags ?? old.tags);

    this.db.run('BEGIN');
    try {
      this.db.run(
        `INSERT INTO notes (id, project_id, title, body, tags, source, superseded_by, valid_until, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
        newId,
        old.projectId,
        title,
        body,
        tags,
        old.source,
        old.validUntil,
        now,
        now,
      );
      this.db.run(`UPDATE notes SET superseded_by = ? WHERE id = ?`, newId, oldId);
      this.db.run('COMMIT');
    } catch (e) {
      try {
        this.db.run('ROLLBACK');
      } catch {
        /* best effort */
      }
      throw e;
    }
    this.indexNote(newId, `${title} ${body}`).catch(() => {});
    return this.getNote(newId)!;
  }

  deleteNote(id: string): boolean {
    const result = this.db.run('DELETE FROM notes WHERE id = ?', id);
    return (result.changes ?? 0) > 0;
  }
}
