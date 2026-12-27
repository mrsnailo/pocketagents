/**
 * G3/G4 owner frames (pull, push preview/push, Changes diff), partial-clone credential
 * grants, the ToolHost .git guard and git approval copy.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitApprovalCopy, GitSyncGrants } from '../../src/git/index.js';
import type { CredentialGrantRequest, GitCredentialBroker } from '../../src/git/credential-helper.js';
import { assertNoGitDirAccess, assertWritableWorkspacePath, pathTouchesGitDir } from '../../src/adapters/toolhost/security.ts';
import { createRunnerRepo, createTestGitRunner } from '../helpers/git.ts';
import { commitFile, createBareRemote, gitProjectsFixture } from '../helpers/git-projects.ts';

async function clonedProject(f: ReturnType<typeof gitProjectsFixture>) {
  const remote = await createBareRemote(f.runner);
  const done = await f.clones.wait(f.clones.start({ url: remote.url, name: 'demo' }).jobId);
  assert.strictEqual(done.state, 'done', done.error ?? '');
  return { remote, projectId: done.projectId, main: f.pm.getProject(done.projectId)!.workspaceDir };
}

describe('owner git frames (project card)', () => {
  it('Pull fast-forwards the project checkout; diverged history is reported and nothing changes', async () => {
    const f = gitProjectsFixture();
    const { remote, projectId, main } = await clonedProject(f);
    try {
      const upToDate = await f.service.handle('projects.pull', { projectId });
      assert.strictEqual(upToDate.payload.ok, true, String(upToDate.payload.reason));
      assert.strictEqual((upToDate.payload.result as { outcome: string }).outcome, 'up_to_date');
      await remote.collabCommit('news.txt', 'news\n');
      const pulled = await f.service.handle('projects.pull', { projectId });
      assert.strictEqual(pulled.payload.ok, true, String(pulled.payload.reason));
      const result = pulled.payload.result as { outcome: string; commits: number; files: string[] };
      assert.strictEqual(result.outcome, 'fast_forward');
      assert.strictEqual(result.commits, 1);
      assert.deepStrictEqual(result.files, ['news.txt']);
      assert.ok(existsSync(join(main, 'news.txt')));

      await commitFile(f.runner, main, 'local.txt', 'local\n');
      await remote.collabCommit('news2.txt', 'more\n');
      const diverged = await f.service.handle('projects.pull', { projectId });
      assert.strictEqual(diverged.payload.ok, false);
      assert.strictEqual(diverged.payload.code, 'PULL_DIVERGED');
      assert.ok(!existsSync(join(main, 'news2.txt')));
    } finally {
      remote.cleanup();
      f.cleanup();
    }
  });

  it('Push previews the commit list, then pushes exactly the previewed tip (never forced)', async () => {
    const f = gitProjectsFixture();
    const { remote, projectId, main } = await clonedProject(f);
    try {
      await commitFile(f.runner, main, 'owner.txt', 'owner\n', 'Owner change');
      const preview = await f.service.handle('projects.push.preview', { projectId });
      assert.strictEqual(preview.payload.ok, true, String(preview.payload.reason));
      const plan = preview.payload.plan as { branch: string; headOid: string; commitCount: number; commits: Array<{ subject: string }> };
      assert.strictEqual(plan.branch, 'main');
      assert.strictEqual(plan.commitCount, 1);
      assert.deepStrictEqual(plan.commits.map((c) => c.subject), ['Owner change']);

      // The branch moves after the preview: refused.
      await commitFile(f.runner, main, 'later.txt', 'later\n', 'Later change');
      const stale = await f.service.handle('projects.push', { projectId, headOid: plan.headOid });
      assert.strictEqual(stale.payload.code, 'PUSH_CONTEXT_CHANGED');
      const fresh = (await f.service.handle('projects.push.preview', { projectId })).payload.plan as { headOid: string };
      const pushed = await f.service.handle('projects.push', { projectId, headOid: fresh.headOid });
      assert.strictEqual(pushed.payload.ok, true, String(pushed.payload.reason));
      assert.strictEqual(pushed.payload.pushed, 2);
      assert.strictEqual(await remote.remoteOid('refs/heads/main'), fresh.headOid);

      // A remote that moved on rejects the push; no force is ever used.
      await remote.collabCommit('collab.txt', 'c\n');
      await commitFile(f.runner, main, 'mine.txt', 'm\n', 'Mine');
      const remoteTip = await remote.remoteOid('refs/heads/main');
      const plan2 = (await f.service.handle('projects.push.preview', { projectId })).payload.plan as { headOid: string };
      const rejected = await f.service.handle('projects.push', { projectId, headOid: plan2.headOid });
      assert.strictEqual(rejected.payload.ok, false);
      assert.strictEqual(rejected.payload.code, 'PUSH_REJECTED_NON_FAST_FORWARD');
      assert.strictEqual(await remote.remoteOid('refs/heads/main'), remoteTip);
    } finally {
      remote.cleanup();
      f.cleanup();
    }
  });

  it('Changes lists files with counts and serves per-file unified diffs (project and session)', async () => {
    const f = gitProjectsFixture();
    const { remote, projectId, main } = await clonedProject(f);
    try {
      writeFileSync(join(main, 'shared.txt'), 'line 1\nline two\nline 3\n');
      writeFileSync(join(main, 'brand-new.txt'), 'hello\nworld\n');
      const changes = await f.service.handle('projects.diff', { projectId });
      assert.strictEqual(changes.payload.ok, true, String(changes.payload.reason));
      assert.match(String(changes.payload.label), /^Uncommitted changes on main/);
      assert.deepStrictEqual(changes.payload.files, [{ path: 'shared.txt', status: 'M', additions: 1, deletions: 1, binary: false }]);
      assert.deepStrictEqual(changes.payload.untracked, ['brand-new.txt']);
      const file = await f.service.handle('projects.diff.file', { projectId, path: 'shared.txt' });
      assert.match(String(file.payload.patch), /^@@ .*\n line 1\n-line 2\n\+line two\n line 3\n/m);
      const added = await f.service.handle('projects.diff.file', { projectId, path: 'brand-new.txt', untracked: true });
      assert.match(String(added.payload.patch), /\+hello\n\+world\n/);
      const escape = await f.service.handle('projects.diff.file', { projectId, path: '../../etc/passwd', untracked: true });
      assert.strictEqual(escape.payload.ok, false);

      // A session: committed + uncommitted work since it forked from main.
      const wt = await f.worktrees.resolveRoot({ projectId, sessionId: 'chat-9', mutating: true });
      await commitFile(f.runner, wt, 'feature.txt', 'feature\n', 'Feature');
      writeFileSync(join(wt, 'shared.txt'), 'line 1\nline 2\nline 3\nline 4\n');
      const session = await f.service.handle('projects.diff', { projectId, sessionId: 'chat-9' });
      assert.strictEqual(session.payload.ok, true, String(session.payload.reason));
      const paths = (session.payload.files as Array<{ path: string; status: string }>).map((x) => `${x.status} ${x.path}`).sort();
      assert.deepStrictEqual(paths, ['A feature.txt', 'M shared.txt']);
    } finally {
      remote.cleanup();
      f.cleanup();
    }
  });
});

describe('partial-clone credentials', () => {
  function stubBroker() {
    const grants: CredentialGrantRequest[] = [];
    const broker = {
      grant(req: CredentialGrantRequest) {
        grants.push(req);
        return { env: {}, helper: '!true', revoke() {} };
      },
    } as unknown as GitCredentialBroker;
    return { broker, grants };
  }

  it('commands that may fetch lazily get a grant bound to the promisor host; others do not', async () => {
    const { broker, grants } = stubBroker();
    const git = createTestGitRunner({ credentials: broker });
    const repo = await createRunnerRepo(git.runner);
    try {
      writeFileSync(join(repo.dir, 'a.txt'), 'a\n');
      await git.runner.runOk(['add', '--', 'a.txt'], { root: repo.dir });
      await git.runner.runOk(['commit', '--quiet', '-m', 'a'], { root: repo.dir });
      // Not a partial clone yet: no grants.
      await git.runner.runOk(['show', 'HEAD'], { root: repo.dir });
      assert.strictEqual(grants.length, 0);
      await git.runner.runOk(['remote', 'add', 'origin', 'https://github.com/octo/private.git'], { root: repo.dir });
      appendFileSync(join(repo.dir, '.git', 'config'), '[remote "origin"]\n\tpromisor = true\n\tpartialclonefilter = blob:none\n');
      const fresh = createTestGitRunner({ credentials: broker });
      await fresh.runner.runOk(['show', 'HEAD'], { root: repo.dir });
      await fresh.runner.runOk(['diff', '--no-ext-diff', 'HEAD'], { root: repo.dir });
      assert.deepStrictEqual(grants.map((g) => g.hosts), [['github.com'], ['github.com']]);
      await fresh.runner.runOk(['status', '--porcelain'], { root: repo.dir });
      await fresh.runner.runOk(['rev-parse', 'HEAD'], { root: repo.dir });
      assert.strictEqual(grants.length, 2);
      // An account pinned to another host never receives this host's grant.
      await fresh.runner.runOk(['log', '-1'], { root: repo.dir, accountRef: 'git:gitlab.com' });
      assert.strictEqual(grants.length, 2);
      fresh.cleanup();
    } finally {
      repo.cleanup();
      git.cleanup();
    }
  });

  it('git config is read-only through the runner', async () => {
    const git = createTestGitRunner();
    const repo = await createRunnerRepo(git.runner);
    try {
      await assert.rejects(() => git.runner.run(['config', 'core.hooksPath', '/tmp'], { root: repo.dir }), /GIT_SUBCOMMAND_REJECTED/);
      await assert.rejects(() => git.runner.run(['config', '--add', 'x.y', 'z'], { root: repo.dir }), /GIT_SUBCOMMAND_REJECTED/);
      const r = await git.runner.run(['config', '--get', 'core.bare'], { root: repo.dir });
      assert.strictEqual(r.stdout.trim(), 'false');
    } finally {
      repo.cleanup();
      git.cleanup();
    }
  });
});

describe('.git write guards', () => {
  it('detects .git path segments case-insensitively, not look-alikes', () => {
    for (const p of ['.git', '.git/config', 'a/.git/hooks', '.GIT/x', 'a\\.git\\x', '.git./x', '.git /x']) assert.ok(pathTouchesGitDir(p), p);
    for (const p of ['.gitignore', '.github/workflows/ci.yml', 'x.git', 'repo.git/x', 'git/x', '']) assert.ok(!pathTouchesGitDir(p), p);
  });

  it('ToolHost commands cannot run inside .git or name .git paths', () => {
    const root = '/work/repo';
    assert.throws(() => assertNoGitDirAccess('/work/repo/.git', root, []), /GIT_DIR_WRITE_DENIED/);
    assert.throws(() => assertNoGitDirAccess(root, root, ['-c', 'open(".git/config","w")']), /GIT_DIR_WRITE_DENIED/);
    assert.throws(() => assertNoGitDirAccess(root, root, ['--out=.git/hooks/post-checkout']), /GIT_DIR_WRITE_DENIED/);
    assert.doesNotThrow(() => assertNoGitDirAccess(root, root, ['script.py', '.gitignore', 'https://github.com/o/r.git']));
  });

  it('assertWritableWorkspacePath allows normal files and refuses .git', () => {
    const git = createTestGitRunner();
    return createRunnerRepo(git.runner).then((repo) => {
      try {
        assert.strictEqual(assertWritableWorkspacePath('src/a.ts', repo.dir), join(repo.dir, 'src/a.ts'));
        assert.throws(() => assertWritableWorkspacePath('.git/config', repo.dir), /GIT_DIR_WRITE_DENIED/);
        assert.throws(() => assertWritableWorkspacePath('../x', repo.dir), /PATH_TRAVERSAL_DENIED/);
      } finally {
        repo.cleanup();
        git.cleanup();
      }
    });
  });
});

describe('git approval copy and sync grants', () => {
  it('renders human sentences for each kind', () => {
    assert.deepStrictEqual(gitApprovalCopy('git_push', { remote: 'origin', branch: 'pa/reviewer/1a2b-fix', commitCount: 3 }, 'Code Reviewer'), {
      summary: 'Code Reviewer wants to push 3 commits to origin/pa/reviewer/1a2b-fix',
      prompt: 'Let Code Reviewer push 3 commits to origin/pa/reviewer/1a2b-fix?',
    });
    assert.strictEqual(gitApprovalCopy('git_merge', { branch: 'pa/x', baseBranch: 'main', commitCount: 1 }, 'Coder')!.summary, 'Coder wants to merge 1 commit from pa/x into main');
    assert.strictEqual(gitApprovalCopy('github_pr', { owner: 'o', repo: 'r', title: 'Fix', head: 'pa/x', base: 'main' }, 'Coder')!.summary, 'Coder wants to open a pull request on o/r: “Fix”');
    assert.strictEqual(gitApprovalCopy('git_sync', { remote: 'origin', host: 'github.com' }, 'Coder')!.summary, 'Coder wants to fetch and pull from origin (github.com)');
    assert.strictEqual(gitApprovalCopy('git_write_file', { path: 'README.md' }, 'Code Reviewer')!.summary, 'Code Reviewer wants to edit README.md');
    assert.strictEqual(gitApprovalCopy('git_add', { fileCount: 2 }, 'Code Reviewer')!.summary, 'Code Reviewer wants to stage 2 files');
    assert.strictEqual(gitApprovalCopy('git_commit', { message: 'Add hello line' }, 'Code Reviewer')!.summary, 'Code Reviewer wants to commit “Add hello line”');
    assert.strictEqual(gitApprovalCopy('git_branch_create', { branch: 'feat/test' }, 'Code Reviewer')!.summary, 'Code Reviewer wants to create branch feat/test');
    assert.strictEqual(gitApprovalCopy('git_checkout', { branch: 'main' }, 'Code Reviewer')!.summary, 'Code Reviewer wants to switch to branch main');
    assert.strictEqual(gitApprovalCopy('browser_task', {}, 'Coder'), null);
  });

  it('sync grants are bound to agent, session and project and lapse', () => {
    let now = 1_000;
    const grants = new GitSyncGrants(() => now, 100);
    grants.record('a', 's', 'p', 'ap-1');
    assert.strictEqual(grants.lookup('a', 's', 'p'), 'ap-1');
    assert.strictEqual(grants.lookup('b', 's', 'p'), null);
    assert.strictEqual(grants.lookup('a', 't', 'p'), null);
    assert.strictEqual(grants.lookup('a', 's', 'q'), null);
    now += 101;
    assert.strictEqual(grants.lookup('a', 's', 'p'), null);
    grants.record(undefined, 's', 'p', 'ap-2');
    assert.strictEqual(grants.lookup(undefined, 's', 'p'), null);
  });
});
