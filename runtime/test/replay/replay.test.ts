/**
 * Offline replay suite (R2): each case replays a recorded failure against the scripted fake
 * provider through the real Bridge, Router and provider client. See ./cases.ts.
 */
import test from 'node:test';
import { FakeRouter, startFakeProvider } from '../helpers/fake-http-provider.ts';
import { startReplay } from './harness.ts';
import { REPLAY_CASES } from './cases.ts';

for (const c of REPLAY_CASES) {
  test(`replay: ${c.id}`, async () => {
    const fake = await startFakeProvider(c.script ?? []);
    const env = await startReplay(new FakeRouter(fake, c.candidates), { agentConfig: c.agentConfig });
    try {
      const outcome = c.run ? await c.run(env, fake) : await env.send(c.prompt);
      c.check(outcome, { env, fake });
    } finally {
      env.cleanup();
      await fake.close();
    }
  });
}
