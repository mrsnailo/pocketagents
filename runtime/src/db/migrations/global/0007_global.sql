
-- 0007: add `context_path` column to `projects` so single_file projects persist
-- the bound context document path. One-way migration.
ALTER TABLE projects ADD COLUMN context_path TEXT;
