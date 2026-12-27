
CREATE TABLE secrets (
  name        TEXT PRIMARY KEY,
  value_blob  TEXT NOT NULL,   -- write-only secret value; plaintext never returned over bridge
  updated_at  INTEGER NOT NULL
);
