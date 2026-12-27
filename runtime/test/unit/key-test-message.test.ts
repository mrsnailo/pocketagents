import test from 'node:test';
import assert from 'node:assert';
import { keyTestFailureMessage } from '../../src/bridge/index.ts';
import { ProviderError } from '../../src/router/client.ts';

test('key check failures read as plain sentences, never raw errors', () => {
  const abort = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
  assert.match(keyTestFailureMessage(abort, 25_000), /did not answer within 25 seconds/);
  assert.match(keyTestFailureMessage(new ProviderError('gemini', 401, 'HTTP 401'), 25_000), /rejected this key/);
  assert.match(keyTestFailureMessage(new ProviderError('gemini', 429, 'HTTP 429'), 25_000), /rate-limiting/);
  assert.match(keyTestFailureMessage(new ProviderError('gemini', 503, 'HTTP 503'), 25_000), /\(503\)/);
  assert.match(keyTestFailureMessage(new TypeError('fetch failed'), 25_000), /Could not reach the provider/);
});
