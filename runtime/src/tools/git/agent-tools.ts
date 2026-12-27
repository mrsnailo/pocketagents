/**
 * The bundled `git` tool server agents use (docs/git-integration-design.md §6–§7, G3/G4).
 *
 * Every call resolves its root from the chat session: the session's worktree once it has
 * one (created lazily by the first mutating call on a `git_repo` project), otherwise the
 * project checkout. Read-only tools never create a worktree.
 *
 * Approvals (enforced by the ToolGateway; see git/approvals.ts):
 *   read-only     git_status, git_log, git_diff, git_show, git_branch_list, git_read_file, git_list_files,
 *                 git_remote_list, github_pr_list, github_pr_status, github_repo_list
 *   mutation      git_add, git_commit, git_branch_create, git_checkout, git_write_file
 *                 (generic project-mutation ask per call)
 *   git_sync      git_fetch, git_pull (asked once per chat session, then covered)
 *   git_push      git_push (always asks; exact tip + commit list on the card)
 *   git_merge     git_merge_session (always asks)
 *   github_pr     github_pr_create (always asks)
 *   git_remote    git_remote_set (always asks: where pushes and pulls go)
 *
 * Kind-scoped handlers act on what the owner approved (the approval payload), not on
 * fresh arguments: a push sends exactly the approved commit, a PR uses the approved title.
 */
import type { Approval } from '../../approval/index.js';
import type { McpToolDefinition, BundledToolContext } from '../../mcp/index.js';
import type { ApprovalBuilder, ApprovalScopeResolver, PreparedApproval } from '../gateway.js';
import type { ProjectEntry } from '../../projects/manager.js';
import { GIT_APPROVAL_KIND, GitSyncGrants, gitApprovalCopy, type GitApprovalKind } from '../../git/approvals.js';
import { GitRemoteError, REMOTE_NAME, type GitRemoteOps } from '../../git/remote.js';
import { githubRepoFromRemote, type GithubClient, type GithubRepoRef } from '../../git/github.js';
import type { GitStateStore, GitProjectMeta, WorktreeRecord } from '../../git/state.js';
import { sessionBranchName, type SessionWorktreeManager } from '../../git/worktrees.js';
import type { GitRunner } from '../../git/runner.js';
import { setProjectRemote } from '../../git/project-remote.js';
import { assertBranchName, type GitTool } from './index.js';

export const GIT_PUSH_ALLOW_DEFAULT_BRANCH_KEY = 'git.push.allowDefaultBranch';
const GITHUB_HOST = 'github.com';

export interface GitAgentToolsDeps {
  runner: GitRunner;
  gitTool: GitTool;
  remote: GitRemoteOps;
  github: GithubClient;
  projects: { getProject(id: string): ProjectEntry | null };
  store: GitStateStore;
  worktrees: SessionWorktreeManager;
  /** Project a chat session belongs to. */
  projectOfSession: (sessionId: string) => string | undefined;
  activeProjectId: () => string;
  /** Approval record by id (the gateway already validated kind, status and binding). */
  approval: (approvalId: string) => Approval | undefined;
  agentName: (agentId: string | undefined) => string | undefined;
  config: { getConfig(key: string): string | null };
}

export interface GitToolRegistration {
  tool: string;
  sideEffecting: boolean;
  mutatesProject: boolean;
  approvalKind?: GitApprovalKind;
}

export const GIT_TOOL_REGISTRATIONS: readonly GitToolRegistration[] = [
  { tool: 'git_status', sideEffecting: false, mutatesProject: false },
  { tool: 'git_log', sideEffecting: false, mutatesProject: false },
  { tool: 'git_diff', sideEffecting: false, mutatesProject: false },
  { tool: 'git_show', sideEffecting: false, mutatesProject: false },
  { tool: 'git_branch_list', sideEffecting: false, mutatesProject: false },
  { tool: 'git_read_file', sideEffecting: false, mutatesProject: false },
  { tool: 'git_list_files', sideEffecting: false, mutatesProject: false },
  { tool: 'github_pr_list', sideEffecting: false, mutatesProject: false },
  { tool: 'github_pr_status', sideEffecting: false, mutatesProject: false },
  { tool: 'git_remote_list', sideEffecting: false, mutatesProject: false },
  { tool: 'github_repo_list', sideEffecting: false, mutatesProject: false },
  { tool: 'git_add', sideEffecting: true, mutatesProject: true, approvalKind: GIT_APPROVAL_KIND.add },
  { tool: 'git_commit', sideEffecting: true, mutatesProject: true, approvalKind: GIT_APPROVAL_KIND.commit },
  { tool: 'git_branch_create', sideEffecting: true, mutatesProject: true, approvalKind: GIT_APPROVAL_KIND.branchCreate },
  { tool: 'git_checkout', sideEffecting: true, mutatesProject: true, approvalKind: GIT_APPROVAL_KIND.checkout },
  { tool: 'git_write_file', sideEffecting: true, mutatesProject: true, approvalKind: GIT_APPROVAL_KIND.writeFile },
  { tool: 'git_fetch', sideEffecting: true, mutatesProject: false, approvalKind: GIT_APPROVAL_KIND.sync },
  { tool: 'git_pull', sideEffecting: true, mutatesProject: true, approvalKind: GIT_APPROVAL_KIND.sync },
  { tool: 'git_push', sideEffecting: true, mutatesProject: false, approvalKind: GIT_APPROVAL_KIND.push },
  { tool: 'git_merge_session', sideEffecting: true, mutatesProject: true, approvalKind: GIT_APPROVAL_KIND.merge },
  { tool: 'github_pr_create', sideEffecting: true, mutatesProject: false, approvalKind: GIT_APPROVAL_KIND.pr },
  { tool: 'git_remote_set', sideEffecting: true, mutatesProject: false, approvalKind: GIT_APPROVAL_KIND.remote },
];

const MUTATING = new Set(GIT_TOOL_REGISTRATIONS.filter((r) => r.mutatesProject).map((r) => r.tool));
/** Network tools that may run longer than the default 30 s tool deadline. */
export const GIT_NETWORK_TOOLS: ReadonlySet<string> = new Set(['git_fetch', 'git_pull', 'git_push', 'github_pr_create', 'github_pr_list', 'github_pr_status', 'github_repo_list']);

const subpathProp = { subpath: { type: 'string', description: 'Limit to this subdirectory of the repository' } };

export const GIT_TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  {
    name: 'git_status',
    description: 'Show the working tree status of the project repository: current branch, staged changes, unstaged modifications, deletions and untracked files. Paths are relative to the repository root.',
    inputSchema: { type: 'object', properties: { ...subpathProp } },
  },
  {
    name: 'git_log',
    description: 'Get recent git commit history',
    inputSchema: {
      type: 'object',
      properties: { depth: { type: 'number', description: 'Number of commits to retrieve (1-200)', default: 10 }, ...subpathProp },
    },
  },
  {
    name: 'git_diff',
    description: 'Show changes as a file list with line counts plus unified hunks (capped). Default: working tree vs index (unstaged). staged=true: what the next commit contains. against=<ref>: working tree vs that commit, e.g. the default branch. Untracked files are listed by name.',
    inputSchema: {
      type: 'object',
      properties: {
        staged: { type: 'boolean', description: 'Diff the index against HEAD' },
        against: { type: 'string', description: 'Compare the working tree with this commit/branch' },
        maxChars: { type: 'number', description: 'Patch budget in characters (1000-60000, default 20000)' },
        ...subpathProp,
      },
    },
  },
  {
    name: 'git_show',
    description: 'Show a commit (message, author, changed files, capped patch). With path: the content of that file at the commit.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Commit, branch or tag (default HEAD)' },
        path: { type: 'string', description: 'Repository-relative file path to print at that commit' },
        maxChars: { type: 'number', description: 'Output budget in characters (1000-60000, default 20000)' },
      },
    },
  },
  {
    name: 'git_branch_list',
    description: 'List local branches (current one marked) with upstream tracking; all=true also lists remote-tracking branches.',
    inputSchema: { type: 'object', properties: { all: { type: 'boolean' } } },
  },
  {
    name: 'git_read_file',
    description: 'Read a file from your working copy of the repository (your session branch once you have changed something).',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Path relative to the repository root' }, maxChars: { type: 'number' } },
      required: ['path'],
    },
  },
  {
    name: 'git_list_files',
    description: 'List the files and folders of your working copy (tracked files and new ones that are not ignored). Use this to see what the project contains before reading files; git_status only shows changes, so a clean status does not mean an empty project. Folders deeper than depth are shown with a file count.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Folder to list, relative to the repository root (default: the root)' },
        depth: { type: 'number', description: 'Levels of folders to expand (1-10, default 2)' },
        glob: { type: 'string', description: 'Only files matching this pattern, e.g. "*.md" or "src/**/*.ts"' },
        limit: { type: 'number', description: 'Most entries to return (default 200)' },
      },
    },
  },
  {
    name: 'git_write_file',
    description: 'Create or overwrite a file in your working copy (your own session branch; other chats are not affected). Files under .git cannot be written. Stage with git_add and commit with git_commit afterwards.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path relative to the repository root' },
        content: { type: 'string', description: 'Full new file content (UTF-8, at most 1 MB)' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'git_add',
    description: 'Stage files (including deletions) for the next commit. Plain paths only (no pathspec magic); .git is never staged.',
    inputSchema: {
      type: 'object',
      properties: {
        filepath: { type: 'string', description: 'File path relative to the repository (or subpath)' },
        paths: { type: 'array', items: { type: 'string' }, maxItems: 100, description: 'Several file paths at once' },
        ...subpathProp,
      },
    },
  },
  {
    name: 'git_commit',
    description: 'Commit the staged changes. The author is always the owner; you are credited automatically with a Co-authored-by trailer.',
    inputSchema: {
      type: 'object',
      properties: { message: { type: 'string', description: 'Commit message' }, ...subpathProp },
      required: ['message'],
    },
  },
  {
    name: 'git_branch_create',
    description: 'Create a local branch (without switching to it).',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'New branch name' },
        startPoint: { type: 'string', description: 'Commit or branch to start from (default HEAD)' },
      },
      required: ['name'],
    },
  },
  {
    name: 'git_checkout',
    description: 'Switch your session working copy to another branch: a local one, a remote one such as origin/develop (you get a local branch that tracks it, at the remote\'s latest fetched commit), or a new one from HEAD with create=true. Refuses with uncommitted changes unless discardChanges=true, which drops them. Only works in your own session worktree.',
    inputSchema: {
      type: 'object',
      properties: {
        branch: { type: 'string', description: 'Local branch name, or remote/branch such as origin/develop' },
        create: { type: 'boolean' },
        discardChanges: { type: 'boolean', description: 'Explicitly throw away uncommitted changes to tracked files' },
      },
      required: ['branch'],
    },
  },
  {
    name: 'git_fetch',
    description: 'Fetch new commits from the remote (no local branches change). Without branch only the branches this copy already follows are fetched (often just the default one): to get another remote branch, name it, then check out origin/<branch>. The owner is asked once per chat.',
    inputSchema: {
      type: 'object',
      properties: {
        remote: { type: 'string', default: 'origin' },
        branch: { type: 'string', description: 'One remote branch to fetch, e.g. develop' },
      },
    },
  },
  {
    name: 'git_pull',
    description: 'Fetch and fast-forward your branch to its upstream (or to the default branch on the remote for a fresh session branch). Never merges or rebases: diverged history or conflicting local changes stop the pull and are reported. The owner is asked once per chat.',
    inputSchema: { type: 'object', properties: { remote: { type: 'string', default: 'origin' } } },
  },
  {
    name: 'git_push',
    description: 'Push your current branch (normally your session branch) to the remote. Always asks the owner, showing the commits. Never forced; pushing to the default branch is off unless the owner allowed it.',
    inputSchema: { type: 'object', properties: { remote: { type: 'string', default: 'origin' } } },
  },
  {
    name: 'git_merge_session',
    description: 'At the end of a task, merge your session branch into the default branch of the project checkout (fast-forward when possible). Always asks the owner. Commit everything first; conflicts abort the merge and are reported.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'github_pr_create',
    description: 'Open a GitHub pull request from your pushed session branch into the default branch. Always asks the owner. Push first with git_push. Returns the PR number and URL.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', maxLength: 256 },
        body: { type: 'string', maxLength: 20000 },
        draft: { type: 'boolean' },
      },
      required: ['title'],
    },
  },
  {
    name: 'github_pr_list',
    description: 'List pull requests of the project\'s GitHub repository.',
    inputSchema: {
      type: 'object',
      properties: {
        state: { type: 'string', enum: ['open', 'closed', 'all'], default: 'open' },
        mine: { type: 'boolean', description: 'Only pull requests from your current branch' },
        limit: { type: 'number', default: 20 },
      },
    },
  },
  {
    name: 'github_pr_status',
    description: 'State, checks and reviews of a pull request (default: the one from your current branch).',
    inputSchema: { type: 'object', properties: { number: { type: 'number' } } },
  },
  {
    name: 'git_remote_list',
    description: 'List the project repository\'s remotes (name, fetch/push URL, host). A project imported from a computer or created on the phone may have none.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'git_remote_set',
    description: 'Add a remote, or point an existing one at another URL (default name origin). HTTPS URLs only, without credentials: the GitHub account signed in on the phone is used for fetch/pull/push. Always asks the owner. Find the owner\'s GitHub repositories with github_repo_list.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', default: 'origin', description: 'Remote name' },
        url: { type: 'string', description: 'https://github.com/<owner>/<repo>.git' },
      },
      required: ['url'],
    },
  },
  {
    name: 'github_repo_list',
    description: 'List GitHub repositories the PocketAgents GitHub app can access for the signed-in account (most recently updated first): name, full_name, private, default_branch, clone_url. Use query to filter by name. A repository missing here may exist but not be shared with the app.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Filter by owner/name or description' },
        page: { type: 'number', default: 1 },
        perPage: { type: 'number', default: 30, description: '1-100' },
      },
    },
  },
];

interface CallContext {
  projectId: string;
  project: ProjectEntry;
  root: string;
  meta: GitProjectMeta | null;
  record: WorktreeRecord | null;
  /** The call runs in this session's own worktree. */
  inSessionWorktree: boolean;
  defaultBranch: string | null;
  accountRef: string | undefined;
}

type Args = Record<string, unknown>;
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

export function createGitAgentTools(deps: GitAgentToolsDeps) {
  const grants = new GitSyncGrants();

  const projectIdFor = (sessionId: string | undefined): string =>
    (sessionId && deps.projectOfSession(sessionId)) || deps.activeProjectId();

  async function context(ctx: { agentId?: string; sessionId?: string }, mutating: boolean): Promise<CallContext> {
    const projectId = projectIdFor(ctx.sessionId);
    const project = deps.projects.getProject(projectId);
    if (!project) throw new Error(`PROJECT_NOT_FOUND: ${projectId}`);
    const root = await deps.worktrees.resolveRoot({ projectId, sessionId: ctx.sessionId, agentId: ctx.agentId, mutating });
    const meta = project.type === 'git_repo' ? deps.store.getMeta(projectId) : null;
    const record = ctx.sessionId && project.type === 'git_repo' ? deps.store.getWorktree(projectId, ctx.sessionId) : null;
    const inSessionWorktree = Boolean(record && (record.status === 'active') && record.path === root);
    return {
      projectId,
      project,
      root,
      meta,
      record,
      inSessionWorktree,
      defaultBranch: meta?.defaultBranch ?? record?.baseBranch ?? null,
      accountRef: meta?.accountRef ?? undefined,
    };
  }

  function allowDefaultBranchPush(): boolean {
    try {
      const raw = deps.config.getConfig(GIT_PUSH_ALLOW_DEFAULT_BRANCH_KEY);
      if (!raw) return false;
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed === 'boolean') return parsed;
      const obj = parsed as { value?: unknown; config?: unknown; enabled?: unknown };
      return obj?.value === true || obj?.config === true || obj?.enabled === true;
    } catch {
      return false;
    }
  }

  function approvedPayload(ctx: BundledToolContext, kind: GitApprovalKind): Record<string, unknown> {
    const approval = ctx.approvalId ? deps.approval(ctx.approvalId) : undefined;
    if (!approval || approval.kind !== kind || approval.status !== 'approved') {
      throw new Error('APPROVAL_REQUIRED: the owner has not approved this action');
    }
    return approval.payload && typeof approval.payload === 'object' ? approval.payload as Record<string, unknown> : {};
  }

  function githubRepoOf(c: CallContext): GithubRepoRef {
    const host = c.meta?.host ?? null;
    if (host && host !== GITHUB_HOST) {
      throw new Error(`GITHUB_UNSUPPORTED_HOST: pull requests are only supported for github.com repositories (this project is on ${host})`);
    }
    const repo = githubRepoFromRemote(c.meta?.remoteUrl);
    if (!repo) throw new Error('GITHUB_UNSUPPORTED_HOST: this project has no github.com remote');
    return repo;
  }

  async function listCommits(root: string, range: string, signal?: AbortSignal): Promise<{ count: number; commits: Array<{ oid: string; subject: string }> }> {
    const count = await deps.runner.run(['rev-list', '--count', range], { root, signal, timeoutMs: 30_000 });
    const log = await deps.runner.run(['log', '--max-count=20', '--no-color', '--format=%H%x1f%s', range], { root, signal, timeoutMs: 30_000 });
    return {
      count: count.code === 0 ? Number(count.stdout.trim()) || 0 : 0,
      commits: log.code === 0 ? log.stdout.split('\n').filter(Boolean).map((l) => {
        const [oid, subject] = l.split('\x1f');
        return { oid, subject: (subject ?? '').slice(0, 200) };
      }) : [],
    };
  }

  function prepared(kind: GitApprovalKind, tool: string, payload: Record<string, unknown>, agentName: string, riskTier: 'external' | 'write' | 'destructive'): PreparedApproval {
    const copy = gitApprovalCopy(kind, payload, agentName)!;
    return {
      kind,
      toolName: tool,
      summary: copy.summary,
      policy: 'wake_and_ask',
      payload: { ...payload, agentName, prompt: copy.prompt, riskTier },
    };
  }

  /** Session's commits ahead of its base, its tip and dirty files (merge preconditions). */
  async function sessionWork(c: CallContext, signal?: AbortSignal) {
    const record = c.record;
    if (!record || (record.status !== 'active' && record.status !== 'parked')) {
      throw new Error('NO_SESSION_WORKTREE: this chat has no session branch to merge');
    }
    const main = c.project.workspaceDir;
    const tip = await deps.remote.revParse(main, `refs/heads/${record.branch}`, signal);
    if (!tip) throw new Error('BRANCH_MISSING: the session branch no longer exists');
    const work = await listCommits(main, `refs/heads/${record.baseBranch}..${tip}`, signal);
    let dirty: string[] = [];
    if (record.status === 'active') {
      const status = await deps.runner.run(['status', '--porcelain=v1', '-z', '--untracked-files=normal'], { root: record.path, signal, timeoutMs: 30_000 }).catch(() => null);
      dirty = status?.code === 0 ? status.stdout.split('\0').filter((e) => e.length > 3).map((e) => e.slice(3)) : [];
    }
    return { record, tip, ...work, dirty };
  }

  // -------------------------------------------------------------------------------
  // Approval builders (asked before the call runs)
  // -------------------------------------------------------------------------------

  const buildApproval: ApprovalBuilder = async (tool, args, ctx) => {
    const agentName = ctx.agentName ?? deps.agentName(ctx.agentId) ?? 'The agent';
    const binding = { agentId: ctx.agentId ?? '', ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}) };
    switch (tool) {
      case 'git_fetch':
      case 'git_pull': {
        const c = await context(ctx, false);
        const remote = str(args.remote) ?? 'origin';
        const { host } = await deps.remote.remoteUrl(c.root, remote, ctx.signal);
        return prepared(GIT_APPROVAL_KIND.sync, tool, { ...binding, projectId: c.projectId, remote, host }, agentName, 'external');
      }
      case 'git_push': {
        const c = await context(ctx, false);
        const plan = await deps.remote.pushPlan(c.root, { remote: str(args.remote) ?? 'origin', defaultBranch: c.defaultBranch, signal: ctx.signal });
        if (plan.isDefaultBranch && !allowDefaultBranchPush()) {
          return { error: `PUSH_DEFAULT_BRANCH_BLOCKED: pushing to the default branch '${plan.branch}' is turned off (owner setting ${GIT_PUSH_ALLOW_DEFAULT_BRANCH_KEY}); work on your session branch and push that` };
        }
        if (plan.remoteOid === plan.headOid) return { error: `NOTHING_TO_PUSH: ${plan.remote}/${plan.branch} is already at ${plan.headOid.slice(0, 7)}` };
        if (plan.commitCount === 0) return { error: `NOTHING_TO_PUSH: '${plan.branch}' has no commits that ${plan.baseRef ?? 'the remote'} does not have; commit first` };
        return prepared(GIT_APPROVAL_KIND.push, tool, {
          ...binding,
          projectId: c.projectId,
          remote: plan.remote,
          remoteUrl: plan.remoteUrl,
          host: plan.host,
          branch: plan.branch,
          headOid: plan.headOid,
          remoteOid: plan.remoteOid,
          baseRef: plan.baseRef,
          commitCount: plan.commitCount,
          commits: plan.commits,
        }, agentName, 'external');
      }
      case 'git_merge_session': {
        const c = await context(ctx, false);
        const work = await sessionWork(c, ctx.signal);
        if (work.dirty.length > 0) {
          return { error: `SESSION_UNCOMMITTED_CHANGES: commit (git_add + git_commit) or discard first: ${work.dirty.slice(0, 20).join(', ')}` };
        }
        if (work.count === 0) return { error: `NOTHING_TO_MERGE: '${work.record.branch}' has no commits beyond ${work.record.baseBranch}` };
        return prepared(GIT_APPROVAL_KIND.merge, tool, {
          ...binding,
          projectId: c.projectId,
          branch: work.record.branch,
          baseBranch: work.record.baseBranch,
          headOid: work.tip,
          commitCount: work.count,
          commits: work.commits,
        }, agentName, 'write');
      }
      case 'github_pr_create': {
        const c = await context(ctx, false);
        const repo = githubRepoOf(c);
        const title = (str(args.title) ?? '').trim();
        if (!title || title.length > 256) return { error: 'INVALID_ARGUMENT: title is required (at most 256 characters)' };
        const body = (str(args.body) ?? '').slice(0, 20_000);
        const branch = await deps.remote.currentBranch(c.root, ctx.signal);
        if (!branch) return { error: 'DETACHED_HEAD: check out your session branch first' };
        const base = c.defaultBranch;
        if (!base) return { error: 'NO_DEFAULT_BRANCH: the project has no default branch' };
        if (branch === base) return { error: `INVALID_ARGUMENT: '${branch}' is the default branch; open pull requests from your session branch` };
        const head = await deps.remote.revParse(c.root, 'HEAD', ctx.signal);
        const pushed = await deps.remote.revParse(c.root, `refs/remotes/origin/${branch}`, ctx.signal);
        if (!pushed) return { error: `PUSH_REQUIRED: '${branch}' is not on the remote yet; call git_push first` };
        if (pushed !== head) return { error: `UNPUSHED_COMMITS: '${branch}' has commits the remote does not have; call git_push first` };
        const baseOid = await deps.remote.revParse(c.root, `refs/remotes/origin/${base}`, ctx.signal) ?? await deps.remote.revParse(c.root, `refs/heads/${base}`, ctx.signal);
        const work = await listCommits(c.root, baseOid ? `${baseOid}..${head}` : head!, ctx.signal);
        return prepared(GIT_APPROVAL_KIND.pr, tool, {
          ...binding,
          projectId: c.projectId,
          owner: repo.owner,
          repo: repo.repo,
          head: branch,
          headOid: head,
          base,
          title,
          body,
          draft: args.draft === true,
          commitCount: work.count,
          commits: work.commits,
        }, agentName, 'external');
      }
      case 'git_remote_set': {
        const c = await context(ctx, false);
        if (c.project.type !== 'git_repo') return { error: 'PROJECT_TYPE_RESTRICTED: only git_repo projects have remotes' };
        const name = str(args.name) || 'origin';
        if (!REMOTE_NAME.test(name)) return { error: `INVALID_REMOTE: '${name.slice(0, 40)}' is not a valid remote name` };
        const target = deps.remote.validateRemoteUrl(str(args.url) ?? '');
        const existing = (await deps.remote.listRemotes(c.project.workspaceDir, ctx.signal)).find((r) => r.name === name);
        if (existing?.fetchUrl === target.url) return { error: `REMOTE_UNCHANGED: ${name} already points at ${target.url}` };
        return prepared(GIT_APPROVAL_KIND.remote, tool, {
          ...binding,
          projectId: c.projectId,
          remote: name,
          url: target.url,
          host: target.host,
          previousUrl: existing?.fetchUrl ?? null,
          action: existing ? 'update' : 'add',
        }, agentName, 'external');
      }
      case 'git_write_file': {
        const c = await context(ctx, true);
        const path = str(args.path) || 'file';
        return prepared(GIT_APPROVAL_KIND.writeFile, tool, {
          ...binding,
          projectId: c.projectId,
          path,
        }, agentName, 'write');
      }
      case 'git_add': {
        const c = await context(ctx, true);
        const paths = Array.isArray(args.paths) ? args.paths.filter((p): p is string => typeof p === 'string') : [];
        if (typeof args.filepath === 'string' && args.filepath) paths.unshift(args.filepath);
        return prepared(GIT_APPROVAL_KIND.add, tool, {
          ...binding,
          projectId: c.projectId,
          files: paths,
          fileCount: paths.length,
        }, agentName, 'write');
      }
      case 'git_commit': {
        const c = await context(ctx, true);
        const message = str(args.message) || '';
        // Also fetch staged files for the ask card
        let files: string[] = [];
        try {
          const status = await deps.gitTool.status(str(args.subpath) ?? '', { signal: ctx.signal, agentName, workspaceDir: c.root });
          files = status.entries.filter((e) => e.staged).map((e) => e.filepath);
        } catch {
          /* fallback to empty */
        }
        return prepared(GIT_APPROVAL_KIND.commit, tool, {
          ...binding,
          projectId: c.projectId,
          message,
          files,
          fileCount: files.length,
        }, agentName, 'write');
      }
      case 'git_branch_create': {
        const c = await context(ctx, true);
        const branch = str(args.name) || '';
        return prepared(GIT_APPROVAL_KIND.branchCreate, tool, {
          ...binding,
          projectId: c.projectId,
          branch,
        }, agentName, 'write');
      }
      case 'git_checkout': {
        const c = await context(ctx, true);
        const branch = str(args.branch) || '';
        const discardChanges = args.discardChanges === true;
        return prepared(GIT_APPROVAL_KIND.checkout, tool, {
          ...binding,
          projectId: c.projectId,
          branch,
          discardChanges,
        }, agentName, discardChanges ? 'destructive' as const : 'write');
      }
      default:
        return null;
    }
  };

  /** git_sync: a decided ask covers this agent's fetch/pull in the same session + project. */
  const approvalScope: ApprovalScopeResolver = (tool, _args, ctx) => {
    if (tool !== 'git_fetch' && tool !== 'git_pull') return null;
    return grants.lookup(ctx.agentId, ctx.sessionId, projectIdFor(ctx.sessionId));
  };

  // -------------------------------------------------------------------------------
  // Handler
  // -------------------------------------------------------------------------------

  async function run(tool: string, args: Args, ctx: BundledToolContext): Promise<unknown> {
    const gitCtx = async (mutating: boolean) => {
      const c = await context(ctx, mutating);
      return { c, call: { signal: ctx.signal, agentName: deps.agentName(ctx.agentId), workspaceDir: c.root } };
    };
    const subpath = str(args.subpath) ?? '';
    switch (tool) {
      case 'git_status': {
        const { call } = await gitCtx(false);
        return await deps.gitTool.status(subpath, call);
      }
      case 'git_log': {
        const { call } = await gitCtx(false);
        return await deps.gitTool.log(typeof args.depth === 'number' ? args.depth : 10, subpath, call);
      }
      case 'git_diff': {
        const { call } = await gitCtx(false);
        return await deps.gitTool.diff({ staged: args.staged === true, against: str(args.against), subpath, maxChars: typeof args.maxChars === 'number' ? args.maxChars : undefined }, call);
      }
      case 'git_show': {
        const { call } = await gitCtx(false);
        return await deps.gitTool.show({ ref: str(args.ref), path: str(args.path), maxChars: typeof args.maxChars === 'number' ? args.maxChars : undefined }, call);
      }
      case 'git_branch_list': {
        const { call } = await gitCtx(false);
        return await deps.gitTool.branchList({ all: args.all === true }, call);
      }
      case 'git_read_file': {
        const { call } = await gitCtx(false);
        return await deps.gitTool.readFile(str(args.path) ?? '', { maxChars: typeof args.maxChars === 'number' ? args.maxChars : undefined }, call);
      }
      case 'git_list_files': {
        const { call } = await gitCtx(false);
        return await deps.gitTool.listFiles({
          path: str(args.path),
          depth: typeof args.depth === 'number' ? args.depth : undefined,
          glob: str(args.glob),
          limit: typeof args.limit === 'number' ? args.limit : undefined,
        }, call);
      }
      case 'git_write_file': {
        const { call } = await gitCtx(true);
        return await deps.gitTool.writeFile(str(args.path) ?? '', typeof args.content === 'string' ? args.content : (undefined as unknown as string), call);
      }
      case 'git_add': {
        const { call } = await gitCtx(true);
        const paths = Array.isArray(args.paths) ? args.paths.filter((p): p is string => typeof p === 'string') : [];
        if (typeof args.filepath === 'string') paths.unshift(args.filepath);
        return await deps.gitTool.addPaths(paths, subpath, call);
      }
      case 'git_commit': {
        const { call } = await gitCtx(true);
        // Only the message is honoured; any author fields an agent sends are ignored.
        return await deps.gitTool.commit({ message: str(args.message) ?? '', subpath }, call);
      }
      case 'git_branch_create': {
        const { call } = await gitCtx(true);
        return await deps.gitTool.branchCreate(str(args.name) ?? '', str(args.startPoint), call);
      }
      case 'git_checkout': {
        const { c, call } = await gitCtx(true);
        if (!c.inSessionWorktree || !c.record) {
          throw new Error('CHECKOUT_REQUIRES_SESSION_WORKTREE: git_checkout only switches branches in your own session worktree, never the project checkout');
        }
        const branch = assertBranchName(args.branch);
        if (branch === c.defaultBranch) {
          throw new Error(`BRANCH_IN_USE: '${branch}' is the default branch, checked out in the project checkout. To work from the remote's copy on a branch of your own, check out 'origin/${branch}'.`);
        }
        // `origin/<name>` whose local branch another working copy holds lands on a branch of this chat.
        const ownBranch = sessionBranchName(ctx.agentId, c.record.sessionId, branch.slice(branch.indexOf('/') + 1));
        const result = await deps.gitTool.checkout({ branch, create: args.create === true, discardChanges: args.discardChanges === true, ownBranch }, call);
        // The session now works on this branch: merge/push/finish follow it.
        deps.store.putWorktree({ ...c.record, branch: result.branch, lastUsedAt: Date.now() });
        return result;
      }
      case 'git_fetch': {
        approvedPayload(ctx, GIT_APPROVAL_KIND.sync);
        const { c } = await gitCtx(false);
        grants.record(ctx.agentId, ctx.sessionId, c.projectId, ctx.approvalId!);
        return await deps.remote.fetch(c.root, { remote: str(args.remote) ?? 'origin', accountRef: c.accountRef, signal: ctx.signal, ...(str(args.branch) ? { branch: str(args.branch) } : {}) });
      }
      case 'git_pull': {
        approvedPayload(ctx, GIT_APPROVAL_KIND.sync);
        const { c } = await gitCtx(true);
        grants.record(ctx.agentId, ctx.sessionId, c.projectId, ctx.approvalId!);
        const remote = str(args.remote) ?? 'origin';
        const base = c.inSessionWorktree ? c.record?.baseBranch : c.defaultBranch;
        return await deps.remote.pullFastForward(c.root, { remote, accountRef: c.accountRef, signal: ctx.signal, ...(base ? { fallbackTarget: `${remote}/${base}` } : {}) });
      }
      case 'git_push': {
        const p = approvedPayload(ctx, GIT_APPROVAL_KIND.push);
        const { c } = await gitCtx(false);
        if (p.projectId !== c.projectId) throw new GitRemoteError('PUSH_CONTEXT_CHANGED', 'the chat moved to another project since the push was approved');
        const branch = String(p.branch);
        if (branch === c.defaultBranch && !allowDefaultBranchPush()) {
          throw new GitRemoteError('PUSH_DEFAULT_BRANCH_BLOCKED', `pushing to the default branch '${branch}' is turned off`);
        }
        const result = await deps.remote.push(c.root, { branch, headOid: String(p.headOid) }, { remote: String(p.remote ?? 'origin'), accountRef: c.accountRef, signal: ctx.signal });
        return {
          ok: true,
          pushed: typeof p.commitCount === 'number' ? p.commitCount : 0,
          remote: result.remote,
          branch: result.branch,
          oid: result.oid,
          createdRemoteBranch: result.created,
          text: `Pushed ${p.commitCount} commit${p.commitCount === 1 ? '' : 's'} to ${result.remote}/${result.branch}.`,
        };
      }
      case 'git_merge_session': {
        const p = approvedPayload(ctx, GIT_APPROVAL_KIND.merge);
        const { c } = await gitCtx(false);
        if (p.projectId !== c.projectId || !ctx.sessionId) throw new Error('MERGE_CONTEXT_CHANGED: ask again');
        const work = await sessionWork(c, ctx.signal);
        if (work.tip !== p.headOid || work.record.branch !== p.branch) {
          throw new Error(`MERGE_CONTEXT_CHANGED: '${work.record.branch}' changed since the merge was approved; ask again`);
        }
        const result = await deps.worktrees.finish(c.projectId, ctx.sessionId, 'merge');
        if (!result.ok) {
          const detail = result.conflicts?.length ? ` (conflicts: ${result.conflicts.join(', ')})` : result.files?.length ? ` (${result.files.join(', ')})` : '';
          throw new Error(`${result.error ?? 'MERGE_FAILED'}${detail}`);
        }
        return { ...result, baseBranch: work.record.baseBranch };
      }
      case 'github_pr_create': {
        const p = approvedPayload(ctx, GIT_APPROVAL_KIND.pr);
        const { c } = await gitCtx(false);
        if (p.projectId !== c.projectId) throw new Error('PR_CONTEXT_CHANGED: ask again');
        const pull = await deps.github.createPullRequest({
          repo: { owner: String(p.owner), repo: String(p.repo) },
          head: String(p.head),
          base: String(p.base),
          title: String(p.title),
          body: typeof p.body === 'string' ? p.body : '',
          draft: p.draft === true,
          accountRef: c.accountRef ?? `git:${GITHUB_HOST}`,
          signal: ctx.signal,
        });
        return { ok: true, ...pull, text: `Opened PR #${pull.number}: ${pull.url}` };
      }
      case 'github_pr_list': {
        const { c } = await gitCtx(false);
        const repo = githubRepoOf(c);
        const head = args.mine === true ? await deps.remote.currentBranch(c.root, ctx.signal) ?? undefined : undefined;
        const state = args.state === 'closed' || args.state === 'all' ? args.state : 'open';
        const pulls = await deps.github.listPullRequests({
          repo, state, head, limit: typeof args.limit === 'number' ? args.limit : 20, accountRef: c.accountRef ?? `git:${GITHUB_HOST}`, signal: ctx.signal,
        });
        return { repo: `${repo.owner}/${repo.repo}`, results: pulls };
      }
      case 'github_pr_status': {
        const { c } = await gitCtx(false);
        const repo = githubRepoOf(c);
        const accountRef = c.accountRef ?? `git:${GITHUB_HOST}`;
        let number = typeof args.number === 'number' && Number.isInteger(args.number) && args.number > 0 ? args.number : undefined;
        if (number === undefined) {
          const branch = await deps.remote.currentBranch(c.root, ctx.signal);
          if (!branch) throw new Error('DETACHED_HEAD: pass the pull request number');
          const mine = await deps.github.listPullRequests({ repo, state: 'all', head: branch, limit: 1, accountRef, signal: ctx.signal });
          if (mine.length === 0) throw new Error(`PR_NOT_FOUND: no pull request from '${branch}'`);
          number = mine[0].number;
        }
        return await deps.github.pullRequestStatus({ repo, number, accountRef, signal: ctx.signal });
      }
      case 'git_remote_list': {
        const { c } = await gitCtx(false);
        const remotes = await deps.remote.listRemotes(c.root, ctx.signal);
        return {
          remotes,
          ...(remotes.length === 0 ? { text: 'This repository has no remotes. Add one with git_remote_set (the owner is asked).' } : {}),
        };
      }
      case 'git_remote_set': {
        const p = approvedPayload(ctx, GIT_APPROVAL_KIND.remote);
        const { c } = await gitCtx(false);
        if (p.projectId !== c.projectId) throw new Error('REMOTE_CONTEXT_CHANGED: the chat moved to another project since this was approved; ask again');
        // Exactly what the owner approved, not fresh arguments.
        const result = await setProjectRemote(deps, c.projectId, String(p.remote), String(p.url), ctx.signal);
        return {
          ok: true,
          ...result,
          text: result.action === 'added' ? `Added remote ${result.remote} → ${result.url}.` : `Remote ${result.remote} now points at ${result.url}.`,
        };
      }
      case 'github_repo_list': {
        // The phone's GitHub sign-in; works in any project (also one without a remote).
        const accountRef = `git:${GITHUB_HOST}`;
        const page = await deps.github.listReposPage({
          query: str(args.query),
          page: typeof args.page === 'number' ? args.page : 1,
          perPage: typeof args.perPage === 'number' ? args.perPage : 30,
          accountRef,
          signal: ctx.signal,
        });
        return {
          page: page.page,
          perPage: page.perPage,
          hasMore: page.hasMore,
          total: page.total,
          repos: page.repos.map((r) => ({
            name: r.name,
            full_name: r.fullName,
            private: r.private,
            default_branch: r.defaultBranch,
            clone_url: r.cloneUrl,
            ...(r.description ? { description: r.description } : {}),
          })),
          // Only repositories the PocketAgents GitHub app is installed on are visible; say so, or the
          // agent concludes a missing repository does not exist.
          note: page.emptyReason === 'NO_APP_REPOS'
            ? 'The PocketAgents GitHub app is not installed on any repository of this account. The owner can install it at https://github.com/apps/pocketagent-app/installations/new.'
            : 'Only repositories the PocketAgents GitHub app has been given are listed. If a repository is missing, the owner can add it in the app under Settings › Accounts › Choose repositories.',
        };
      }
      default:
        return { ok: false, error: `Unknown git tool: ${tool}` };
    }
  }

  async function handler(tool: string, args: Args, ctx: BundledToolContext): Promise<unknown> {
    try {
      return await run(tool, args ?? {}, ctx);
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      const details = e instanceof GitRemoteError && Object.keys(e.details).length > 0 ? { details: e.details } : {};
      return { ok: false, error: deps.runner.scrub(error), ...details };
    }
  }

  return {
    definitions: GIT_TOOL_DEFINITIONS,
    registrations: GIT_TOOL_REGISTRATIONS,
    handler,
    buildApproval,
    approvalScope,
    grants,
    isMutating: (tool: string) => MUTATING.has(tool),
  };
}
