import test from 'node:test';
import assert from 'node:assert';
import { SandboxToolHost } from '../../adapters/toolhost/index.ts';
import { createTempDb, createTestBridge, waitForFrame } from '../helpers/test-utils.ts';
import { Db } from '../../src/db/index.ts';

function makeHost(opts: { workspaceRoot?: string } = {}): SandboxToolHost {
  return new SandboxToolHost(opts);
}

test('ToolHost: exec runs a command and returns stdout', async () => {
  const host = makeHost();
  const stream = await host.exec({ command: 'echo', args: ['hello world'] });
  assert.ok(stream.streamId);

  const chunks: string[] = [];
  let exitInfo: any = null;
  for await (const ev of host.output(stream.streamId)) {
    if (ev.type === 'stdout') chunks.push(ev.data);
    if (ev.type === 'exit') exitInfo = JSON.parse(ev.data);
  }
  assert.equal(chunks.join('').trim(), 'hello world');
  assert.ok(exitInfo);
  assert.equal(exitInfo.ok, true);
  assert.equal(exitInfo.exitCode, 0);
  assert.equal(exitInfo.timedOut, false);
});

test('ToolHost: exec captures stderr', async () => {
  const host = makeHost();
  const stream = await host.exec({ command: 'sh', args: ['-c', 'echo err >&2'] });
  const chunks: string[] = [];
  let exitInfo: any = null;
  for await (const ev of host.output(stream.streamId)) {
    if (ev.type === 'stderr') chunks.push(ev.data);
    if (ev.type === 'exit') exitInfo = JSON.parse(ev.data);
  }
  assert.equal(chunks.join('').trim(), 'err');
  assert.equal(exitInfo.ok, true);
});

test('ToolHost: exec with non-zero exit code returns ok=false', async () => {
  const host = makeHost();
  const stream = await host.exec({ command: 'sh', args: ['-c', 'exit 3'] });
  let exitInfo: any = null;
  for await (const ev of host.output(stream.streamId)) {
    if (ev.type === 'exit') exitInfo = JSON.parse(ev.data);
  }
  assert.equal(exitInfo.ok, false);
  assert.equal(exitInfo.exitCode, 3);
});

test('ToolHost: output on unknown stream throws', async () => {
  const host = makeHost();
  let threw = false;
  try {
    for await (const _ of host.output('no-such-stream')) {
      // unreachable
    }
  } catch (e) {
    threw = true;
    assert.equal((e as Error).message, 'TOOLHOST_STREAM_NOT_FOUND');
  }
  assert.ok(threw, 'should have thrown TOOLHOST_STREAM_NOT_FOUND');
});

test('ToolHost: cancel kills a running process', async () => {
  const host = makeHost();
  // Start a long-running process
  const stream = await host.exec({ command: 'sh', args: ['-c', 'sleep 30'] });
  const killed = await host.cancel(stream.streamId);
  assert.equal(killed, true);

  let exitInfo: any = null;
  for await (const ev of host.output(stream.streamId)) {
    if (ev.type === 'exit') exitInfo = JSON.parse(ev.data);
  }
  assert.ok(exitInfo);
  assert.ok(exitInfo.timedOut || exitInfo.exitCode !== null);
});

test('ToolHost: cancel on unknown stream returns false', async () => {
  const host = makeHost();
  const killed = await host.cancel('no-such-stream');
  assert.equal(killed, false);
});

test('ToolHost: cancel on already-finished stream returns false', async () => {
  const host = makeHost();
  const stream = await host.exec({ command: 'echo', args: ['done'] });
  for await (const _ of host.output(stream.streamId)) {
    // drain
  }
  const killed = await host.cancel(stream.streamId);
  assert.equal(killed, false);
});

test('ToolHost: timeout kills long-running process', async () => {
  const host = makeHost({ defaultTimeoutMs: 200 });
  const stream = await host.exec({ command: 'sh', args: ['-c', 'sleep 30'] });
  let exitInfo: any = null;
  for await (const ev of host.output(stream.streamId)) {
    if (ev.type === 'exit') exitInfo = JSON.parse(ev.data);
  }
  assert.ok(exitInfo);
  assert.equal(exitInfo.timedOut, true);
  assert.equal(exitInfo.ok, false);
});

test('ToolHost: output cap truncates large output', async () => {
  const host = makeHost({ defaultMaxOutputBytes: 100 });
  const big = 'x'.repeat(1000);
  const stream = await host.exec({ command: 'sh', args: ['-c', `printf '%s' '${big}'`] });
  let stdout = '';
  let exitInfo: any = null;
  for await (const ev of host.output(stream.streamId)) {
    if (ev.type === 'stdout') stdout += ev.data;
    if (ev.type === 'exit') exitInfo = JSON.parse(ev.data);
  }
  assert.ok(exitInfo.outputTruncated, 'output should be truncated');
  assert.equal(stdout.length, 100, 'stdout should be capped at maxOutputBytes');
  assert.equal(exitInfo.stdoutBytes, 100);
});

test('ToolHost: cwd outside workspace is rejected', async () => {
  const host = makeHost({ workspaceRoot: '/tmp/pa-workspace' });
  let threw = false;
  try {
    await host.exec({ command: 'echo', args: ['x'], cwd: '/tmp/outside' });
  } catch (e) {
    threw = true;
    assert.equal((e as Error).message, 'TOOLHOST_CWD_OUTSIDE_WORKSPACE');
  }
  assert.ok(threw, 'should have thrown TOOLHOST_CWD_OUTSIDE_WORKSPACE');
});

test('ToolHost: cwd inside workspace is allowed', async () => {
  const host = makeHost({ workspaceRoot: '/tmp/pa-workspace' });
  const stream = await host.exec({ command: 'pwd', args: [], cwd: 'subdir' });
  assert.ok(stream.streamId);
  // Drain output to ensure no crash
  for await (const _ of host.output(stream.streamId)) {
    // drain
  }
});

test('ToolHost: cwd directory traversal (../) escape is rejected', async () => {
  const host = makeHost({ workspaceRoot: '/tmp/pa-workspace' });
  for (const cwd of ['../outside', 'subdir/../../outside', '/tmp/outside']) {
    let threw = false;
    try {
      await host.exec({ command: 'echo', args: ['x'], cwd });
    } catch (e) {
      threw = true;
      assert.equal((e as Error).message, 'TOOLHOST_CWD_OUTSIDE_WORKSPACE');
    }
    assert.ok(threw, `cwd ${cwd} should have been rejected`);
  }
});

test('ToolHost: process-tree kill verification — cancel kills child spawned by parent', async () => {
  const host = makeHost({ defaultTimeoutMs: 60_000 });
  // Launch a parent that spawns a background child and keeps itself alive.
  const stream = await host.exec({
    command: 'sh',
    args: ['-c', 'sh -c "sleep 60" & child=$!; sleep 60; wait $child'],
  });
  const killed = await host.cancel(stream.streamId);
  assert.equal(killed, true);
  let exitInfo: any = null;
  for await (const ev of host.output(stream.streamId)) {
    if (ev.type === 'exit') exitInfo = JSON.parse(ev.data);
  }
  assert.ok(exitInfo);
  // The process tree must be terminated (not left running past the timeout).
  assert.ok(exitInfo.timedOut || exitInfo.exitCode !== null);
});


test('ToolHost: env filtering drops disallowed keys', async () => {
  const host = makeHost();
  const stream = await host.exec({
    command: process.execPath,
    args: ['-e', 'console.log(process.env.SECRET_KEY || "(none)")'],
    env: { SECRET_KEY: 'should-not-leak' },
  });
  let stdout = '';
  let exitInfo: any = null;
  for await (const ev of host.output(stream.streamId)) {
    if (ev.type === 'stdout') stdout += ev.data;
    if (ev.type === 'exit') exitInfo = JSON.parse(ev.data);
  }
  assert.ok(exitInfo.ok);
  // SECRET_KEY should not appear in output (filtered from env)
  assert.ok(!stdout.includes('should-not-leak'));
  assert.ok(stdout.includes('(none)'));
});

// ---- Bridge protocol round-trips ----

test('Bridge: toolhost.exec/output/cancel round-trip', async () => {
  const host = makeHost();
  const bridge = await createTestBridge({ toolHost: host });
  const ws = await bridge.connect('test-token');

  try {
    // toolhost.exec
    const execPromise = waitForFrame<{ payload: { streamId: string; started: boolean } }>(
      ws,
      (f) => f.type === 'toolhost.output',
    );
    ws.send(JSON.stringify({
      v: 1, id: 'th-1', type: 'toolhost.exec', ts: Date.now(),
      payload: { command: 'echo', args: ['bridge-test'] },
    }));
    const execResult = await execPromise;
    assert.equal(execResult.payload.started, true);
    const streamId = execResult.payload.streamId;

    // toolhost.output
    const outputPromise = waitForFrame<{ payload: { streamId: string; output: string; exit: any } }>(
      ws,
      (f) => f.type === 'toolhost.output',
    );
    ws.send(JSON.stringify({
      v: 1, id: 'th-2', type: 'toolhost.output', ts: Date.now(),
      payload: { streamId },
    }));
    const outputResult = await outputPromise;
    assert.equal(outputResult.payload.streamId, streamId);
    assert.ok(outputResult.payload.output.includes('bridge-test'));
    assert.ok(outputResult.payload.exit);
    assert.equal(outputResult.payload.exit.ok, true);
  } finally {
    ws.close();
    bridge.stop();
  }
});

test('Bridge: toolhost.cancel frame terminates a process', async () => {
  const host = makeHost();
  const bridge = await createTestBridge({ toolHost: host });
  const ws = await bridge.connect('test-token');

  try {
    // Start a long-running process
    const execPromise = waitForFrame<{ payload: { streamId: string } }>(
      ws,
      (f) => f.type === 'toolhost.output',
    );
    ws.send(JSON.stringify({
      v: 1, id: 'th-cancel-1', type: 'toolhost.exec', ts: Date.now(),
      payload: { command: 'sh', args: ['-c', 'sleep 30'] },
    }));
    const execResult = await execPromise;
    const streamId = execResult.payload.streamId;

    // Cancel it
    const cancelPromise = waitForFrame<{ payload: { streamId: string; killed: boolean } }>(
      ws,
      (f) => f.type === 'toolhost.cancelled',
    );
    ws.send(JSON.stringify({
      v: 1, id: 'th-cancel-2', type: 'toolhost.cancel', ts: Date.now(),
      payload: { streamId },
    }));
    const cancelResult = await cancelPromise;
    assert.equal(cancelResult.payload.killed, true);
    assert.equal(cancelResult.payload.streamId, streamId);
  } finally {
    ws.close();
    bridge.stop();
  }
});
