import { describe, it } from 'node:test';
import assert from 'node:assert';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { accessTokenFromSecret, GIT_FRAME_TYPES } from '../../src/git/index.js';
import { commitFile, createBareRemote, createSourceRepo, gitProjectsFixture } from '../helpers/git-projects.ts';

describe('git projects service frames', () => {
  it('projects.clone → git.progress/projects.cloned, then projects.gitState reports branch, ahead/behind, dirty and storage', async () => {
    const f = gitProjectsFixture();
    const src = await createSourceRepo(f.runner, { 'a.txt': 'a\n' });
    try {
      const reply = await f.service.handle('projects.clone', { url: src.url, name: 'Demo' });
      assert.strictEqual(reply.type, 'projects.clone');
      assert.strictEqual(reply.payload.ok, true);
      const projectId = reply.payload.projectId as string;
      await f.clones.wait(reply.payload.jobId as string);
      const list = await f.service.handle('projects.clone.list', {});
      assert.strictEqual((list.payload.jobs as Array<{ state: string }>)[0].state, 'done');

      const main = f.pm.getProject(projectId)!.workspaceDir;
      // One local commit ahead, upstream moves one commit (fetched) → behind 1.
      await commitFile(f.runner, main, 'local.txt', 'local\n');
      await commitFile(f.runner, src.dir, 'remote.txt', 'remote\n');
      await f.runner.runOk(['fetch', '--quiet', 'origin'], { root: main, config: { 'protocol.file.allow': 'always' } });
      writeFileSync(join(main, 'a.txt'), 'changed\n');
      writeFileSync(join(main, 'untracked.txt'), 'u\n');

      const stateReply = await f.service.handle('projects.gitState', { projectId });
      assert.strictEqual(stateReply.payload.ok, true);
      const state = stateReply.payload.state as Awaited<ReturnType<typeof f.service.gitState>>;
      assert.strictEqual(state.isRepo, true);
      assert.strictEqual(state.remoteUrl, src.url);
      assert.strictEqual(state.defaultBranch, 'main');
      assert.strictEqual(state.status!.branch, 'main');
      assert.strictEqual(state.status!.upstream, 'origin/main');
      assert.strictEqual(state.status!.ahead, 1);
      assert.strictEqual(state.status!.behind, 1);
      assert.strictEqual(state.status!.dirty.modified, 1);
      assert.strictEqual(state.status!.dirty.untracked, 1);
      assert.ok(state.lastFetchAt && state.lastFetchAt > 0);
      assert.ok(state.storageBytes! > 0);
      assert.strictEqual(state.unmergedSessions, 0);
    } finally {
      src.cleanup();
      f.cleanup();
    }
  });

  it('git.session.finish merges through the service; push publishes the branch and retires the session', async () => {
    const f = gitProjectsFixture();
    const remote = await createBareRemote(f.runner);
    try {
      const done = await f.clones.wait(f.clones.start({ url: remote.url }).jobId);
      const projectId = done.projectId;
      const wt = await f.worktrees.resolveRoot({ projectId, sessionId: 'chat-1', mutating: true });
      const branch = f.store.getWorktree(projectId, 'chat-1')!.branch;
      await commitFile(f.runner, wt, 'new.txt', 'from the agent\n');
      const tip = (await f.runner.runOk(['rev-parse', 'HEAD'], { root: wt })).stdout.trim();
      const push = await f.service.handle('git.session.finish', { projectId, sessionId: 'chat-1', action: 'push' });
      assert.strictEqual(push.payload.ok, true, String(push.payload.error));
      assert.strictEqual(push.payload.commits, 1);
      assert.strictEqual(await remote.remoteOid(`refs/heads/${branch}`), tip);
      // Pushed → worktree and local branch removed (§6).
      assert.ok(!existsSync(wt));
      assert.strictEqual(f.store.getWorktree(projectId, 'chat-1')!.status, 'merged');

      const wt2 = await f.worktrees.resolveRoot({ projectId, sessionId: 'chat-2', mutating: true });
      await commitFile(f.runner, wt2, 'other.txt', 'second\n');
      const merge = await f.service.handle('git.session.finish', { projectId, sessionId: 'chat-2', action: 'merge' });
      assert.strictEqual(merge.payload.ok, true, String(merge.payload.error));
      assert.ok(existsSync(join(f.pm.getProject(projectId)!.workspaceDir, 'other.txt')));
      const missing = await f.service.handle('git.session.finish', { projectId, action: 'merge' });
      assert.strictEqual(missing.payload.ok, false);
    } finally {
      remote.cleanup();
      f.cleanup();
    }
  });

  it('projects.deleteLocal requires confirmation, refuses the active project and keeps the record', async () => {
    let active = 'none';
    const f = gitProjectsFixture({ activeProjectId: () => active });
    const src = await createSourceRepo(f.runner);
    try {
      const done = await f.clones.wait(f.clones.start({ url: src.url }).jobId);
      const dir = join(f.workspacesRoot, done.projectId);
      assert.strictEqual((await f.service.handle('projects.deleteLocal', { projectId: done.projectId })).payload.ok, false);
      active = done.projectId;
      const refused = await f.service.handle('projects.deleteLocal', { projectId: done.projectId, confirm: true });
      assert.match(String(refused.payload.reason), /^PROJECT_ACTIVE/);
      active = 'none';
      const ok = await f.service.handle('projects.deleteLocal', { projectId: done.projectId, confirm: true });
      assert.strictEqual(ok.payload.ok, true, String(ok.payload.reason));
      assert.ok(!existsSync(dir));
      assert.ok(f.pm.getProject(done.projectId), 'project record (and its chats) kept');
      const state = await f.service.gitState(done.projectId);
      assert.strictEqual(state.localMissing, true);
      // A project with a caller-chosen folder is never deleted by PocketAgents.
      const custom = f.pm.createProject({ name: 'Custom', type: 'git_repo', workspaceDir: src.dir });
      const notManaged = await f.service.handle('projects.deleteLocal', { projectId: custom.id, confirm: true });
      assert.match(String(notManaged.payload.reason), /^WORKSPACE_NOT_MANAGED/);
      assert.ok(existsSync(src.dir));
    } finally {
      src.cleanup();
      f.cleanup();
    }
  });

  it('github.repos.list uses the account token, filters, and reports NO_GITHUB_ACCOUNT without one', async () => {
    const calls: Array<{ url: string; auth: string | null }> = [];
    let token: string | undefined;
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), auth: new Headers(init?.headers).get('authorization') });
      if (String(url).includes('/user/installations')) {
        return new Response('{"message": "Not Found"}', { status: 404 });
      }
      if (String(url).includes('/user/repos')) {
        return new Response(JSON.stringify([
          { name: 'Hello-World', full_name: 'octocat/Hello-World', private: false, default_branch: 'master', owner: { login: 'octocat' } },
          { name: 'secret', full_name: 'octocat/secret', private: true, default_branch: 'main', owner: { login: 'octocat' } },
        ]), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;
    const f = gitProjectsFixture({ githubToken: () => token, fetchImpl });
    try {
      const none = await f.service.handle('github.repos.list', { query: '' });
      assert.deepStrictEqual(none.payload, { ok: false, reason: 'NO_GITHUB_ACCOUNT' });
      assert.strictEqual(calls.length, 0);
      token = 'ghp_testpattoken';
      const all = await f.service.handle('github.repos.list', { query: '' });
      assert.strictEqual(all.payload.ok, true);
      assert.strictEqual(all.payload.accountRef, 'git:github.com');
      assert.strictEqual((all.payload.repos as unknown[]).length, 2);
      assert.strictEqual(calls[1].auth, 'Bearer ghp_testpattoken');
      assert.ok(calls[1].url.startsWith('https://api.github.com/user/repos'));
      const filtered = await f.service.handle('github.repos.list', { query: 'hello' });
      assert.deepStrictEqual((filtered.payload.repos as Array<{ fullName: string }>).map((r) => r.fullName), ['octocat/Hello-World']);
    } finally {
      f.cleanup();
    }
  });

  it('github.repos.list supports GitHub App installations, pagination and empty states', async () => {
    let token = 'ghu_apptoken';
    let returnRepos = true;
    const fetchImpl = (async (url: string | URL) => {
      const u = String(url);
      if (u.includes('/user/installations?per_page=100')) {
        return new Response(JSON.stringify({
          total_count: 2,
          installations: [{ id: 101 }, { id: 102 }],
        }), { status: 200 });
      }
      if (u.includes('/user/installations/101/repositories?per_page=100&page=1')) {
        if (!returnRepos) return new Response(JSON.stringify({ total_count: 0, repositories: [] }), { status: 200 });
        return new Response(JSON.stringify({
          total_count: 2,
          repositories: [
            { name: 'pa-git-test', full_name: 'mrsnailo/pa-git-test', private: true, default_branch: 'main', owner: { login: 'mrsnailo' } },
          ],
        }), { status: 200 });
      }
      if (u.includes('/user/installations/102/repositories?per_page=100&page=1')) {
        if (!returnRepos) return new Response(JSON.stringify({ total_count: 0, repositories: [] }), { status: 200 });
        return new Response(JSON.stringify({
          total_count: 1,
          repositories: [
            { name: 'other-repo', full_name: 'mrsnailo/other-repo', private: false, default_branch: 'main', owner: { login: 'mrsnailo' } },
          ],
        }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    const f = gitProjectsFixture({ githubToken: () => token, fetchImpl });
    try {
      const res = await f.service.handle('github.repos.list', { query: '' });
      assert.strictEqual(res.payload.ok, true);
      const repos = res.payload.repos as Array<{ fullName: string }>;
      assert.strictEqual(repos.length, 2);
      assert.deepStrictEqual(repos.map((r) => r.fullName).sort(), ['mrsnailo/other-repo', 'mrsnailo/pa-git-test']);

      // Filter by search query
      const filtered = await f.service.handle('github.repos.list', { query: 'pa-git' });
      assert.deepStrictEqual((filtered.payload.repos as Array<{ fullName: string }>).map((r) => r.fullName), ['mrsnailo/pa-git-test']);

      // Empty state returns emptyReason: 'NO_APP_REPOS'
      returnRepos = false;
      const empty = await f.service.handle('github.repos.list', { query: '' });
      assert.strictEqual(empty.payload.ok, true);
      assert.strictEqual((empty.payload.repos as unknown[]).length, 0);
      assert.strictEqual(empty.payload.emptyReason, 'NO_APP_REPOS');
    } finally {
      f.cleanup();
    }
  });

  it('projects.worktrees.clear previews without confirm and clears with it; gitState reports the live count and limit', async () => {
    const f = gitProjectsFixture();
    const remote = await createBareRemote(f.runner);
    try {
      const done = await f.clones.wait(f.clones.start({ url: remote.url }).jobId);
      const projectId = done.projectId;
      const wt = await f.worktrees.resolveRoot({ projectId, sessionId: 'chat-empty', mutating: true });
      const branch = f.store.getWorktree(projectId, 'chat-empty')!.branch;
      const busy = await f.worktrees.resolveRoot({ projectId, sessionId: 'chat-busy', mutating: true });
      f.service.setSessionBusy((id) => id === 'chat-busy');

      const before = (await f.service.handle('projects.gitState', { projectId })).payload.state as { liveWorktrees: number; maxLiveWorktrees: number; sessions: { sessionId: string; filesChanged: number; sizeBytes: number }[] };
      assert.strictEqual(before.liveWorktrees, 2);
      assert.strictEqual(before.maxLiveWorktrees, 5);
      assert.deepStrictEqual(before.sessions.map((s) => s.filesChanged), [0, 0]);

      const preview = await f.service.handle('projects.worktrees.clear', { projectId });
      assert.deepStrictEqual(preview.payload, { ok: true, projectId, applied: false, removed: [{ sessionId: 'chat-empty', branch }], parked: [] });
      assert.ok(existsSync(wt));

      const cleared = await f.service.handle('projects.worktrees.clear', { projectId, confirm: true });
      assert.deepStrictEqual(cleared.payload, { ok: true, projectId, applied: true, removed: [{ sessionId: 'chat-empty', branch }], parked: [] });
      assert.ok(!existsSync(wt));
      assert.ok(existsSync(busy));
      const after = (await f.service.handle('projects.gitState', { projectId })).payload.state as { liveWorktrees: number };
      assert.strictEqual(after.liveWorktrees, 1);

      const missing = await f.service.handle('projects.worktrees.clear', { projectId: 'nope', confirm: true });
      assert.strictEqual(missing.payload.ok, false);
      assert.match(String(missing.payload.reason), /^PROJECT_NOT_FOUND/);
      assert.ok(GIT_FRAME_TYPES.has('projects.worktrees.clear'));
    } finally {
      remote.cleanup();
      f.cleanup();
    }
  });

  it('extracts tokens from G1 secret blobs and lists its frame types', () => {
    assert.strictEqual(accessTokenFromSecret('ghp_raw'), 'ghp_raw');
    assert.strictEqual(accessTokenFromSecret(JSON.stringify({ v: 1, token: 'ghu_x', username: 'x-access-token' })), 'ghu_x');
    assert.strictEqual(accessTokenFromSecret('{bad json'), undefined);
    assert.strictEqual(accessTokenFromSecret(undefined), undefined);
    assert.ok(GIT_FRAME_TYPES.has('projects.clone') && GIT_FRAME_TYPES.has('git.session.finish'));
  });
});
