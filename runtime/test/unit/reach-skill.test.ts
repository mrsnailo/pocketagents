import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';
import { AgentReachSkill } from '../../src/skills/reach.js';
import { ToolHostExecutionResult } from '../../src/adapters/toolhost/contract.js';

function createProbeResult(platforms: Array<{ platform: string; backend: string; available: boolean }>): ToolHostExecutionResult {
  return {
    status: 'ok',
    exitCode: 0,
    stdout: JSON.stringify({ status: 'ok', platforms }),
    stderr: '',
    durationMs: 100,
  };
}


describe('AgentReachSkill', () => {
  let skill: AgentReachSkill;
  let mockToolHost: {
    isAvailable: () => Promise<boolean>;
    execute: (opts: { command: string; args: string[] }) => Promise<ToolHostExecutionResult>;
    _probeResult: ToolHostExecutionResult;
    _available: boolean;
  };

  function createMockToolHost() {
    let probeResult = createProbeResult([
      { platform: 'github', backend: 'github-cli', available: true },
      { platform: 'twitter', backend: 'twitter-api', available: false },
      { platform: 'reddit', backend: 'reddit-api', available: true },
    ]);
    let available = true;

    return {
      _probeResult: probeResult,
      _available: available,
      setProbeResult(r: ToolHostExecutionResult) { probeResult = r; },
      setAvailable(a: boolean) { available = a; },
      async isAvailable() { return available; },
      async execute(opts: { command: string; args: string[] }) {
        assert.deepStrictEqual(opts.args, ['doctor', '--json']);
        return probeResult;
      },
    };
  }

  beforeEach(() => {
    mockToolHost = createMockToolHost();
    skill = new AgentReachSkill(mockToolHost as any, '/workspace', '/spill');
  });

  it('probe: returns true and initializes when toolhost is available and doctor succeeds', async () => {
    const result = await skill.probe();
    assert.strictEqual(result, true);
    assert.strictEqual(skill.isPlatformSupported('github'), true);
    assert.strictEqual(skill.isPlatformSupported('reddit'), true);
    assert.strictEqual(skill.isPlatformSupported('twitter'), false);
  });

  it('probe: returns false when toolhost is unavailable', async () => {
    mockToolHost.setAvailable(false);
    const result = await skill.probe();
    assert.strictEqual(result, false);
    assert.strictEqual(skill.isPlatformSupported('github'), false);
  });

  it('probe: returns false when doctor returns non-ok status', async () => {
    mockToolHost.setProbeResult({ ...createProbeResult([]), status: 'error', exitCode: 1, stderr: 'daemon error' });
    const result = await skill.probe();
    assert.strictEqual(result, false);
  });

  it('probe: returns false when doctor output is invalid JSON', async () => {
    mockToolHost.setProbeResult({ ...createProbeResult([]), stdout: 'invalid json' });
    const result = await skill.probe();
    assert.strictEqual(result, false);
  });

  it('probe: handles missing platforms array gracefully', async () => {
    mockToolHost.setProbeResult({ ...createProbeResult([]), stdout: JSON.stringify({ status: 'ok' }) });
    const result = await skill.probe();
    assert.strictEqual(result, true);
    assert.strictEqual(skill.isPlatformSupported('github'), false);
  });

  it('isPlatformSupported: case insensitive', async () => {
    await skill.probe();
    assert.strictEqual(skill.isPlatformSupported('GITHUB'), true);
    assert.strictEqual(skill.isPlatformSupported('GitHub'), true);
    assert.strictEqual(skill.isPlatformSupported('github'), true);
  });

  it('probe: parses current agent-reach doctor shape keyed by platform', async () => {
    mockToolHost.setProbeResult({
      ...createProbeResult([]),
      stdout: JSON.stringify({
        youtube: { status: 'ok', name: 'YouTube', tier: 0, backends: ['yt-dlp'], active_backend: 'yt-dlp' },
        github: { status: 'warn', name: 'GitHub', tier: 0, backends: ['gh CLI'], active_backend: null },
        boss: { status: 'off', name: 'Boss', tier: 2, backends: ['boss-agent-cli'], active_backend: null },
        web: { status: 'ok', name: 'Web', tier: 0, backends: ['Jina Reader'], active_backend: 'Jina Reader' },
      }),
    });
    assert.strictEqual(await skill.probe(), true);
    assert.strictEqual(skill.isPlatformSupported('youtube'), true);
    assert.strictEqual(skill.isPlatformSupported('web'), true);
    // warn = configured but unverified; off = not installed
    assert.strictEqual(skill.isPlatformSupported('github'), false);
    assert.strictEqual(skill.isPlatformSupported('boss'), false);
    assert.deepStrictEqual(skill.channels(), [
      { platform: 'youtube', backend: 'yt-dlp' },
      { platform: 'web', backend: 'Jina Reader' },
    ]);
  });

  it('probe: rejects non-object doctor output', async () => {
    mockToolHost.setProbeResult({ ...createProbeResult([]), stdout: JSON.stringify(['github']) });
    assert.strictEqual(await skill.probe(), false);
    assert.strictEqual(skill.isInitialized(), false);
  });

  it('probe: failed re-probe clears previously available channels', async () => {
    await skill.probe();
    assert.strictEqual(skill.isPlatformSupported('github'), true);
    mockToolHost.setAvailable(false);
    assert.strictEqual(await skill.probe(), false);
    assert.strictEqual(skill.isPlatformSupported('github'), false);
    assert.deepStrictEqual(skill.channels(), []);
  });
});