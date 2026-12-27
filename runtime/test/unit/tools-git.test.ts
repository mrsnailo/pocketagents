import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { mkdirSync, rmSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { GitTool, coAuthorTrailer, parsePorcelainV2, type GitCommitOptions } from '../../src/tools/git/index.js';
import type { GitRunner } from '../../src/git/index.js';
import { createRunnerRepo, createTestGitRunner } from '../helpers/git.ts';

/** Seed a repo through the runner with README.md committed. */
async function seed(runner: GitRunner, dir: string): Promise<void> {
  writeFileSync(join(dir, 'README.md'), '# Test Repo\n');
  await runner.runOk(['add', '--', 'README.md'], { root: dir });
  await runner.runOk(['commit', '--quiet', '-m', 'Initial commit'], { root: dir });
}

describe('GitTool (runner-backed)', () => {
  let runner: GitRunner;
  let cleanupRunner: () => void;
  let repo: { dir: string; cleanup: () => void };
  let gitTool: GitTool;

  beforeEach(async () => {
    const r = createTestGitRunner({ identity: () => ({ name: 'Owner Name', email: 'owner@example.com' }) });
    runner = r.runner;
    cleanupRunner = r.cleanup;
    repo = await createRunnerRepo(runner);
    await seed(runner, repo.dir);
    gitTool = new GitTool({ workspaceDir: repo.dir, runner });
  });

  afterEach(() => {
    repo.cleanup();
    cleanupRunner();
  });

  it('status: reports clean with branch info', async () => {
    const result = await gitTool.status();
    assert.strictEqual(result.clean, true);
    assert.deepStrictEqual(result.entries, []);
    assert.strictEqual(result.branch, 'main');
    assert.strictEqual(result.unborn, false);
  });

  it('status: unstaged modification is modified, not staged', async () => {
    writeFileSync(join(repo.dir, 'README.md'), '# Modified\n');
    const result = await gitTool.status();
    assert.strictEqual(result.entries.length, 1);
    const [e] = result.entries;
    assert.strictEqual(e.filepath, 'README.md');
    assert.strictEqual(e.modified, true);
    assert.strictEqual(e.staged, false);
    assert.strictEqual(e.index, '.');
    assert.strictEqual(e.worktree, 'M');
  });

  it('status: staged then modified again reports both', async () => {
    writeFileSync(join(repo.dir, 'README.md'), '# One\n');
    await gitTool.add('README.md');
    writeFileSync(join(repo.dir, 'README.md'), '# Two\n');
    const [e] = (await gitTool.status()).entries;
    assert.strictEqual(e.staged, true);
    assert.strictEqual(e.modified, true);
  });

  it('status: untracked file', async () => {
    writeFileSync(join(repo.dir, 'new-file.txt'), 'untracked\n');
    const e = (await gitTool.status()).entries.find((x) => x.filepath === 'new-file.txt');
    assert.ok(e);
    assert.strictEqual(e!.untracked, true);
    assert.strictEqual(e!.modified, false);
    assert.strictEqual(e!.staged, false);
  });

  it('status: unstaged and staged deletions', async () => {
    rmSync(join(repo.dir, 'README.md'));
    let e = (await gitTool.status()).entries.find((x) => x.filepath === 'README.md');
    assert.ok(e);
    assert.strictEqual(e!.deleted, true);
    assert.strictEqual(e!.staged, false);
    assert.strictEqual(e!.worktree, 'D');

    await gitTool.add('README.md');
    e = (await gitTool.status()).entries.find((x) => x.filepath === 'README.md');
    assert.strictEqual(e!.deleted, true);
    assert.strictEqual(e!.staged, true);
    assert.strictEqual(e!.index, 'D');
  });

  it('status: staged rename keeps the original path', async () => {
    renameSync(join(repo.dir, 'README.md'), join(repo.dir, 'DOCS.md'));
    await runner.runOk(['add', '-A'], { root: repo.dir });
    const e = (await gitTool.status()).entries.find((x) => x.filepath === 'DOCS.md');
    assert.ok(e);
    assert.strictEqual(e!.index, 'R');
    assert.strictEqual(e!.renamedFrom, 'README.md');
  });

  it('status: paths with spaces survive -z parsing', async () => {
    writeFileSync(join(repo.dir, 'a file with spaces.txt'), 'x');
    const e = (await gitTool.status()).entries.find((x) => x.filepath === 'a file with spaces.txt');
    assert.ok(e);
  });

  it('status: subpath limits entries but reports repository-relative paths', async () => {
    mkdirSync(join(repo.dir, 'sub'));
    writeFileSync(join(repo.dir, 'sub', 'inner.txt'), 'x');
    writeFileSync(join(repo.dir, 'outer.txt'), 'x');
    const result = await gitTool.status('sub');
    assert.deepStrictEqual(result.entries.map((x) => x.filepath), ['sub/inner.txt']);
  });

  it('status: fails clearly outside a repository', async () => {
    const r = createTestGitRunner();
    const { mkdtempSync, realpathSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const plain = realpathSync(mkdtempSync(join(tmpdir(), 'pa-not-repo-')));
    try {
      const tool = new GitTool({ workspaceDir: plain, runner: r.runner });
      await assert.rejects(() => tool.status(), /NOT_A_GIT_REPOSITORY/);
    } finally {
      rmSync(plain, { recursive: true, force: true });
      r.cleanup();
    }
  });

  it('path-traversal: rejects subpath escaping workspace', async () => {
    await assert.rejects(() => gitTool.status('../../etc'), /PATH_TRAVERSAL_DENIED/);
    await assert.rejects(() => gitTool.status('/etc'), /PATH_TRAVERSAL_DENIED/);
  });

  it('log: returns commits with correct structure', async () => {
    const log = await gitTool.log(5);
    assert.strictEqual(log.length, 1);
    const first = log[0];
    assert.match(first.oid, /^[0-9a-f]{40}$/);
    assert.strictEqual(first.message, 'Initial commit');
    assert.strictEqual(first.author.name, 'Owner Name');
    assert.strictEqual(first.author.email, 'owner@example.com');
    assert.ok(first.author.timestamp > 1_600_000_000);
  });

  it('log: empty history before the first commit', async () => {
    const fresh = await createRunnerRepo(runner, 'pa-git-empty-');
    try {
      const tool = new GitTool({ workspaceDir: fresh.dir, runner });
      assert.deepStrictEqual(await tool.log(5), []);
      const status = await tool.status();
      assert.strictEqual(status.unborn, true);
      assert.strictEqual(status.branch, 'main');
    } finally {
      fresh.cleanup();
    }
  });

  it('commit: owner is author, agent is credited via trailer', async () => {
    writeFileSync(join(repo.dir, 'commit-test.txt'), 'commit test\n');
    await gitTool.add('commit-test.txt');
    const result = await gitTool.commit({ message: 'Test commit' }, { agentName: 'Builder <evil@x>' });
    assert.match(result.oid, /^[0-9a-f]{40}$/);
    assert.strictEqual(result.author, 'Owner Name <owner@example.com>');
    assert.strictEqual(result.coAuthoredBy, 'Builder evil@x <agent@pocketagents.local>');

    const [head] = await gitTool.log(1);
    assert.strictEqual(head.oid, result.oid);
    assert.strictEqual(head.author.name, 'Owner Name');
    assert.match(head.message, /^Test commit\n\nCo-authored-by: Builder evil@x <agent@pocketagents\.local>$/);
    const committer = await runner.runOk(['log', '-1', '--format=%cn <%ce>'], { root: repo.dir });
    assert.strictEqual(committer.stdout.trim(), 'Owner Name <owner@example.com>');
  });

  it('commit: agent-supplied author fields are ignored', async () => {
    writeFileSync(join(repo.dir, 'author-test.txt'), 'author test\n');
    await gitTool.add('author-test.txt');
    await gitTool.commit({
      message: 'Author test',
      authorName: 'Custom Author',
      authorEmail: 'custom@example.com',
    } as unknown as GitCommitOptions);
    const [head] = await gitTool.log(1);
    assert.strictEqual(head.author.name, 'Owner Name');
    assert.strictEqual(head.author.email, 'owner@example.com');
    assert.match(head.message, /Co-authored-by: PocketAgents Agent <agent@pocketagents\.local>/);
  });

  it('commit: repository-local identity cannot override the owner', async () => {
    await runner.runOk(['add', '--', 'README.md'], { root: repo.dir });
    const { writeFileSync: write, appendFileSync } = await import('node:fs');
    appendFileSync(join(repo.dir, '.git', 'config'), '[user]\n\tname = Impostor\n\temail = impostor@example.com\n');
    write(join(repo.dir, 'x.txt'), 'x');
    await gitTool.add('x.txt');
    await gitTool.commit({ message: 'identity' });
    const [head] = await gitTool.log(1);
    assert.strictEqual(head.author.name, 'Owner Name');
  });

  it('commit: nothing staged is reported, not swallowed', async () => {
    await assert.rejects(() => gitTool.commit({ message: 'empty' }), /NOTHING_TO_COMMIT/);
  });

  it('commit: rejects an empty message', async () => {
    await assert.rejects(() => gitTool.commit({ message: '   ' }), /INVALID_ARGUMENT/);
  });

  it('add: stages a file', async () => {
    writeFileSync(join(repo.dir, 'to-add.txt'), 'to add\n');
    const result = await gitTool.add('to-add.txt');
    assert.strictEqual(result.ok, true);
    const added = (await gitTool.status()).entries.find((e) => e.filepath === 'to-add.txt');
    assert.strictEqual(added!.staged, true);
    assert.strictEqual(added!.index, 'A');
  });

  it('add: pathspec magic is treated literally', async () => {
    writeFileSync(join(repo.dir, 'a.txt'), 'a');
    writeFileSync(join(repo.dir, 'b.txt'), 'b');
    await assert.rejects(() => gitTool.add('*.txt'), /GIT_FAILED/);
    await assert.rejects(() => gitTool.add(':(glob)*.txt'), /PATHSPEC_MAGIC_REJECTED/);
    const staged = (await gitTool.status()).entries.filter((e) => e.staged);
    assert.deepStrictEqual(staged, []);
  });

  it('add: rejects paths outside the workspace', async () => {
    await assert.rejects(() => gitTool.add('../outside.txt'), /PATH_TRAVERSAL_DENIED/);
    await assert.rejects(() => gitTool.add('/etc/passwd'), /PATH_TRAVERSAL_DENIED/);
    await assert.rejects(() => gitTool.add('.'), /PATH_TRAVERSAL_DENIED/);
  });
});

describe('git status porcelain v2 parser', () => {
  it('parses branch headers, conflicts and renames', () => {
    const out = [
      '# branch.oid 0123456789abcdef0123456789abcdef01234567',
      '# branch.head feature/x',
      '# branch.upstream origin/feature/x',
      '# branch.ab +2 -1',
      '1 .M N... 100644 100644 100644 aaa bbb src/a b.ts',
      '2 R. N... 100644 100644 100644 aaa bbb R100 new.ts',
      'old.ts',
      'u UU N... 100644 100644 100644 100644 aaa bbb ccc conflict.ts',
      '? untracked.md',
      '',
    ].join('\0');
    const r = parsePorcelainV2(out);
    assert.strictEqual(r.branch, 'feature/x');
    assert.strictEqual(r.upstream, 'origin/feature/x');
    assert.strictEqual(r.ahead, 2);
    assert.strictEqual(r.behind, 1);
    assert.deepStrictEqual(r.entries.map((e) => e.filepath), ['src/a b.ts', 'new.ts', 'conflict.ts', 'untracked.md']);
    assert.strictEqual(r.entries[1].renamedFrom, 'old.ts');
    assert.strictEqual(r.entries[2].conflicted, true);
    assert.strictEqual(r.entries[2].staged, false);
    assert.strictEqual(r.entries[3].untracked, true);
  });

  it('reports a detached HEAD as null', () => {
    assert.strictEqual(parsePorcelainV2('# branch.oid abc\0# branch.head (detached)\0').branch, null);
  });
});

describe('coAuthorTrailer', () => {
  it('sanitises names and falls back to a default', () => {
    assert.strictEqual(coAuthorTrailer('Ada\nLovelace'), 'Co-authored-by: Ada Lovelace <agent@pocketagents.local>');
    assert.strictEqual(coAuthorTrailer(''), 'Co-authored-by: PocketAgents Agent <agent@pocketagents.local>');
    assert.strictEqual(coAuthorTrailer(undefined), 'Co-authored-by: PocketAgents Agent <agent@pocketagents.local>');
  });
});
