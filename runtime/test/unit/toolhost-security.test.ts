import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertAllowedCommand,
  assertNoShellMeta,
  assertContainedWorkspace,
  sanitizeEnvironment,
  handleSpillToDisk,
  ALLOWED_COMMANDS,
  MAX_IN_MEMORY_OUTPUT_BYTES,
} from '../../src/adapters/toolhost/security.js';

describe('ToolHost Security', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'pa-security-test-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe('assertAllowedCommand', () => {
    it('allows python3', () => {
      assert.doesNotThrow(() => assertAllowedCommand('python3'));
    });

    it('allows python', () => {
      assert.doesNotThrow(() => assertAllowedCommand('python'));
    });

    it('allows pip', () => {
      assert.doesNotThrow(() => assertAllowedCommand('pip'));
    });

    it('allows agent-reach', () => {
      assert.doesNotThrow(() => assertAllowedCommand('agent-reach'));
    });

    it('allows curl', () => {
      assert.doesNotThrow(() => assertAllowedCommand('curl'));
    });

    it('allows jq', () => {
      assert.doesNotThrow(() => assertAllowedCommand('jq'));
    });

    it('rejects git (typed git tools run through the GitRunner only)', () => {
      assert.throws(() => assertAllowedCommand('git'), /SECURITY_REJECTED/);
      assert.throws(() => assertAllowedCommand('/data/data/com.termux/files/usr/bin/git'), /SECURITY_REJECTED/);
    });

    it('allows node', () => {
      assert.doesNotThrow(() => assertAllowedCommand('node'));
    });

    it('allows commands with path prefix', () => {
      assert.doesNotThrow(() => assertAllowedCommand('/usr/bin/python3'));
      assert.doesNotThrow(() => assertAllowedCommand('/data/data/com.termux/files/usr/bin/curl'));
    });

    it('rejects bash', () => {
      assert.throws(
        () => assertAllowedCommand('bash'),
        /SECURITY_REJECTED: command 'bash' is not in the ToolHost allowlist/
      );
    });

    it('rejects rm', () => {
      assert.throws(
        () => assertAllowedCommand('rm'),
        /SECURITY_REJECTED: command 'rm' is not in the ToolHost allowlist/
      );
    });

    it('rejects sh', () => {
      assert.throws(
        () => assertAllowedCommand('sh'),
        /SECURITY_REJECTED: command 'sh' is not in the ToolHost allowlist/
      );
    });

    it('rejects arbitrary commands', () => {
      assert.throws(
        () => assertAllowedCommand('malicious'),
        /SECURITY_REJECTED: command 'malicious' is not in the ToolHost allowlist/
      );
    });
  });

  describe('assertNoShellMeta', () => {
    it('allows normal arguments', () => {
      assert.doesNotThrow(() => assertNoShellMeta(['arg1', 'arg2', 'arg3']));
    });

    it('rejects semicolon', () => {
      assert.throws(
        () => assertNoShellMeta(['arg1;arg2']),
        /SECURITY_REJECTED: argument 'arg1;arg2' contains prohibited shell control characters/
      );
    });

    it('rejects pipe', () => {
      assert.throws(
        () => assertNoShellMeta(['arg1|arg2']),
        /SECURITY_REJECTED: argument 'arg1|arg2' contains prohibited shell control characters/
      );
    });

    it('rejects &&', () => {
      assert.throws(
        () => assertNoShellMeta(['arg1&&arg2']),
        /SECURITY_REJECTED: argument 'arg1&&arg2' contains prohibited shell control characters/
      );
    });

    it('rejects $()', () => {
      assert.throws(
        () => assertNoShellMeta(['$(cmd)']),
        /SECURITY_REJECTED: argument '\$\(cmd\)' contains prohibited shell control characters/
      );
    });

    it('rejects backtick', () => {
      assert.throws(
        () => assertNoShellMeta(['`cmd`']),
        /SECURITY_REJECTED: argument '\`cmd\`' contains prohibited shell control characters/
      );
    });

    it('rejects redirect', () => {
      assert.throws(
        () => assertNoShellMeta(['arg>file']),
        /SECURITY_REJECTED: argument 'arg>file' contains prohibited shell control characters/
      );
    });
  });

  describe('assertContainedWorkspace', () => {
    it('allows subdirectory within workspace', () => {
      const result = assertContainedWorkspace('subdir', tempDir);
      assert.strictEqual(result, join(tempDir, 'subdir'));
    });

    it('allows current directory', () => {
      const result = assertContainedWorkspace('.', tempDir);
      assert.strictEqual(result, tempDir);
    });

    it('rejects parent directory traversal', () => {
      assert.throws(
        () => assertContainedWorkspace('../outside', tempDir),
        /SECURITY_REJECTED: directory '\.\.\/outside' escapes workspace boundary/
      );
    });

    it('rejects multiple parent traversals', () => {
      assert.throws(
        () => assertContainedWorkspace('../../etc', tempDir),
        /SECURITY_REJECTED: directory '\.\.\/\.\.\/etc' escapes workspace boundary/
      );
    });

    it('rejects absolute path outside workspace', () => {
      assert.throws(
        () => assertContainedWorkspace('/etc', tempDir),
        /SECURITY_REJECTED: directory '\/etc' escapes workspace boundary/
      );
    });

    it('rejects path that resolves outside via symlinks', () => {
      // This tests the path resolution logic - it will reject based on string resolution
      assert.throws(
        () => assertContainedWorkspace('subdir/../../etc', tempDir),
        /SECURITY_REJECTED: directory 'subdir\/\.\.\/\.\.\/etc' escapes workspace boundary/
      );
    });
  });

  describe('sanitizeEnvironment', () => {
    it('provides safe defaults', () => {
      const env = sanitizeEnvironment();
      assert.strictEqual(env.PATH, '/data/data/com.termux/files/usr/bin:/bin:/usr/bin');
      assert.strictEqual(env.TERM, 'xterm-256color');
      assert.strictEqual(env.LANG, 'en_US.UTF-8');
      assert.strictEqual(env.HOME, '/data/data/com.termux/files/home');
    });

    it('strips OPENAI_API_KEY but preserves user PATH', () => {
      const env = sanitizeEnvironment({ OPENAI_API_KEY: 'sk-test123', PATH: '/custom/bin' });
      assert.ok(!('OPENAI_API_KEY' in env));
      assert.strictEqual(env.PATH, '/custom/bin');
    });

    it('strips ANTHROPIC_API_KEY', () => {
      const env = sanitizeEnvironment({ ANTHROPIC_API_KEY: 'sk-ant-test' });
      assert.ok(!('ANTHROPIC_API_KEY' in env));
    });

    it('strips GEMINI_API_KEY', () => {
      const env = sanitizeEnvironment({ GEMINI_API_KEY: 'test-key' });
      assert.ok(!('GEMINI_API_KEY' in env));
    });

    it('strips BRIDGE_TOKEN', () => {
      const env = sanitizeEnvironment({ BRIDGE_TOKEN: 'secret-token' });
      assert.ok(!('BRIDGE_TOKEN' in env));
    });

    it('strips SECRET_KEY', () => {
      const env = sanitizeEnvironment({ SECRET_KEY: 'my-secret' });
      assert.ok(!('SECRET_KEY' in env));
    });

    it('strips AUTH_TOKEN', () => {
      const env = sanitizeEnvironment({ AUTH_TOKEN: 'auth123' });
      assert.ok(!('AUTH_TOKEN' in env));
    });

    it('strips keys with forbidden prefixes (case insensitive)', () => {
      const env = sanitizeEnvironment({ openai_api_key: 'lower' });
      assert.ok(!('openai_api_key' in env));
    });

    it('preserves allowed environment variables', () => {
      const env = sanitizeEnvironment({ CUSTOM_VAR: 'value', ANOTHER_VAR: 'test' });
      assert.strictEqual(env.CUSTOM_VAR, 'value');
      assert.strictEqual(env.ANOTHER_VAR, 'test');
    });
  });

  describe('handleSpillToDisk', () => {
    const spillDir = join(tmpdir(), 'pa-spill-test');

    beforeEach(() => {
      rmSync(spillDir, { recursive: true, force: true });
    });

    afterEach(() => {
      rmSync(spillDir, { recursive: true, force: true });
    });

    it('returns original output when under 64KB limit', async () => {
      const stdout = 'small output';
      const stderr = 'small error';
      const result = await handleSpillToDisk(stdout, stderr, spillDir, 'test-run');
      assert.strictEqual(result.stdout, stdout);
      assert.strictEqual(result.stderr, stderr);
      assert.strictEqual(result.spillPath, undefined);
    });

    it('truncates and spills when over 64KB limit', async () => {
      const largeOutput = 'x'.repeat(MAX_IN_MEMORY_OUTPUT_BYTES + 1000);
      const result = await handleSpillToDisk(largeOutput, '', spillDir, 'test-run');
      assert.ok(result.spillPath !== undefined);
      assert.ok(result.stdout.length < largeOutput.length);
      assert.ok(result.stdout.includes('[TRUNCATED - Full log spilled to disk]'));
      assert.ok(result.stderr === '');
    });

    it('creates spill file with both stdout and stderr', async () => {
      const largeStdout = 'x'.repeat(40000);
      const largeStderr = 'y'.repeat(40000);
      const result = await handleSpillToDisk(largeStdout, largeStderr, spillDir, 'test-run');
      assert.ok(result.spillPath !== undefined);

      const { readFileSync } = await import('node:fs');
      const spillContent = readFileSync(result.spillPath!, 'utf8');
      assert.ok(spillContent.includes('=== STDOUT ==='));
      assert.ok(spillContent.includes('=== STDERR ==='));
      assert.ok(spillContent.includes('x'.repeat(100)));
      assert.ok(spillContent.includes('y'.repeat(100)));
    });

    it('keeps in-memory output under 64KB after truncation', async () => {
      const largeOutput = 'x'.repeat(200000);
      const result = await handleSpillToDisk(largeOutput, '', spillDir, 'test-run');
      const totalBytes = Buffer.byteLength(result.stdout, 'utf8') + Buffer.byteLength(result.stderr, 'utf8');
      assert.ok(totalBytes <= MAX_IN_MEMORY_OUTPUT_BYTES);
    });
  });
});