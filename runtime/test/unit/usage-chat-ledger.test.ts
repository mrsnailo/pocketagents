import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { Bridge } from '../../src/bridge/index.ts';
import { UsageManager } from '../../src/usage/index.ts';
import { Router } from '../../src/router/index.ts';
import { ProviderError } from '../../src/router/client.ts';
import { createTempDb } from '../helpers/test-utils.ts';

for (const mode of ['reported', 'estimated', 'interrupted'] as const) {
  test(`chat ledger records one final request with ${mode} usage without a second turn estimate`, async () => {
    const global = createTempDb('global');
    const project = createTempDb('project');
    try {
      project.db.run("INSERT INTO sessions (id, project_id, agent_id, started_at) VALUES ('s', 'p', 'a', ?)", Date.now());
      const usage = new UsageManager(global.db);
      const router = new Router({ db: global.db });
      router.streamWithFallback = async function* (_group, _messages, options) {
        options?.onCandidateUsed?.({ provider: 'kilo', model: 'test:free' });
        yield { type: 'text' as const, delta: 'Hello' };
        if (mode === 'interrupted') throw new ProviderError('kilo', null, 'interrupted');
        yield { type: 'complete' as const, toolCalls: [], ...(mode === 'reported' ? {
          usage: { promptTokens: 120, completionTokens: 25, cachedTokens: 7, costUsd: 0 },
        } : {}) };
      };
      const bridge = new Bridge({ host: '127.0.0.1', port: 0, token: 'fixture',
        globalDb: global.db, projectDb: project.db, projectId: 'p', router, usageManager: usage });
      const ws = { readyState: WebSocket.OPEN, send() {} } as unknown as WebSocket;
      const invoke = bridge as unknown as { streamAssistantResponse(ws: WebSocket, sessionId: string, userId: string, content: string, agentId: string): Promise<void> };
      await invoke.streamAssistantResponse(ws, 's', 'owner-turn', 'Hello', 'a');
      const events = usage.queryTurn('owner-turn').rows;
      assert.equal(events.length, 1);
      assert.equal(events[0].estimated, mode === 'reported' ? 0 : 1);
      assert.equal(events[0].ok, mode === 'interrupted' ? 0 : 1);
      assert.equal(events[0].stop_reason, mode === 'interrupted' ? 'error' : 'completed');
      if (mode === 'reported') {
        assert.equal(events[0].tokens_in, 120);
        assert.equal(events[0].tokens_out, 25);
        assert.equal(events[0].tokens_cached, 7);
      }
      assert.equal(usage.getSummaryV2().totals.calls, 1);
      assert.equal(usage.getSummary({ days: 7 }).totalCalls, 1);
    } finally { project.cleanup(); global.cleanup(); }
  });
}
