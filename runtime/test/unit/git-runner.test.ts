import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  GitRunner,
  GitCommandError,
  HARDENING_CONFIG,
  buildGitEnv,
  hardenedGlobalConfig,
  prepareGitInstallation,
  scrubSecrets,
  writeCaBundle,
} from '../../src/git/index.js';
import { createRunnerRepo, createTestGitRunner } from '../helpers/git.ts';

function tmp(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/** A fake "git" that prints its environment and argv, then optionally sleeps. */
function fakeGit(dir: string, body = ''): string {
  const path = join(dir, 'fake-git');
  writeFileSync(path, `#!/bin/sh\necho "PWD=$(pwd)"\nenv | sort\necho "--argv--"\nfor a in "$@"; do echo "[$a]"; done\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

describe('git installation', () => {
  it('bundled build: exec symlinks, CA bundle, hardened config', () => {
    const state = tmp('pa-git-state-');
    const lib = tmp('pa-git-lib-');
    const ca = tmp('pa-git-ca-');
    try {
      writeFileSync(join(lib, 'libgit.so'), '');
      writeFileSync(join(lib, 'libgit_remote_http.so'), '');
      writeFileSync(join(ca, 'aaaa.0'), '-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----\nCertificate:\n  text dump\n');
      writeFileSync(join(ca, 'bbbb.0'), 'header\n-----BEGIN CERTIFICATE-----\nBBB\n-----END CERTIFICATE-----\n');
      const inst = prepareGitInstallation({ stateDir: state, workspacesRoot: '/w/root', nativeLibDir: lib, caCertDirs: ['/does/not/exist', ca] });
      assert.strictEqual(inst.kind, 'bundled');
      assert.strictEqual(inst.binary, join(state, 'exec', 'git'));
      assert.strictEqual(readlinkSync(join(state, 'exec', 'git')), join(lib, 'libgit.so'));
      assert.strictEqual(readlinkSync(join(state, 'exec', 'git-remote-https')), join(lib, 'libgit_remote_http.so'));
      assert.strictEqual(inst.sslCaInfo, join(state, 'cacerts.pem'));
      assert.strictEqual(
        readFileSync(inst.sslCaInfo!, 'utf8'),
        '-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----\n-----BEGIN CERTIFICATE-----\nBBB\n-----END CERTIFICATE-----\n',
      );
      assert.ok(readFileSync(join(state, 'home', '.gitconfig'), 'utf8').includes('directory = "/w/root/*"'));

      // A later start (APK update moved nativeLibraryDir) re-points stale links.
      const lib2 = tmp('pa-git-lib2-');
      writeFileSync(join(lib2, 'libgit.so'), '');
      prepareGitInstallation({ stateDir: state, workspacesRoot: '/w/root', nativeLibDir: lib2, caCertDirs: [ca] });
      assert.strictEqual(readlinkSync(join(state, 'exec', 'git')), join(lib2, 'libgit.so'));
      assert.ok(lstatSync(join(state, 'exec', 'git-remote-https')).isSymbolicLink());
      rmSync(lib2, { recursive: true, force: true });
    } finally {
      for (const d of [state, lib, ca]) rmSync(d, { recursive: true, force: true });
    }
  });

  it('host: falls back to system git when nothing is bundled', () => {
    const state = tmp('pa-git-state-');
    try {
      const inst = prepareGitInstallation({ stateDir: state, workspacesRoot: state, nativeLibDir: join(state, 'missing') });
      assert.strictEqual(inst.kind, 'system');
      assert.ok(inst.binary && existsSync(inst.binary), 'system git should be found on PATH');
      assert.strictEqual(inst.execPath, undefined);
      const none = prepareGitInstallation({ stateDir: state, workspacesRoot: state, hostPath: '/nonexistent' });
      assert.strictEqual(none.binary, null);
    } finally {
      rmSync(state, { recursive: true, force: true });
    }
  });

  it('writeCaBundle returns undefined when no directory has certificates', () => {
    const state = tmp('pa-git-state-');
    try {
      assert.strictEqual(writeCaBundle(['/does/not/exist'], join(state, 'x.pem')), undefined);
    } finally {
      rmSync(state, { recursive: true, force: true });
    }
  });

  it('hardened global config disables templates, hooks, helpers and non-HTTPS transports', () => {
    const cfg = hardenedGlobalConfig('/data/files/workspaces');
    for (const line of ['defaultBranch = main', 'templateDir = ""', 'hooksPath = /dev/null', 'autocrlf = false',
      'prune = true', 'ff = only', 'helper = ""', 'allow = never', '[protocol "https"]', 'allow = always',
      'directory = "/data/files/workspaces/*"']) {
      assert.ok(cfg.includes(line), `missing: ${line}`);
    }
    assert.throws(() => hardenedGlobalConfig('/bad\npath'), /GIT_CONFIG_INVALID_VALUE/);
  });
});

describe('GitRunner environment and argv', () => {
  let state: string;
  let root: string;
  let runner: GitRunner;
  const saved = { ...process.env };

  before(() => {
    state = tmp('pa-git-state-');
    root = tmp('pa-git-root-');
    mkdirSync(join(root, 'sub'));
    process.env.OPENAI_API_KEY = 'sk-should-not-leak';
    process.env.BRIDGE_TOKEN = 'bridge-secret';
    process.env.GIT_DIR = '/attacker/gitdir';
    process.env.GIT_SSH_COMMAND = 'evil';
    const inst = prepareGitInstallation({ stateDir: state, workspacesRoot: root, gitBinary: fakeGit(state) });
    runner = new GitRunner(inst, { identity: () => ({ name: 'Owner', email: 'o@example.com' }) });
  });

  after(() => {
    process.env = saved;
    rmSync(state, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });

  it('builds the environment from scratch', async () => {
    const r = await runner.run(['status'], { root, cwd: 'sub' });
    assert.strictEqual(r.code, 0);
    const out = r.stdout;
    assert.ok(out.includes(`PWD=${join(root, 'sub')}`));
    for (const leaked of ['OPENAI_API_KEY', 'BRIDGE_TOKEN', 'GIT_DIR=', 'GIT_SSH_COMMAND', 'sk-should-not-leak']) {
      assert.ok(!out.includes(leaked), `${leaked} leaked into git env`);
    }
    for (const expected of [`HOME=${join(state, 'home')}`, 'GIT_CONFIG_NOSYSTEM=1', 'GIT_TERMINAL_PROMPT=0',
      'GIT_ASKPASS=', 'LANG=C.UTF-8', 'GIT_LITERAL_PATHSPECS=1', `GIT_CONFIG_GLOBAL=${join(state, 'home', '.gitconfig')}`,
      `GIT_CEILING_DIRECTORIES=${dirname(root)}`]) {
      assert.ok(out.includes(expected), `missing env ${expected}`);
    }
  });

  it('prepends hardening and owner identity as -c pairs, then the caller argv verbatim', async () => {
    const r = await runner.run(['commit', '-m', 'msg with $(shell) `meta`; rm -rf /'], { root });
    const argv = r.stdout.split('--argv--\n')[1].trim().split('\n');
    const pairs: string[] = [];
    for (let i = 0; i < argv.length - 3; i += 2) {
      assert.strictEqual(argv[i], '[-c]');
      pairs.push(argv[i + 1].slice(1, -1));
    }
    for (const [k, v] of HARDENING_CONFIG) assert.ok(pairs.includes(`${k}=${v}`), `missing -c ${k}`);
    assert.deepStrictEqual(pairs.slice(-2), ['user.name=Owner', 'user.email=o@example.com']);
    assert.deepStrictEqual(argv.slice(-3), ['[commit]', '[-m]', '[msg with $(shell) `meta`; rm -rf /]']);
  });

  it('bundled installs export GIT_EXEC_PATH and the CA bundle', () => {
    const env = buildGitEnv({
      kind: 'bundled', binary: '/s/exec/git', execPath: '/s/exec', homeDir: '/s/home', globalConfigPath: '/s/home/.gitconfig',
      workspacesRoot: '/w', sslCaInfo: '/s/cacerts.pem', pathEnv: '/s/exec:/system/bin', tmpDir: '/cache',
    });
    assert.strictEqual(env.GIT_EXEC_PATH, '/s/exec');
    assert.strictEqual(env.GIT_SSL_CAINFO, '/s/cacerts.pem');
    assert.strictEqual(env.PATH, '/s/exec:/system/bin');
    assert.strictEqual(env.TMPDIR, '/cache');
  });

  it('rejects global options and unknown subcommands in place of a subcommand', async () => {
    for (const bad of [['-c', 'core.hooksPath=x', 'status'], ['--exec-path=/tmp', 'status'], ['-C', '/', 'status'], ['config', 'x', 'y'], ['credential', 'fill'], []]) {
      await assert.rejects(() => runner.run(bad, { root }), /GIT_SUBCOMMAND_REJECTED|GIT_ARGS_INVALID/);
    }
    await assert.rejects(() => runner.run(['status', 'a\0b'], { root }), /GIT_ARGS_INVALID/);
  });

  it('rejects invalid extra config keys and values', async () => {
    await assert.rejects(() => runner.run(['status'], { root, config: { 'bad key': 'x' } }), /GIT_CONFIG_INVALID/);
    await assert.rejects(() => runner.run(['status'], { root, config: { 'core.editor': 'a\nb' } }), /GIT_CONFIG_INVALID/);
  });

  it('confines cwd to the root, including through symlinks', async () => {
    const outside = tmp('pa-git-outside-');
    try {
      symlinkSync(outside, join(root, 'escape'));
      await assert.rejects(() => runner.run(['status'], { root, cwd: '../' }), /GIT_CWD_OUTSIDE_WORKSPACE/);
      await assert.rejects(() => runner.run(['status'], { root, cwd: '/etc' }), /GIT_CWD_OUTSIDE_WORKSPACE/);
      await assert.rejects(() => runner.run(['status'], { root, cwd: 'escape' }), /GIT_CWD_OUTSIDE_WORKSPACE/);
      await assert.rejects(() => runner.run(['status'], { root, cwd: 'missing' }), /GIT_CWD_MISSING/);
      await assert.rejects(() => runner.run(['status'], { root: 'relative' }), /GIT_ROOT_NOT_ABSOLUTE/);
      await assert.rejects(() => runner.run(['status'], { root: join(root, 'nope') }), /GIT_ROOT_MISSING/);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('times out and kills the process', async () => {
    const slowState = tmp('pa-git-slow-');
    try {
      const slow = new GitRunner(prepareGitInstallation({ stateDir: slowState, workspacesRoot: root, gitBinary: fakeGit(slowState, 'sleep 30') }));
      const started = Date.now();
      const r = await slow.run(['status'], { root, timeoutMs: 300 });
      assert.strictEqual(r.timedOut, true);
      assert.strictEqual(r.code, null);
      assert.ok(Date.now() - started < 5_000);
      await assert.rejects(() => slow.runOk(['status'], { root, timeoutMs: 200 }), (e: unknown) => e instanceof GitCommandError && /GIT_TIMEOUT/.test(e.message));
    } finally {
      rmSync(slowState, { recursive: true, force: true });
    }
  });

  it('honours an AbortSignal (before and during the run)', async () => {
    const slowState = tmp('pa-git-slow-');
    try {
      const slow = new GitRunner(prepareGitInstallation({ stateDir: slowState, workspacesRoot: root, gitBinary: fakeGit(slowState, 'sleep 30') }));
      const pre = new AbortController();
      pre.abort();
      assert.strictEqual((await slow.run(['status'], { root, signal: pre.signal })).aborted, true);
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 100);
      const r = await slow.run(['status'], { root, signal: ac.signal, timeoutMs: 10_000 });
      assert.strictEqual(r.aborted, true);
      assert.strictEqual(r.code, null);
    } finally {
      rmSync(slowState, { recursive: true, force: true });
    }
  });

  it('caps output per stream and flags truncation', async () => {
    const bigState = tmp('pa-git-big-');
    try {
      const big = new GitRunner(prepareGitInstallation({ stateDir: bigState, workspacesRoot: root, gitBinary: fakeGit(bigState, 'head -c 200000 /dev/zero | tr "\\0" x') }));
      const r = await big.run(['status'], { root, maxOutputBytes: 1000 });
      assert.strictEqual(r.code, 0);
      assert.strictEqual(r.truncated, true);
      assert.strictEqual(Buffer.byteLength(r.stdout), 1000);
    } finally {
      rmSync(bigState, { recursive: true, force: true });
    }
  });

  it('scrubs credentials from output, including registered literals', async () => {
    const leakState = tmp('pa-git-leak-');
    try {
      const leak = new GitRunner(prepareGitInstallation({
        stateDir: leakState, workspacesRoot: root,
        gitBinary: fakeGit(leakState, 'echo "fatal: https://x-access-token:ghs_abcdefghijklmnopqrstuvwxyz0123@github.com/o/r.git ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345 custom-literal-123" >&2; exit 128'),
      }));
      leak.addSecret('custom-literal-123');
      const r = await leak.run(['fetch'], { root });
      assert.strictEqual(r.code, 128);
      assert.ok(!r.stderr.includes('ghs_abcdefghijklmnopqrstuvwxyz0123'));
      assert.ok(!r.stderr.includes('ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345'));
      assert.ok(!r.stderr.includes('custom-literal-123'));
      assert.ok(r.stderr.includes('https://***@github.com/o/r.git'));
      await assert.rejects(() => leak.runOk(['fetch'], { root }), (e: unknown) => e instanceof GitCommandError && !e.message.includes('ghs_') && /GIT_FAILED: git fetch exited 128/.test(e.message));
    } finally {
      rmSync(leakState, { recursive: true, force: true });
    }
  });

  it('reports a missing git binary', async () => {
    const noneState = tmp('pa-git-none-');
    try {
      const none = new GitRunner(prepareGitInstallation({ stateDir: noneState, workspacesRoot: root, hostPath: '/nonexistent' }));
      await assert.rejects(() => none.run(['version'], { root }), /GIT_UNAVAILABLE/);
    } finally {
      rmSync(noneState, { recursive: true, force: true });
    }
  });
});

describe('scrubSecrets', () => {
  it('redacts token shapes, URL userinfo and auth headers', () => {
    const text = [
      'https://user:pa55word@example.com/repo.git',
      'token github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz',
      'glpat-abcdefghijklmnop1234',
      'Authorization: Bearer abc.def.ghi',
      'password=hunter2&x=1',
    ].join('\n');
    const out = scrubSecrets(text);
    for (const secret of ['pa55word', 'github_pat_11ABC', 'glpat-abcdefghijklmnop1234', 'abc.def.ghi', 'hunter2']) {
      assert.ok(!out.includes(secret), `${secret} not scrubbed: ${out}`);
    }
    assert.ok(out.includes('https://***@example.com/repo.git'));
    assert.strictEqual(scrubSecrets('nothing secret here'), 'nothing secret here');
  });

  it('ignores short literals to avoid mangling prose', () => {
    assert.strictEqual(scrubSecrets('the main branch', ['main']), 'the main branch');
  });
});

describe('GitRunner against host git', () => {
  it('repository discovery cannot climb above the root', async () => {
    const r = createTestGitRunner();
    const parent = await createRunnerRepo(r.runner, 'pa-git-parent-');
    try {
      mkdirSync(join(parent.dir, 'child'));
      const inside = await r.runner.run(['rev-parse', '--show-toplevel'], { root: join(parent.dir, 'child') });
      assert.notStrictEqual(inside.code, 0, 'a parent repository must not be discovered');
      assert.match(inside.stderr, /not a git repository/);
      const sub = await r.runner.runOk(['rev-parse', '--show-toplevel'], { root: parent.dir, cwd: 'child' });
      assert.strictEqual(realpathSync(sub.stdout.trim()), parent.dir);
    } finally {
      parent.cleanup();
      r.cleanup();
    }
  });

  it('repository hooks never run', async () => {
    const r = createTestGitRunner();
    const repo = await createRunnerRepo(r.runner, 'pa-git-hooks-');
    try {
      const marker = join(repo.dir, 'hook-ran');
      mkdirSync(join(repo.dir, '.git', 'hooks'), { recursive: true });
      writeFileSync(join(repo.dir, '.git', 'hooks', 'pre-commit'), `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
      // A repo-local hooksPath must not win over the runner's forced setting either.
      await r.runner.runOk(['commit', '--allow-empty', '-q', '-m', 'x'], { root: repo.dir, config: { 'core.hooksPath': '.git/hooks' } });
      assert.strictEqual(existsSync(marker), false);
    } finally {
      repo.cleanup();
      r.cleanup();
    }
  });

  it('git init uses main and no templates', async () => {
    const r = createTestGitRunner();
    const repo = await createRunnerRepo(r.runner, 'pa-git-init-');
    try {
      const head = await r.runner.runOk(['symbolic-ref', 'HEAD'], { root: repo.dir });
      assert.strictEqual(head.stdout.trim(), 'refs/heads/main');
      assert.strictEqual(existsSync(join(repo.dir, '.git', 'hooks', 'pre-commit.sample')), false);
      assert.strictEqual(existsSync(join(repo.dir, '.git', 'description')), false);
    } finally {
      repo.cleanup();
      r.cleanup();
    }
  });

  it('non-HTTPS transports are refused', async () => {
    const r = createTestGitRunner();
    const repo = await createRunnerRepo(r.runner, 'pa-git-proto-');
    const target = tmp('pa-git-clone-');
    try {
      const res = await r.runner.run(['clone', repo.dir, 'copy'], { root: target });
      assert.notStrictEqual(res.code, 0);
      assert.match(res.stderr, /transport 'file' not allowed/);
    } finally {
      repo.cleanup();
      rmSync(target, { recursive: true, force: true });
      r.cleanup();
    }
  });

  it('worktree add/remove works through the runner', async () => {
    const r = createTestGitRunner();
    const repo = await createRunnerRepo(r.runner, 'pa-git-wt-');
    try {
      await r.runner.runOk(['commit', '--allow-empty', '-q', '-m', 'base'], { root: repo.dir });
      await r.runner.runOk(['worktree', 'add', '-q', '-b', 'pa/test', 'wt'], { root: repo.dir });
      const list = await r.runner.runOk(['worktree', 'list', '--porcelain'], { root: repo.dir });
      assert.match(list.stdout, /branch refs\/heads\/pa\/test/);
      await r.runner.runOk(['worktree', 'remove', 'wt'], { root: repo.dir });
      assert.strictEqual(existsSync(join(repo.dir, 'wt')), false);
    } finally {
      repo.cleanup();
      r.cleanup();
    }
  });
});
