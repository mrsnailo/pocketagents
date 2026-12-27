
-- 0006: multi-project support. Adds a `type` discriminator to the `projects`
-- table so each registered project declares its isolation boundary:
--   git_repo   - full repository bound to workspace root
--   single_file - project bound to a single context document
--   notes_only  - lightweight scratchpad, no external filesystem access
--
-- NOTE: This migration is one-way. SQLite ALTER TABLE ... ADD COLUMN cannot be
-- automatically reversed; rolling back requires recreating the projects table.
ALTER TABLE projects ADD COLUMN type TEXT NOT NULL DEFAULT 'git_repo';
