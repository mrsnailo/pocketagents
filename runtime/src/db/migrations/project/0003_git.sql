-- 0003: git integration (docs/git-integration-design.md §5, §6).
--
-- git_project: remote metadata of a git_repo project. Never holds credentials:
-- remote_url is stored without userinfo and account_ref names a Keystore entry
-- (e.g. `git:github.com`), not a token.
CREATE TABLE IF NOT EXISTS git_project (
  project_id       TEXT PRIMARY KEY,
  remote_url       TEXT,
  host             TEXT,
  account_ref      TEXT,
  default_branch   TEXT,
  cloned_at        INTEGER,
  local_deleted_at INTEGER,              -- "Delete local copy": files removed, record kept
  updated_at       INTEGER NOT NULL
);

-- session_worktrees: one row per chat session that got its own worktree + branch.
--   active    worktree directory exists (or is expected to)
--   parked    directory removed (idle / pruned), branch kept; recreated on resume
--   merged    merged into the default branch; worktree and branch removed
--   discarded removed without merging (owner discard, or nothing to keep)
CREATE TABLE IF NOT EXISTS session_worktrees (
  session_id    TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL,
  agent_id      TEXT NOT NULL,
  branch        TEXT NOT NULL,
  base_branch   TEXT NOT NULL,
  base_oid      TEXT NOT NULL,
  path          TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'active'
                CHECK (status IN ('active','parked','merged','discarded')),
  created_at    INTEGER NOT NULL,
  last_used_at  INTEGER NOT NULL,
  finished_at   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_session_worktrees_project ON session_worktrees(project_id, status);
