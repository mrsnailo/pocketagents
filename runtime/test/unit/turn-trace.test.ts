import test from 'node:test';
import assert from 'node:assert';
import { TRACE_FIELD_MAX_CHARS, TRACE_RETENTION_MS, queryTrace, recordTrace } from '../../src/chat/trace.ts';
import { createTempDb } from '../helpers/test-utils.ts';

test('trace: rows round-trip, long fields are cut, limit keeps the newest', () => {
  const { db, cleanup } = createTempDb('project');
  try {
    db.run(`INSERT INTO sessions (id, project_id, agent_id, title, started_at, last_message_at) VALUES ('s1', 'p', 'a', 't', 0, 0)`);
    const base = { sessionId: 's1', turnId: 't1', callId: null, tokensIn: 10, tokensOut: 2, tokensCached: 8, latencyMs: 5, error: null };
    recordTrace(db, { ...base, round: 1, kind: 'model', name: 'openrouter/x', input: { appended: [] }, output: { text: 'x'.repeat(TRACE_FIELD_MAX_CHARS * 2) }, ok: true, createdAt: Date.now() - TRACE_RETENTION_MS - 1 });
    recordTrace(db, { ...base, round: 1, kind: 'tool', name: 'web_search', callId: 'c1', input: { arguments: '{}' }, output: { content: 'r' }, ok: false, error: 'TIMEOUT' });
    recordTrace(db, { ...base, round: 2, kind: 'model', name: 'openrouter/x', input: {}, output: { text: 'done' }, ok: true });
    const rows = queryTrace(db, 's1');
    assert.deepEqual(rows.map((r) => r.kind), ['model', 'tool', 'model']);
    assert.equal((rows[0].output as { truncated: boolean }).truncated, true);
    assert.equal(rows[1].error, 'TIMEOUT');
    assert.equal(rows[2].tokensCached, 8);
    assert.deepEqual(queryTrace(db, 's1', { limit: 1 }).map((r) => r.round), [2]);
    assert.deepEqual(queryTrace(db, 's1', { turnId: 'other' }), []);
    assert.deepEqual(queryTrace(db, ''), []);
    // Without a database nothing is written and nothing throws.
    recordTrace(undefined, { ...base, round: 3, kind: 'model', name: 'x', input: {}, output: {}, ok: true });
  } finally {
    cleanup();
  }
});
