import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CompositeToolHost, sanitizeEnvironment } from '../../src/adapters/toolhost/index.js';
import { GitTool } from '../../src/tools/git/index.js';
import { createRunnerRepo, createTestGitRunner } from '../helpers/git.ts';
import type { ToolHostEvent } from '../../../adapters/toolhost/index.js';

type Handler = (body: any, res: http.ServerResponse) => void;

async function startDaemon(handler: Handler): Promise<{ port: number; health: () => number; close: () => void }> {
  let healthChecks = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/health') {
      healthChecks++;
      res.writeHead(200).end('OK');
      return;
    }
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => handler(JSON.parse(raw), res));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return {
    port,
    health: () => healthChecks,
    close: () => { server.closeAllConnections(); server.close(); },
  };
}

async function collect(host: CompositeToolHost, streamId: string): Promise<ToolHostEvent[]> {
  const events: ToolHostEvent[] = [];
  for await (const ev of host.output(streamId)) events.push(ev);
  return events;
}

describe('CompositeToolHost streaming port', () => {
  let root: string;
  let spill: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pa-composite-'));
    spill = mkdtempSync(join(tmpdir(), 'pa-composite-spill-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(spill, { recursive: true, force: true });
  });

  it('emits stdout and stderr events before exit', async () => {
    const daemon = await startDaemon((_body, res) => {
      res.writeHead(200).end(JSON.stringify({ exitCode: 0, stdout: 'hello', stderr: 'warn' }));
    });
    try {
      const host = new CompositeToolHost({ loopback: { endpoint: `http://127.0.0.1:${daemon.port}`, token: 't' }, workspaceRoot: root, spillDir: spill });
      const { streamId } = await host.exec({ command: 'curl', args: ['status'] });
      const events = await collect(host, streamId);
      assert.deepStrictEqual(events.map((e) => [e.type, e.type === 'exit' ? undefined : e.data]), [
        ['stdout', 'hello'],
        ['stderr', 'warn'],
        ['exit', undefined],
      ]);
      const exit = JSON.parse(events[2].data);
      assert.strictEqual(exit.ok, true);
      assert.strictEqual(exit.exitCode, 0);
    } finally {
      daemon.close();
    }
  });

  it('uses the per-run project workspace instead of the fallback root', async () => {
    const project = mkdtempSync(join(tmpdir(), 'pa-composite-project-'));
    mkdirSync(join(project, 'src'));
    let seenCwd = '';
    const daemon = await startDaemon((body, res) => {
      seenCwd = body.cwd;
      res.writeHead(200).end(JSON.stringify({ exitCode: 0, stdout: '', stderr: '' }));
    });
    try {
      const host = new CompositeToolHost({ loopback: { endpoint: `http://127.0.0.1:${daemon.port}`, token: 't' }, workspaceRoot: root, spillDir: spill });
      const { streamId } = await host.exec({ command: 'curl', args: [], cwd: join(project, 'src'), workspaceRoot: project });
      await collect(host, streamId);
      assert.strictEqual(seenCwd, join(project, 'src'));
    } finally {
      daemon.close();
      rmSync(project, { recursive: true, force: true });
    }
  });

  it('rejects a cwd that escapes through a workspace symlink', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'pa-composite-outside-'));
    symlinkSync(outside, join(root, 'escape'));
    try {
      const host = new CompositeToolHost({ loopback: { endpoint: 'http://127.0.0.1:1', token: 't' }, workspaceRoot: root, spillDir: spill });
      await assert.rejects(() => host.exec({ command: 'curl', args: [], cwd: 'escape' }), /TOOLHOST_CWD_OUTSIDE_WORKSPACE/);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('caps streamed output at maxOutputBytes and flags truncation', async () => {
    const daemon = await startDaemon((_body, res) => {
      res.writeHead(200).end(JSON.stringify({ exitCode: 0, stdout: 'x'.repeat(100), stderr: '' }));
    });
    try {
      const host = new CompositeToolHost({ loopback: { endpoint: `http://127.0.0.1:${daemon.port}`, token: 't' }, workspaceRoot: root, spillDir: spill });
      const { streamId } = await host.exec({ command: 'curl', args: [], maxOutputBytes: 10 });
      const events = await collect(host, streamId);
      assert.strictEqual(events[0].data, 'x'.repeat(10));
      assert.strictEqual(JSON.parse(events.at(-1)!.data).outputTruncated, true);
    } finally {
      daemon.close();
    }
  });

  it('cancel aborts the run and terminates the output stream', async () => {
    const daemon = await startDaemon(() => { /* never responds */ });
    try {
      const host = new CompositeToolHost({ loopback: { endpoint: `http://127.0.0.1:${daemon.port}`, token: 't' }, workspaceRoot: root, spillDir: spill });
      const { streamId } = await host.exec({ command: 'curl', args: [], timeoutMs: 10_000 });
      const pending = collect(host, streamId);
      await new Promise((r) => setTimeout(r, 50));
      assert.strictEqual(await host.cancel(streamId), true);
      const events = await pending;
      const exit = JSON.parse(events.at(-1)!.data);
      assert.strictEqual(exit.ok, false);
      assert.strictEqual(exit.cancelled, true);
      assert.strictEqual(await host.cancel(streamId), false);
    } finally {
      daemon.close();
    }
  });

  it('reuses the transport health check across runs', async () => {
    const daemon = await startDaemon((_body, res) => {
      res.writeHead(200).end(JSON.stringify({ exitCode: 0, stdout: '', stderr: '' }));
    });
    try {
      const host = new CompositeToolHost({ loopback: { endpoint: `http://127.0.0.1:${daemon.port}`, token: 't' }, workspaceRoot: root, spillDir: spill });
      for (let i = 0; i < 3; i++) {
        const { streamId } = await host.exec({ command: 'curl', args: [] });
        await collect(host, streamId);
      }
      assert.strictEqual(daemon.health(), 1);
    } finally {
      daemon.close();
    }
  });

  it('reports an unavailable transport as a failed exit', async () => {
    const host = new CompositeToolHost({ loopback: { endpoint: 'http://127.0.0.1:1', token: 't' }, workspaceRoot: root, spillDir: spill });
    const { streamId } = await host.exec({ command: 'curl', args: [] });
    const events = await collect(host, streamId);
    const exit = JSON.parse(events.at(-1)!.data);
    assert.strictEqual(exit.ok, false);
    assert.match(exit.error, /No ToolHost transport available/);
  });
});

describe('ToolHost credential filtering', () => {
  it('drops credential-shaped names regardless of prefix', () => {
    const env = sanitizeEnvironment({
      GITHUB_TOKEN: 'ghp_x',
      AWS_SECRET_ACCESS_KEY: 'aws',
      NPM_AUTH: 'npm',
      DB_PASSWORD: 'pw',
      TOOLHOST_ENDPOINT: 'http://127.0.0.1:1',
      CUSTOM_VAR: 'kept',
    });
    for (const name of ['GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'NPM_AUTH', 'DB_PASSWORD', 'TOOLHOST_ENDPOINT']) {
      assert.ok(!(name in env), `${name} should be stripped`);
    }
    assert.strictEqual(env.CUSTOM_VAR, 'kept');
  });
});

describe('GitTool workspace resolution', () => {
  it('follows the active project resolver per call', async () => {
    const git = createTestGitRunner();
    const a = await createRunnerRepo(git.runner, 'pa-git-a-');
    const b = await createRunnerRepo(git.runner, 'pa-git-b-');
    let active = a.dir;
    try {
      writeFileSync(join(b.dir, 'only-in-b.txt'), 'b');
      const tool = new GitTool({ workspaceDir: () => active, runner: git.runner });
      assert.strictEqual((await tool.status()).clean, true);
      active = b.dir;
      assert.deepStrictEqual((await tool.status()).entries.map((e) => e.filepath), ['only-in-b.txt']);
    } finally {
      a.cleanup();
      b.cleanup();
      git.cleanup();
    }
  });

  it('rejects git_add paths outside the workspace', async () => {
    const git = createTestGitRunner();
    const repo = mkdtempSync(join(tmpdir(), 'pa-git-add-'));
    try {
      const tool = new GitTool({ workspaceDir: repo, runner: git.runner });
      await assert.rejects(() => tool.add('../outside.txt'), /PATH_TRAVERSAL_DENIED/);
      await assert.rejects(() => tool.add('/etc/passwd'), /PATH_TRAVERSAL_DENIED/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      git.cleanup();
    }
  });
});
