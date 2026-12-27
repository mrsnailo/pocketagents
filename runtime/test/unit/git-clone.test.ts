import { describe, it } from 'node:test';
import assert from 'node:assert';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CloneInputError,
  CloneProgressParser,
  classifyCloneError,
  parseCloneSource,
  uniqueName,
  validateAccountRef,
  validateBranchName,
} from '../../src/git/index.js';
import { createSourceRepo, gitProjectsFixture } from '../helpers/git-projects.ts';

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof CloneInputError) return e.code;
    throw e;
  }
  return 'OK';
}

describe('clone source validation', () => {
  it('accepts https remotes and GitHub owner/repo', () => {
    assert.deepStrictEqual(parseCloneSource({ url: 'https://github.com/octocat/Hello-World' }), {
      url: 'https://github.com/octocat/Hello-World', host: 'github.com', repoName: 'Hello-World',
    });
    assert.strictEqual(parseCloneSource({ url: ' https://GitLab.com/a/b/c.git ' }).host, 'gitlab.com');
    assert.strictEqual(parseCloneSource({ url: 'https://gitlab.com/a/b/c.git' }).repoName, 'c');
    assert.deepStrictEqual(parseCloneSource({ github: { owner: 'octocat', repo: 'Hello-World.git' } }), {
      url: 'https://github.com/octocat/Hello-World.git', host: 'github.com', repoName: 'Hello-World',
    });
  });

  it('rejects userinfo, non-https transports and malformed input', () => {
    assert.strictEqual(code(() => parseCloneSource({ url: 'https://user:ghp_secret@github.com/a/b' })), 'URL_HAS_CREDENTIALS');
    assert.strictEqual(code(() => parseCloneSource({ url: 'https://token@github.com/a/b' })), 'URL_HAS_CREDENTIALS');
    assert.strictEqual(code(() => parseCloneSource({ url: 'http://github.com/a/b' })), 'UNSUPPORTED_PROTOCOL');
    assert.strictEqual(code(() => parseCloneSource({ url: 'git://github.com/a/b' })), 'UNSUPPORTED_PROTOCOL');
    assert.strictEqual(code(() => parseCloneSource({ url: 'ssh://git@github.com/a/b' })), 'URL_HAS_CREDENTIALS');
    assert.strictEqual(code(() => parseCloneSource({ url: 'git@github.com:a/b.git' })), 'INVALID_URL');
    assert.strictEqual(code(() => parseCloneSource({ url: 'file:///tmp/repo' })), 'UNSUPPORTED_PROTOCOL');
    assert.strictEqual(code(() => parseCloneSource({ url: 'ext::sh -c touch% /tmp/pwned' })), 'INVALID_URL');
    assert.strictEqual(code(() => parseCloneSource({ url: 'https://github.com/a/b?x=1' })), 'INVALID_URL');
    assert.strictEqual(code(() => parseCloneSource({ url: 'https://github.com/' })), 'INVALID_URL');
    assert.strictEqual(code(() => parseCloneSource({ url: 'https://github.com/a/b\n' + 'c' })), 'INVALID_URL');
    assert.strictEqual(code(() => parseCloneSource({})), 'INVALID_URL');
    assert.strictEqual(code(() => parseCloneSource({ github: { owner: '-x', repo: 'b' } })), 'INVALID_GITHUB_OWNER');
    assert.strictEqual(code(() => parseCloneSource({ github: { owner: 'a', repo: '..' } })), 'INVALID_GITHUB_REPO');
    // file: only with the test-only switch.
    assert.strictEqual(parseCloneSource({ url: 'file:///tmp/src.git' }, { allowFileUrls: true }).repoName, 'src');
  });

  it('validates branch names and binds accounts to the host', () => {
    assert.strictEqual(validateBranchName('feature/x-1'), 'feature/x-1');
    for (const bad of ['-b', '--upload-pack=x', 'a..b', 'a b', 'a~1', 'x.lock', '/a', 'a/', '.hidden', 'a/.b', 'a@{1}', '']) {
      assert.strictEqual(code(() => validateBranchName(bad)), 'INVALID_BRANCH', bad);
    }
    assert.strictEqual(validateAccountRef(undefined, 'github.com'), undefined);
    assert.strictEqual(validateAccountRef('git:github.com', 'github.com'), 'git:github.com');
    assert.strictEqual(code(() => validateAccountRef('git:github.com', 'evil.example')), 'ACCOUNT_HOST_MISMATCH');
    assert.strictEqual(code(() => validateAccountRef('github.com', 'github.com')), 'INVALID_ACCOUNT');
  });

  it('dedupes names and classifies failures', () => {
    assert.strictEqual(uniqueName('repo', [{ name: 'repo' }, { name: 'repo (2)' }]), 'repo (3)');
    assert.strictEqual(uniqueName('fresh', [{ name: 'repo' }]), 'fresh');
    assert.strictEqual(classifyCloneError('fatal: Authentication failed for', false), 'CLONE_AUTH_FAILED');
    assert.strictEqual(classifyCloneError("fatal: could not read Username for 'https://github.com': terminal prompts disabled", false), 'CLONE_AUTH_FAILED');
    assert.strictEqual(classifyCloneError('remote: Repository not found.', false), 'CLONE_NOT_FOUND');
    assert.strictEqual(classifyCloneError('Could not resolve host: x', false), 'CLONE_NETWORK');
    assert.strictEqual(classifyCloneError('', true), 'CLONE_TIMEOUT');
  });
});

describe('clone progress parsing', () => {
  it('parses phases, percents and bytes across split chunks and \\r updates', () => {
    const p = new CloneProgressParser();
    const events = [
      ...p.push("Cloning into 'repo'...\nremote: Enumerating objects: 13, done.\nremote: Counting objects:  50% (1/2)\r"),
      ...p.push('remote: Counting objects: 100% (2/2), done.\nReceiving obj'),
      ...p.push('ects:  46% (6/13), 512.00 KiB | 1.00 MiB/s\rReceiving objects: 100% (13/13), 1.50 MiB | 1.20 MiB/s, done.\n'),
      ...p.push('Resolving deltas: 100% (1/1), done.\n'),
      // Partial clone: checkout fetches blobs with a second pack.
      ...p.push('Receiving objects: 100% (3/3), 2.00 KiB | 2.00 KiB/s, done.\nUpdating files:  50% (1/2)\rUpdating files: 100% (2/2), done.\n'),
    ];
    assert.deepStrictEqual(events.map((e) => e.phase), ['enumerating', 'counting', 'counting', 'receiving', 'receiving', 'resolving', 'receiving', 'checkout', 'checkout']);
    assert.strictEqual(events[0].percent, 100);
    assert.strictEqual(events[3].percent, 46);
    assert.strictEqual(events[3].receivedBytes, 512 * 1024);
    assert.strictEqual(events[4].receivedBytes, Math.round(1.5 * 1024 * 1024));
    assert.strictEqual(events[6].receivedBytes, Math.round(1.5 * 1024 * 1024) + 2048);
    // Overall progress never goes backwards and ends near the top.
    for (let i = 1; i < events.length; i++) assert.ok(events[i].overallPercent >= events[i - 1].overallPercent);
    assert.strictEqual(events.at(-1)!.overallPercent, 99);
    assert.deepStrictEqual(p.push('warning: unrelated line\n'), []);
  });
});

describe('clone jobs (host git, local source via test-only file transport)', () => {
  it('clones into <root>/<projectId>/repo, emits progress and records metadata', async () => {
    const f = gitProjectsFixture();
    const src = await createSourceRepo(f.runner, { 'README.md': '# hello\n', 'a.txt': 'a\n' });
    try {
      const job = f.clones.start({ url: src.url, name: 'Hello' });
      assert.strictEqual(job.state, 'running');
      const done = await f.clones.wait(job.jobId);
      assert.strictEqual(done.state, 'done', done.error ?? '');
      const project = f.pm.getProject(job.projectId)!;
      assert.strictEqual(project.type, 'git_repo');
      assert.strictEqual(project.name, 'Hello');
      assert.strictEqual(project.workspaceDir, join(f.workspacesRoot, job.projectId, 'repo'));
      assert.strictEqual(readFileSync(join(project.workspaceDir, 'a.txt'), 'utf8'), 'a\n');
      const meta = f.store.getMeta(job.projectId)!;
      assert.strictEqual(meta.remoteUrl, src.url);
      assert.strictEqual(meta.defaultBranch, 'main');
      assert.strictEqual(meta.accountRef, null);
      // Partial, single-branch, tag-less clone.
      const upstream = (await f.runner.runOk(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { root: project.workspaceDir })).stdout.trim();
      assert.strictEqual(upstream, 'origin/main');
      const config = readFileSync(join(project.workspaceDir, '.git', 'config'), 'utf8');
      assert.match(config, /partialclonefilter = blob:none/);
      assert.ok(!config.includes('ghp_') && !/https?:\/\/[^/\s]*@/.test(config), 'no credentials in .git/config');
      const branches = (await f.runner.runOk(['branch', '-r'], { root: project.workspaceDir })).stdout;
      assert.ok(!branches.includes('feature'), 'single-branch clone');
      const progress = f.frames.filter((fr) => fr.type === 'git.progress');
      assert.ok(progress.length >= 2);
      assert.strictEqual(progress.at(-1)!.payload.state, 'done');
      assert.strictEqual(progress.at(-1)!.payload.overallPercent, 100);
      const cloned = f.frames.find((fr) => fr.type === 'projects.cloned')!;
      assert.strictEqual(cloned.payload.ok, true);
      assert.strictEqual(cloned.payload.projectId, job.projectId);

      // A second clone of the same repo gets a unique project name.
      const again = await f.clones.wait(f.clones.start({ url: src.url, name: 'Hello' }).jobId);
      assert.strictEqual(f.pm.getProject(again.projectId)!.name, 'Hello (2)');
    } finally {
      src.cleanup();
      f.cleanup();
    }
  });

  it('honours --branch', async () => {
    const f = gitProjectsFixture();
    const src = await createSourceRepo(f.runner);
    try {
      const done = await f.clones.wait(f.clones.start({ url: src.url, branch: 'feature' }).jobId);
      assert.strictEqual(done.state, 'done', done.error ?? '');
      assert.strictEqual(f.store.getMeta(done.projectId)!.defaultBranch, 'feature');
    } finally {
      src.cleanup();
      f.cleanup();
    }
  });

  it('size guard aborts and removes the partial directory', async () => {
    const f = gitProjectsFixture({ maxBytes: 1 });
    const src = await createSourceRepo(f.runner, { 'big.txt': 'x'.repeat(200_000) });
    try {
      const done = await f.clones.wait(f.clones.start({ url: src.url }).jobId);
      assert.strictEqual(done.state, 'failed');
      assert.strictEqual(done.errorCode, 'CLONE_TOO_LARGE');
      assert.ok(!existsSync(join(f.workspacesRoot, done.projectId)), 'partial clone removed');
      assert.strictEqual(f.pm.getProject(done.projectId), null);
      const cloned = f.frames.find((fr) => fr.type === 'projects.cloned')!;
      assert.strictEqual(cloned.payload.ok, false);
      assert.strictEqual(cloned.payload.code, 'CLONE_TOO_LARGE');
    } finally {
      src.cleanup();
      f.cleanup();
    }
  });

  it('cancel stops the job and cleans up', async () => {
    const f = gitProjectsFixture();
    const src = await createSourceRepo(f.runner);
    try {
      const job = f.clones.start({ url: src.url });
      assert.strictEqual(f.clones.cancel(job.projectId), true);
      const done = await f.clones.wait(job.jobId);
      assert.strictEqual(done.state, 'cancelled');
      assert.ok(!existsSync(join(f.workspacesRoot, job.projectId)));
      assert.strictEqual(f.pm.getProject(job.projectId), null);
      assert.strictEqual(f.clones.cancel(job.jobId), false, 'nothing left to cancel');
    } finally {
      src.cleanup();
      f.cleanup();
    }
  });

  it('a failing clone reports a code and leaves nothing behind; bad input is rejected up front', async () => {
    const f = gitProjectsFixture();
    try {
      const done = await f.clones.wait(f.clones.start({ url: 'file:///definitely/not/here.git' }).jobId);
      assert.strictEqual(done.state, 'failed');
      assert.ok(done.error);
      assert.ok(!existsSync(join(f.workspacesRoot, done.projectId)));
      const reply = await f.service.handle('projects.clone', { url: 'https://me:tok@github.com/a/b' });
      assert.strictEqual(reply.payload.ok, false);
      assert.strictEqual(reply.payload.code, 'URL_HAS_CREDENTIALS');
      assert.ok(!String(reply.payload.reason).includes('tok@'));
    } finally {
      f.cleanup();
    }
  });
});
