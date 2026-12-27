import test from 'node:test';
import assert from 'node:assert';
import { Router } from '../../src/router/index.ts';

test('integration: CLI route dispatch policy fails closed with CLI_ROUTE_UNSUPPORTED', () => {
  const router = new Router();
  router.register({ kind: 'api_provider', provider: 'gemini', model: 'gemini-1.5' });
  router.register({ kind: 'cli_agent', adapterId: 'opencode', version: '1.0', config: { requiredCapabilities: ['shell'] } });
  router.register({ kind: 'cli_agent', adapterId: 'opencode_raw', version: '1.0', config: { requiredCapabilities: ['raw_socket'] } });

  // cli_agent route WITH required host capability -> dispatched OK
  const supported = router.dispatch(
    { kind: 'cli_agent', adapterId: 'opencode', version: '1.0', config: {} },
    ['shell', 'fs'],
  );
  assert.equal(supported.kind, 'cli_agent');

  // cli_agent route WITHOUT required host capability -> fails closed
  const unsupported = { kind: 'cli_agent', adapterId: 'opencode_raw', version: '1.0', config: {} };
  assert.throws(() => router.dispatch(unsupported, ['shell', 'fs']), (err: any) => {
    return err.code === 'CLI_ROUTE_UNSUPPORTED' || err.message.includes('CLI_ROUTE_UNSUPPORTED');
  });

  // unregistered cli_agent route -> fails closed
  const unregistered = { kind: 'cli_agent', adapterId: 'unknown', version: '1.0', config: {} };
  assert.throws(() => router.dispatch(unregistered, ['shell', 'fs']), (err: any) => {
    return err.code === 'CLI_ROUTE_UNSUPPORTED' || err.message.includes('CLI_ROUTE_UNSUPPORTED');
  });

  // api_provider route is not gated by CLI host capabilities
  const apiRoute = router.dispatch(
    { kind: 'api_provider', provider: 'gemini', model: 'gemini-1.5' },
    [],
  );
  assert.equal(apiRoute.kind, 'api_provider');
});
