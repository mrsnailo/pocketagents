import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CompositeToolHost, LoopbackClientConfig } from '../../src/adapters/toolhost/index.js';
import { GitTool } from '../../src/tools/git/index.js';
import { createRunnerRepo, createTestGitRunner } from '../helpers/git.ts';
import { AgentReachSkill } from '../../src/skills/reach.js';
import { ToolHostAdapter, ToolHostExecutionOptions, ToolHostExecutionResult } from '../../src/adapters/toolhost/contract.js';

function createMockHttpServer(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<{ server: http.Server; port: number; close: () => void }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as { port: number };
      resolve({ server, port: address.port, close: () => server.close() });
    });
  });
}

class MockToolHostAdapter implements ToolHostAdapter {
  readonly id = 'mock';
  private executeHandler?: (opts: ToolHostExecutionOptions) => ToolHostExecutionResult | Promise<ToolHostExecutionResult>;
  private isAvailableResult = true;

  setExecuteHandler(handler: (opts: ToolHostExecutionOptions) => ToolHostExecutionResult | Promise<ToolHostExecutionResult>) {
    this.executeHandler = handler;
  }

  setAvailable(available: boolean) {
    this.isAvailableResult = available;
  }

  async isAvailable(): Promise<boolean> {
    return this.isAvailableResult;
  }

  async execute(opts: ToolHostExecutionOptions): Promise<ToolHostExecutionResult> {
    if (!this.executeHandler) {
      throw new Error('No execute handler set');
    }
    return this.executeHandler(opts);
  }
}

describe('Tool Functionality Integration', () => {
  let tempDir: string;
  let spillDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'pa-integration-test-'));
    spillDir = join(tempDir, 'spill');
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe('CompositeToolHost with Loopback Transport', () => {
    it('executes commands via HTTP loopback and returns results', async () => {
      const server = await createMockHttpServer((req, res) => {
        if (req.url === '/health') {
          res.writeHead(200).end('OK');
          return;
        }
        if (req.url === '/execute' && req.method === 'POST') {
          let body = '';
          req.on('data', (chunk) => { body += chunk; });
          req.on('end', () => {
            const payload = JSON.parse(body);
            res.writeHead(200).end(JSON.stringify({
              exitCode: 0,
              stdout: `executed: ${payload.command} ${payload.args.join(' ')}`,
              stderr: '',
            }));
          });
          return;
        }
        res.writeHead(404).end();
      });

      try {
        const toolHost = new CompositeToolHost({
          loopback: { endpoint: `http://127.0.0.1:${server.port}`, token: 'test-token' },
          workspaceRoot: tempDir,
          spillDir,
        });

        assert.strictEqual(await toolHost.isAvailable(), true);

        // Use args without shell metacharacters
        const result = await toolHost.execute({
          command: 'python3',
          args: ['-c', 'print hello'],
          cwd: '.',
          workspaceDir: tempDir,
          spillDir,
          runId: 'test-1',
          timeoutMs: 30000,
        });

        assert.strictEqual(result.status, 'ok');
        assert.strictEqual(result.exitCode, 0);
        assert.ok(result.stdout.includes('executed: python3 -c print hello'));
      } finally {
        server.close();
      }
    });

    it('rejects commands not in allowlist', async () => {
      const server = await createMockHttpServer((req, res) => {
        res.writeHead(200).end(JSON.stringify({ exitCode: 0, stdout: '', stderr: '' }));
      });

      try {
        const toolHost = new CompositeToolHost({
          loopback: { endpoint: `http://127.0.0.1:${server.port}`, token: 'test-token' },
          workspaceRoot: tempDir,
          spillDir,
        });

        await assert.rejects(
          () => toolHost.execute({
            command: 'bash',
            args: ['-c', 'echo hello'],
            cwd: '.',
            workspaceDir: tempDir,
            spillDir,
            runId: 'test-2',
          }),
          /SECURITY_REJECTED: command 'bash' is not in the ToolHost allowlist/
        );
      } finally {
        server.close();
      }
    });

    it('rejects shell metacharacters', async () => {
      const server = await createMockHttpServer((req, res) => {
        res.writeHead(200).end(JSON.stringify({ exitCode: 0, stdout: '', stderr: '' }));
      });

      try {
        const toolHost = new CompositeToolHost({
          loopback: { endpoint: `http://127.0.0.1:${server.port}`, token: 'test-token' },
          workspaceRoot: tempDir,
          spillDir,
        });

        await assert.rejects(
          () => toolHost.execute({
            command: 'python3',
            args: ['-c', 'echo $(whoami)'],
            cwd: '.',
            workspaceDir: tempDir,
            spillDir,
            runId: 'test-3',
          }),
          /contains prohibited shell control characters/
        );
      } finally {
        server.close();
      }
    });

    it('rejects path traversal outside workspace', async () => {
      const server = await createMockHttpServer((req, res) => {
        res.writeHead(200).end(JSON.stringify({ exitCode: 0, stdout: '', stderr: '' }));
      });

      try {
        const toolHost = new CompositeToolHost({
          loopback: { endpoint: `http://127.0.0.1:${server.port}`, token: 'test-token' },
          workspaceRoot: tempDir,
          spillDir,
        });

        await assert.rejects(
          () => toolHost.execute({
            command: 'python3',
            args: ['-c', 'echo hello'],
            cwd: '../../etc',
            workspaceDir: tempDir,
            spillDir,
            runId: 'test-4',
          }),
          /escapes workspace boundary/
        );
      } finally {
        server.close();
      }
    });

    it('handles non-zero exit codes', async () => {
      const server = await createMockHttpServer((req, res) => {
        res.writeHead(200).end(JSON.stringify({
          exitCode: 1,
          stdout: '',
          stderr: 'command failed',
        }));
      });

      try {
        const toolHost = new CompositeToolHost({
          loopback: { endpoint: `http://127.0.0.1:${server.port}`, token: 'test-token' },
          workspaceRoot: tempDir,
          spillDir,
        });

        // Use args without shell metacharacters
        const result = await toolHost.execute({
          command: 'python3',
          args: ['-c', 'raise SystemExit 1'],
          cwd: '.',
          workspaceDir: tempDir,
          spillDir,
          runId: 'test-5',
        });

        assert.strictEqual(result.status, 'error');
        assert.strictEqual(result.exitCode, 1);
        assert.ok(result.stderr.includes('command failed'));
      } finally {
        server.close();
      }
    });

    it('handles timeout when daemon unavailable', async () => {
      const server = await createMockHttpServer((req, res) => {
        // Never respond - simulate timeout
      });

      try {
        const toolHost = new CompositeToolHost({
          loopback: { endpoint: `http://127.0.0.1:${server.port}`, token: 'test-token' },
          workspaceRoot: tempDir,
          spillDir,
        });

        // isAvailable will fail because /health never responds
        const available = await toolHost.isAvailable();
        assert.strictEqual(available, false);

        // execute will throw because no transport is available
        await assert.rejects(
          () => toolHost.execute({
            command: 'python3',
            args: ['-c', 'print hello'],
            cwd: '.',
            workspaceDir: tempDir,
            spillDir,
            runId: 'test-6',
            timeoutMs: 100,
          }),
          /No ToolHost transport available/
        );
      } finally {
        server.close();
      }
    });
  });

  describe('GitTool Integration', () => {
    it('performs full git workflow: init, add, commit, status, log', async () => {
      const git = createTestGitRunner();
      const repo = await createRunnerRepo(git.runner, 'pa-integration-repo-');
      try {
        const gitTool = new GitTool({ workspaceDir: repo.dir, runner: git.runner });

        writeFileSync(join(repo.dir, 'test.txt'), 'hello world');
        const addResult = await gitTool.add('test.txt');
        assert.strictEqual(addResult.ok, true);

        const status = await gitTool.status();
        assert.strictEqual(status.clean, false);
        const stagedEntry = status.entries.find((e) => e.filepath === 'test.txt');
        assert.ok(stagedEntry, 'test.txt should be in status');
        assert.strictEqual(stagedEntry!.staged, true);

        const commitResult = await gitTool.commit({ message: 'Initial commit' }, { agentName: 'Tester' });
        assert.ok(typeof commitResult.oid === 'string' && commitResult.oid.length === 40);

        const statusAfterCommit = await gitTool.status();
        assert.strictEqual(statusAfterCommit.clean, true);

        const log = await gitTool.log(5);
        assert.strictEqual(log.length, 1);
        assert.strictEqual(log[0].oid, commitResult.oid);
        assert.strictEqual(log[0].message, 'Initial commit\n\nCo-authored-by: Tester <agent@pocketagents.local>');
        assert.strictEqual(log[0].author.name, 'PocketAgents Owner');
      } finally {
        repo.cleanup();
        git.cleanup();
      }
    });

    it('path traversal rejection in GitTool', async () => {
      const git = createTestGitRunner();
      const repoDir = mkdtempSync(join(tmpdir(), 'pa-integration-repo2-'));
      try {
        const gitTool = new GitTool({ workspaceDir: repoDir, runner: git.runner });

        await assert.rejects(
          () => gitTool.status('../../etc'),
          /PATH_TRAVERSAL_DENIED/
        );

        await assert.rejects(
          () => gitTool.status('/etc'),
          /PATH_TRAVERSAL_DENIED/
        );
      } finally {
        rmSync(repoDir, { recursive: true, force: true });
        git.cleanup();
      }
    });

    it('symlink escape rejection in GitTool', async () => {
      const git = createTestGitRunner();
      const repo = await createRunnerRepo(git.runner, 'pa-integration-repo3-');
      const outside = await createRunnerRepo(git.runner, 'pa-outside-');
      try {
        const { symlinkSync } = await import('node:fs');
        writeFileSync(join(outside.dir, 'secret.txt'), 'top secret');
        await git.runner.runOk(['add', '--', 'secret.txt'], { root: outside.dir });
        await git.runner.runOk(['commit', '-q', '-m', 'secret'], { root: outside.dir });

        symlinkSync(outside.dir, join(repo.dir, 'escape'));
        const gitTool = new GitTool({ workspaceDir: repo.dir, runner: git.runner });

        await assert.rejects(() => gitTool.status('escape'), /PATH_TRAVERSAL_DENIED/);
        await assert.rejects(() => gitTool.add('escape/secret.txt'), /PATH_TRAVERSAL_DENIED/);
      } finally {
        repo.cleanup();
        outside.cleanup();
        git.cleanup();
      }
    });
  });

  describe('AgentReachSkill Integration (Mock ToolHost)', () => {
    it('probe parses doctor output and initializes platforms', async () => {
      const mockHost = new MockToolHostAdapter();
      mockHost.setExecuteHandler(async (opts) => {
        if (opts.args.includes('doctor')) {
          return {
            status: 'ok',
            exitCode: 0,
            stdout: JSON.stringify({
              status: 'ok',
              platforms: [
                { platform: 'github', backend: 'github-cli', available: true },
                { platform: 'twitter', backend: 'twitter-api', available: false },
              ],
            }),
            stderr: '',
            durationMs: 100,
          };
        }
        return {
          status: 'ok',
          exitCode: 0,
          stdout: 'search results',
          stderr: '',
          durationMs: 100,
        };
      });

      const skill = new AgentReachSkill(mockHost, tempDir, spillDir);

      const probed = await skill.probe();
      assert.strictEqual(probed, true);
      assert.strictEqual(skill.isPlatformSupported('github'), true);
      assert.strictEqual(skill.isPlatformSupported('GITHUB'), true);
      assert.strictEqual(skill.isPlatformSupported('twitter'), false);
      assert.strictEqual(skill.isPlatformSupported('unknown'), false);

      assert.deepStrictEqual(skill.channels(), [{ platform: 'github', backend: 'github-cli' }]);
    });

    it('stays uninitialized when the toolhost is unavailable', async () => {
      const mockHost = new MockToolHostAdapter();
      mockHost.setAvailable(false);
      const skill = new AgentReachSkill(mockHost, tempDir, spillDir);

      assert.strictEqual(await skill.probe(), false);
      assert.strictEqual(skill.isInitialized(), false);
      assert.deepStrictEqual(skill.channels(), []);
    });

    it('doctor failure leaves skill uninitialized', async () => {
      const mockHost = new MockToolHostAdapter();
      mockHost.setExecuteHandler(async () => ({
        status: 'timeout',
        exitCode: null,
        stdout: '',
        stderr: 'EXECUTION_TIMEOUT',
        durationMs: 60_000,
      }));
      const skill = new AgentReachSkill(mockHost, tempDir, spillDir);

      assert.strictEqual(await skill.probe(), false);
      assert.strictEqual(skill.isInitialized(), false);
    });

    it('refresh re-probes platforms', async () => {
      let probeCount = 0;
      const mockHost = new MockToolHostAdapter();
      mockHost.setExecuteHandler(async (opts) => {
        if (opts.args.includes('doctor')) {
          probeCount++;
          if (probeCount === 1) {
            return {
              status: 'ok',
              exitCode: 0,
              stdout: JSON.stringify({ status: 'ok', platforms: [] }),
              stderr: '',
              durationMs: 100,
            };
          } else {
            return {
              status: 'ok',
              exitCode: 0,
              stdout: JSON.stringify({
                status: 'ok',
                platforms: [{ platform: 'newplatform', backend: 'new-backend', available: true }],
              }),
              stderr: '',
              durationMs: 100,
            };
          }
        }
        return {
          status: 'ok',
          exitCode: 0,
          stdout: 'search results',
          stderr: '',
          durationMs: 100,
        };
      });

      const skill = new AgentReachSkill(mockHost, tempDir, spillDir);

      await skill.probe();
      assert.strictEqual(skill.isPlatformSupported('newplatform'), false);

      const refreshed = await skill.refresh();
      assert.strictEqual(refreshed, true);
      assert.strictEqual(skill.isPlatformSupported('newplatform'), true);
    });
  });
});