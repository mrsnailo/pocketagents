import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestBridge, waitForFrame } from '../helpers/test-utils.ts';

async function handshake(ws: import('ws').WebSocket) {
  ws.send(JSON.stringify({ v: 1, id: 'hello', type: 'hello', ts: Date.now(), payload: {} }));
  await waitForFrame(ws, (e) => e.type === 'ready');
}

test('browser settings: capability query reaches the supervisor and its reply reaches Settings', async () => {
  const bridge = await createTestBridge();
  try {
    const settings = await bridge.connect();
    const supervisor = await bridge.connect();
    await handshake(settings);
    await handshake(supervisor);

    const request = waitForFrame(supervisor, (e) => e.type === 'browser.settings.capabilities.request');
    settings.send(JSON.stringify({ v: 1, id: 'cap-1', type: 'browser.settings.capabilities', ts: Date.now(), payload: {} }));
    const forwarded = await request;
    assert.equal((forwarded.payload as { requestId: string }).requestId, 'cap-1');

    // The supervisor relays the :browser reply; it must be broadcast, not echoed back to the supervisor only.
    const reply = waitForFrame(settings, (e) => e.type === 'browser.settings.capabilities');
    supervisor.send(JSON.stringify({
      v: 1, id: 'r1', type: 'browser.settings.response', ts: Date.now(),
      payload: { id: 'cap-1', type: 'browser.settings.capabilities.response', payload: { multiProfileSupport: 'supported', webViewVersion: '131.0.6778.39' } },
    }));
    const delivered = await reply;
    assert.deepEqual(delivered.payload, { multiProfileSupport: 'supported', webViewVersion: '131.0.6778.39' });
  } finally {
    bridge.stop();
  }
});

test('browser settings: cookie replies are delivered to Settings clients under the listened type', async () => {
  const bridge = await createTestBridge();
  try {
    const settings = await bridge.connect();
    const supervisor = await bridge.connect();
    await handshake(settings);
    await handshake(supervisor);
    const reply = waitForFrame(settings, (e) => e.type === 'browser.settings.cookies');
    supervisor.send(JSON.stringify({
      v: 1, id: 'r2', type: 'browser.settings.response', ts: Date.now(),
      payload: { id: 'c-1', type: 'browser.settings.cookies.response', payload: { domains: [] } },
    }));
    assert.deepEqual((await reply).payload, { domains: [] });
  } finally {
    bridge.stop();
  }
});
