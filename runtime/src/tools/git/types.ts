export interface GitStatusEntry {
  /** Path relative to the repository root. */
  filepath: string;
  /** The index differs from HEAD for this path (something is staged). */
  staged: boolean;
  /** Unstaged change to a tracked file in the working tree. */
  modified: boolean;
  untracked: boolean;
  /** Deleted in the index (staged deletion) or in the working tree (unstaged). */
  deleted: boolean;
  /** Merge conflict. */
  conflicted: boolean;
  /** Porcelain v2 index status: '.', M, T, A, D, R, C, U ('?' for untracked). */
  index: string;
  /** Porcelain v2 working-tree status: '.', M, T, A, D, R, C, U ('?' for untracked). */
  worktree: string;
  /** Original path of a staged rename/copy. */
  renamedFrom?: string;
}

export interface GitStatusResult {
  entries: GitStatusEntry[];
  clean: boolean;
  /** Current branch; null when HEAD is detached. */
  branch: string | null;
  /** True before the first commit. */
  unborn: boolean;
  upstream?: string;
  ahead?: number;
  behind?: number;
  /** Output exceeded the cap; entries are incomplete. */
  truncated?: boolean;
}

export interface GitCommitOptions {
  message: string;
  subpath?: string;
}

export interface GitCommitResult {
  oid: string;
  /** Owner identity the runner committed as. */
  author: string;
  coAuthoredBy: string;
}

export interface GitLogEntry {
  oid: string;
  message: string;
  author: {
    name: string;
    email: string;
    timestamp: number;
  };
}

/** Per-call context threaded from the tool loop. */
export interface GitCallContext {
  signal?: AbortSignal;
  /** Display name of the calling agent, used for the Co-authored-by trailer. */
  agentName?: string;
  /** Root for this call (the session's worktree); defaults to the configured workspace. */
  workspaceDir?: string;
}

export interface GitDiffOptions {
  /** Index vs HEAD (what the next commit contains). */
  staged?: boolean;
  /** Working tree vs this commit (e.g. the default branch). */
  against?: string;
  /** Limit to this subdirectory of the workspace. */
  subpath?: string;
  /** Total patch budget in characters (1k–60k, default 20k). */
  maxChars?: number;
}

export interface GitDiffFile {
  path: string;
  oldPath?: string;
  status: string;
  additions: number | null;
  deletions: number | null;
  binary?: boolean;
}

export interface GitDiffResult {
  mode: 'unstaged' | 'staged' | 'against';
  against?: string;
  files: GitDiffFile[];
  additions: number;
  deletions: number;
  untracked: string[];
  /** Unified hunks, capped per file and in total. */
  patch: string;
  truncated: boolean;
}

export type GitShowResult =
  | {
      oid: string;
      parents: string[];
      author: { name: string; email: string; timestamp: number };
      message: string;
      files: Array<{ path: string; oldPath?: string; additions: number | null; deletions: number | null; binary: boolean }>;
      additions: number;
      deletions: number;
      patch: string;
      truncated: boolean;
    }
  | { oid: string; path: string; binary: boolean; content: string; truncated: boolean };

export interface GitBranchEntry {
  name: string;
  current: boolean;
  remote: boolean;
  oid: string;
  upstream?: string;
  /** e.g. "ahead 2, behind 1". */
  track?: string;
  subject: string;
}

export interface GitBranchListResult {
  current: string | null;
  branches: GitBranchEntry[];
  truncated: boolean;
}

export interface CheckoutResult {
  ok: true;
  /** Local branch the working copy is on now. */
  branch: string;
  previous: string | null;
  oid: string;
  /** Remote-tracking branch followed (set when a remote branch such as `origin/develop` was asked for). */
  tracking?: string;
  /** The local branch was created from the remote branch. */
  created?: boolean;
  /** Commits the existing local branch was fast-forwarded by. */
  updated?: number;
  /** Local commits the remote branch does not have (nothing was changed). */
  ahead?: number;
  /** Remote commits not in the local branch because it has diverged (nothing was changed). */
  behind?: number;
}

export interface GitListFilesResult {
  /** Directory listed, relative to the repository root (`.` for the root). */
  path: string;
  /** Files under `path` (tracked, plus untracked ones that are not ignored). */
  totalFiles: number;
  entries: Array<{ path: string; type: 'file' } | { path: string; type: 'dir'; files: number }>;
  truncated?: boolean;
  hint?: string;
  /** No files at all under `path`. */
  empty?: boolean;
}
