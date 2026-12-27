-- F9: vector embeddings for notes (semantic retrieval).
-- Single-writer rule: runtime owns this table via NotesManager/indexNote.
CREATE TABLE IF NOT EXISTS note_embeddings (
  note_id    TEXT PRIMARY KEY REFERENCES notes(id) ON DELETE CASCADE,
  dim        INTEGER NOT NULL,
  embedding  TEXT NOT NULL, -- JSON-encoded float32 vector
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_note_embeddings_updated ON note_embeddings(updated_at);
