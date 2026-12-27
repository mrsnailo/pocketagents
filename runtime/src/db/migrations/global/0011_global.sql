-- Forward migration: budgets gains the `tokens_turn` kind (U2)
-- SQLite cannot alter a CHECK constraint, so the table is rebuilt in one
-- transaction while row data is preserved verbatim.

CREATE TABLE budgets_new (
  id          TEXT PRIMARY KEY,
  scope       TEXT NOT NULL CHECK (scope IN ('project','agent')),
  scope_id    TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('tokens_day','tokens_job','cost_day','wall_clock_ms','tokens_turn')),
  limit_value INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  UNIQUE (scope, scope_id, kind)
);

INSERT INTO budgets_new (id, scope, scope_id, kind, limit_value, updated_at)
  SELECT id, scope, scope_id, kind, limit_value, updated_at FROM budgets;

DROP TABLE budgets;
ALTER TABLE budgets_new RENAME TO budgets;
