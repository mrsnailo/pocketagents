/**
 * Point a project's remote at a URL (agent `git_remote_set`, `pa project import` carrying
 * the source folder's origin). Remotes live in the project checkout's git config, which
 * session worktrees share.
 *
 * For `origin` the project's git metadata follows, so the project card shows the host
 * and GitHub tools (PRs) know the repository: remote URL + host, the default branch when
 * none was recorded (the checkout's current branch), and an account pinned to another
 * host is dropped (credentials are then chosen by the remote's host).
 */
import type { ProjectEntry } from '../projects/manager.js';
import type { GitRemoteOps } from './remote.js';
import type { GitStateStore } from './state.js';
import { hostFromAccountRef } from './runner.js';

export interface ProjectRemoteDeps {
  remote: GitRemoteOps;
  store: GitStateStore;
  projects: { getProject(id: string): ProjectEntry | null };
}

export async function setProjectRemote(
  deps: ProjectRemoteDeps,
  projectId: string,
  name: string,
  url: string,
  signal?: AbortSignal,
): Promise<{ remote: string; url: string; host: string | null; action: 'added' | 'updated' | 'unchanged'; previousUrl: string | null }> {
  const project = deps.projects.getProject(projectId);
  if (!project) throw new Error(`PROJECT_NOT_FOUND: ${projectId}`);
  if (project.type !== 'git_repo') throw new Error('PROJECT_TYPE_RESTRICTED: only git_repo projects have remotes');
  const result = await deps.remote.setRemote(project.workspaceDir, name, url, signal);
  if (name === 'origin') {
    const meta = deps.store.getMeta(projectId);
    const pinned = meta?.accountRef ? hostFromAccountRef(meta.accountRef) : undefined;
    const defaultBranch = meta?.defaultBranch ?? await deps.remote.currentBranch(project.workspaceDir, signal);
    deps.store.upsertMeta(projectId, {
      remoteUrl: result.url,
      host: result.host,
      ...(pinned && pinned !== result.host ? { accountRef: null } : {}),
      ...(defaultBranch ? { defaultBranch } : {}),
    });
  }
  return result;
}
