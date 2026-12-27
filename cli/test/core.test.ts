import test from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs } from '../src/args.ts';
import { versionMismatch, CLI_VERSION } from '../src/version.ts';
import { harness, MockGateway } from './helpers.ts';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

test('argument parser handles flags, values, = and --', () => {
  const p = parseArgs(['agent', 'edit', 'x', '--name', 'Y', '--json', '--group=pro', '-y', '--', '--literal']);
  assert.deepEqual(p.positional, ['agent', 'edit', 'x', '--literal']);
  assert.equal(p.flags.get('name'), 'Y');
  assert.equal(p.flags.get('json'), true);
  assert.equal(p.flags.get('group'), 'pro');
  assert.equal(p.flags.get('yes'), true);
  assert.throws(() => parseArgs(['--name']));
});

test('unknown flags and commands are usage errors with suggestions', async () => {
  const gw = await new MockGateway().start();
  const h = harness(gw);
  try {
    const flag = await h.pa(['agent', 'list', '--nmae', 'x']);
    assert.equal(flag.code, 1);
    assert.match(flag.stderr, /unknown flag --nmae/);
    const trailing = await h.pa(['agent', 'list', '--jsn']);
    assert.equal(trailing.code, 1);
    assert.match(trailing.stderr, /unknown flag --jsn/);
    const remote = await h.pa(['agent', 'list', '--url', 'ws://192.168.1.5:8790/api/v1']);
    assert.equal(remote.code, 1, 'the token never leaves loopback in C1');
    assert.equal(gw.received.length, 0);
    const cmd = await h.pa(['agnet']);
    assert.equal(cmd.code, 1);
    assert.match(cmd.stderr, /pa agent/);
    const j = await h.pa(['agnet', '--json']);
    assert.equal(j.json.error.exitCode, 1);
  } finally { gw.stop(); h.cleanup(); }
});

test('help, version and completion', async () => {
  const h = harness();
  try {
    assert.match((await h.pa(['help'])).stdout, /Exit codes: 0 ok/);
    assert.equal((await h.pa(['--version'])).stdout.trim(), CLI_VERSION);
    assert.match((await h.pa(['completion', 'fish'])).stdout, /complete -c pa/);
    assert.equal((await h.pa(['completion', 'tcsh'])).code, 1);
  } finally { h.cleanup(); }
});

test('version check compares major.minor only', () => {
  const [maj, min] = CLI_VERSION.split('.');
  assert.equal(versionMismatch(`${maj}.${min}.99`), null);
  assert.match(versionMismatch('99.0.0') ?? '', /@pocketagents\/cli@99\.0/);
  assert.equal(versionMismatch(undefined), null);
});

test('CLI version matches the app release version', () => {
  const version = readFileSync(resolve(import.meta.dirname, '../../VERSION'), 'utf8').trim();
  assert.equal(CLI_VERSION, version);
});

test('schedule list shows no next run for a job that is off', async () => {
  const { nextRunText } = await import('../src/commands/capabilities.ts');
  assert.equal(nextRunText({ enabled: false, endedReason: 'stopped', nextRun: 1_800_000_000_000 }), 'stopped');
  assert.equal(nextRunText({ enabled: false, nextRun: 1_800_000_000_000 }), '—');
  assert.notEqual(nextRunText({ enabled: true, nextRun: 1_800_000_000_000 }), '—');
});
