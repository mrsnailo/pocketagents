/**
 * Git/GitHub approval kinds and owner-facing copy (docs/git-integration-design.md §7).
 *
 *   git_push   always asks: agent, remote/branch, commit list. Never force.
 *   git_merge  always asks: end-of-session merge into the default branch.
 *   github_pr  always asks: opening a pull request.
 *   git_sync   fetch/pull: asked once, then covers this agent's fetch/pull calls in
 *              the same chat session and project for SYNC_GRANT_TTL_MS.
 *   git_remote always asks: adding a remote or pointing one at another URL (where
 *              later pushes and pulls go).
 *
 * Kinds are enforced by the ToolGateway (`approvalKind` registrations): they never
 * authorize browser tools or generic tool calls, and nothing else authorizes them.
 * add/commit/branch_create/checkout/write keep the generic project-mutation ask.
 */

export const GIT_APPROVAL_KIND = {
  push: 'git_push',
  merge: 'git_merge',
  pr: 'github_pr',
  sync: 'git_sync',
  writeFile: 'git_write_file',
  add: 'git_add',
  commit: 'git_commit',
  branchCreate: 'git_branch_create',
  checkout: 'git_checkout',
  remote: 'git_remote',
} as const;

export type GitApprovalKind = (typeof GIT_APPROVAL_KIND)[keyof typeof GIT_APPROVAL_KIND];

/** How long one git_sync approval covers further fetch/pull calls of the session. */
export const SYNC_GRANT_TTL_MS = 30 * 60 * 1000;

export interface ApprovalCopy {
  /** Card headline: "Code Reviewer wants to push 3 commits to origin/pa/…". */
  summary: string;
  /** Question form for notifications: "Let Code Reviewer push 3 commits to origin/pa/…?". */
  prompt: string;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Human copy for a git ask; null for kinds this module does not own. */
export function gitApprovalCopy(kind: string, payload: Record<string, unknown>, agentName: string): ApprovalCopy | null {
  switch (kind) {
    case GIT_APPROVAL_KIND.push: {
      const target = `${str(payload.remote) || 'origin'}/${str(payload.branch)}`;
      const commits = plural(num(payload.commitCount), 'commit');
      return { summary: `${agentName} wants to push ${commits} to ${target}`, prompt: `Let ${agentName} push ${commits} to ${target}?` };
    }
    case GIT_APPROVAL_KIND.merge: {
      const commits = plural(num(payload.commitCount), 'commit');
      const base = str(payload.baseBranch) || 'the default branch';
      return {
        summary: `${agentName} wants to merge ${commits} from ${str(payload.branch)} into ${base}`,
        prompt: `Let ${agentName} merge ${commits} into ${base}?`,
      };
    }
    case GIT_APPROVAL_KIND.pr: {
      const repo = `${str(payload.owner)}/${str(payload.repo)}`;
      const title = str(payload.title).slice(0, 80);
      return {
        summary: `${agentName} wants to open a pull request on ${repo}: “${title}”`,
        prompt: `Let ${agentName} open a pull request from ${str(payload.head)} into ${str(payload.base)}?`,
      };
    }
    case GIT_APPROVAL_KIND.sync: {
      const where = `${str(payload.remote) || 'origin'}${payload.host ? ` (${str(payload.host)})` : ''}`;
      return {
        summary: `${agentName} wants to fetch and pull from ${where}`,
        prompt: `Let ${agentName} fetch and pull from ${where} for this chat?`,
      };
    }
    case GIT_APPROVAL_KIND.writeFile: {
      const path = str(payload.path) || 'a file';
      return {
        summary: `${agentName} wants to edit ${path}`,
        prompt: `Let ${agentName} edit ${path}?`,
      };
    }
    case GIT_APPROVAL_KIND.add: {
      const count = num(payload.fileCount);
      const files = count > 0 ? plural(count, 'file') : (Array.isArray(payload.files) ? plural(payload.files.length, 'file') : 'files');
      return {
        summary: `${agentName} wants to stage ${files}`,
        prompt: `Let ${agentName} stage ${files}?`,
      };
    }
    case GIT_APPROVAL_KIND.commit: {
      const msg = str(payload.message).slice(0, 80) || 'changes';
      return {
        summary: `${agentName} wants to commit “${msg}”`,
        prompt: `Let ${agentName} commit “${msg}”?`,
      };
    }
    case GIT_APPROVAL_KIND.branchCreate: {
      const branch = str(payload.branch) || 'a new branch';
      return {
        summary: `${agentName} wants to create branch ${branch}`,
        prompt: `Let ${agentName} create branch ${branch}?`,
      };
    }
    case GIT_APPROVAL_KIND.checkout: {
      const branch = str(payload.branch) || 'another branch';
      const discard = payload.discardChanges === true;
      return {
        summary: discard
          ? `${agentName} wants to switch to branch ${branch} and discard uncommitted changes`
          : `${agentName} wants to switch to branch ${branch}`,
        prompt: discard
          ? `Let ${agentName} switch to branch ${branch} and discard uncommitted changes?`
          : `Let ${agentName} switch to branch ${branch}?`,
      };
    }
    case GIT_APPROVAL_KIND.remote: {
      const name = str(payload.remote) || 'origin';
      const target = str(payload.url);
      const verb = payload.action === 'update' ? `point ${name} at` : `add remote ${name}:`;
      return {
        summary: `${agentName} wants to ${verb} ${target}`,
        prompt: `Let ${agentName} ${verb} ${target}?`,
      };
    }
    default:
      return null;
  }
}

/**
 * Session-scoped git_sync grants: the first fetch/pull asks; once approved, the same
 * agent's fetch/pull calls in that chat session and project reuse the approval until
 * it lapses. In memory only: a runtime restart asks again.
 */
export class GitSyncGrants {
  private readonly grants = new Map<string, { approvalId: string; expiresAt: number }>();

  constructor(private readonly now: () => number = Date.now, private readonly ttlMs = SYNC_GRANT_TTL_MS) {}

  private key(agentId: string, sessionId: string, projectId: string): string {
    return `${agentId}\u0000${sessionId}\u0000${projectId}`;
  }

  /** Record an approval the owner granted (first use starts the window). */
  record(agentId: string | undefined, sessionId: string | undefined, projectId: string, approvalId: string): void {
    if (!agentId || !sessionId) return;
    const key = this.key(agentId, sessionId, projectId);
    const existing = this.grants.get(key);
    if (existing?.approvalId === approvalId && existing.expiresAt > this.now()) return;
    this.grants.set(key, { approvalId, expiresAt: this.now() + this.ttlMs });
  }

  /** The covering approval id, or null (none, expired, other agent/session/project). */
  lookup(agentId: string | undefined, sessionId: string | undefined, projectId: string | undefined): string | null {
    if (!agentId || !sessionId || !projectId) return null;
    const key = this.key(agentId, sessionId, projectId);
    const grant = this.grants.get(key);
    if (!grant) return null;
    if (grant.expiresAt <= this.now()) {
      this.grants.delete(key);
      return null;
    }
    return grant.approvalId;
  }

  revokeSession(sessionId: string): void {
    for (const key of this.grants.keys()) if (key.split('\u0000')[1] === sessionId) this.grants.delete(key);
  }
}
