import test from 'node:test';
import assert from 'node:assert/strict';
import { MockGateway, harness } from './helpers.ts';

async function setup() {
  const gw = await new MockGateway().start();
  const h = harness(gw);
  return { gw, h, done: () => { gw.stop(); h.cleanup(); } };
}

test('chat streams only this conversation and exits 0', async () => {
  const { gw, h, done } = await setup();
  try {
    const r = await h.pa(['chat', 'Research Scout', 'Top', '3', 'stories']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, 'Hello there.\n');
    const { clientMessageId, ...sent } = gw.sent('chat.send')[0].payload as Record<string, unknown>;
    assert.deepEqual(sent, { agentId: 'ag-1', content: 'Top 3 stories' });
    assert.match(String(clientMessageId), /^[0-9a-f-]{36}$/, 'each send carries a client message id');
    const j = await h.pa(['chat', 'Research Scout', 'hi', '--json']);
    assert.equal(j.json.text, 'Hello there.');
    assert.equal(j.json.status, 'completed');
    const ids = gw.sent('chat.send').map((f) => f.payload.clientMessageId);
    assert.notEqual(ids[0], ids[1], 'a new message gets a new id');
  } finally { done(); }
});

test('chat --continue reuses the latest session; --stop cancels', async () => {
  const { gw, h, done } = await setup();
  try {
    assert.equal((await h.pa(['chat', 'Research Scout', '--continue', 'more'])).code, 0);
    assert.equal(gw.sent('chat.send')[0].payload.sessionId, 'sess-old');
    assert.equal((await h.pa(['chat', 'Writer', '--continue', 'more'])).code, 2, 'no earlier conversation');
    assert.equal((await h.pa(['chat', 'Research Scout', '--continue', '--stop'])).code, 0);
    assert.equal(gw.sent('chat.cancel')[0].payload.sessionId, 'sess-old');
    assert.equal((await h.pa(['chat', 'Research Scout'])).code, 1);
  } finally { done(); }
});

test('an ask during the turn is answered inline, once, by the owner', async () => {
  const { gw, h, done } = await setup();
  gw.on('chat.send', (_p, _f, ws) => {
    const send = (type: string, payload: object) => ws.send(JSON.stringify({ v: 1, id: 'x', type, ts: 1, payload }));
    send('chat.created', { sessionId: 's1' });
    send('chat.delta', { sessionId: 's1', blockType: 'tool_call', delta: JSON.stringify({ name: 'browser_open' }) });
    send('approval.request', { approvalId: 'ap-1', sessionId: 's1', agentId: 'ag-1', prompt: 'open news.ycombinator.com' });
    gw.on('approval.decide', (p) => [
      { type: 'approval.decided', payload: { approvalId: p.approvalId, status: 'approved' } },
      { type: 'chat.delta', payload: { sessionId: 's1', blockType: 'markdown', delta: 'Done.' } },
      { type: 'chat.done', payload: { sessionId: 's1', status: 'completed' } },
    ]);
    return null;
  });
  try {
    const asked: string[] = [];
    const r = await h.pa(['chat', 'Research Scout', 'browse'], { prompter: { interactive: true, confirm: async (q) => { asked.push(q); return true; } } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(asked.length, 1);
    assert.match(asked[0], /open news\.ycombinator\.com/);
    assert.deepEqual(gw.sent('approval.decide')[0].payload, { approvalId: 'ap-1', decision: 'approve' });
    assert.match(r.stderr, /browser_open/);
  } finally { done(); }
});

test('without a terminal an ask is left for the owner and the command exits 8', async () => {
  const { gw, h, done } = await setup();
  gw.on('chat.send', () => [
    { type: 'chat.created', payload: { sessionId: 's2' } },
    { type: 'approval.request', payload: { approvalId: 'ap-2', sessionId: 's2', agentId: 'ag-1', summary: 'push to origin' } },
    { type: 'chat.done', payload: { sessionId: 's2', status: 'completed' } },
  ]);
  try {
    const r = await h.pa(['chat', 'Research Scout', 'push']);
    assert.equal(r.code, 8);
    assert.equal(gw.sent('approval.decide').length, 0, 'never approves on its own');
    assert.match(r.stderr, /pa asks approve ap-2/);
  } finally { done(); }
});

test('an ask answered elsewhere (app or pa asks) lets the turn finish with exit 0', async () => {
  const { gw, h, done } = await setup();
  gw.on('chat.send', () => [
    { type: 'chat.created', payload: { sessionId: 's5' } },
    { type: 'approval.request', payload: { approvalId: 'ap-5', sessionId: 's5', agentId: 'ag-1', summary: 'open a page' } },
    { type: 'approval.decided', payload: { approvalId: 'ap-5', status: 'approved' } },
    { type: 'chat.delta', payload: { sessionId: 's5', blockType: 'markdown', delta: 'ok' } },
    { type: 'chat.done', payload: { sessionId: 's5', status: 'completed' } },
  ]);
  try {
    const r = await h.pa(['chat', 'Research Scout', 'go']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(gw.sent('approval.decide').length, 0);
  } finally { done(); }
});

test('failed turn exits 7, paused exits 8', async () => {
  const { gw, h, done } = await setup();
  try {
    gw.on('chat.send', () => [{ type: 'chat.created', payload: { sessionId: 's3' } }, { type: 'chat.done', payload: { sessionId: 's3', status: 'failed', error: { code: 'PROVIDER_EXHAUSTED', message: 'all providers failed' } } }]);
    const failed = await h.pa(['chat', 'Writer', 'x']);
    assert.equal(failed.code, 7);
    assert.match(failed.stderr, /all providers failed/);
    gw.on('chat.send', () => [{ type: 'chat.created', payload: { sessionId: 's4' } }, { type: 'chat.done', payload: { sessionId: 's4', status: 'paused', detail: 'step limit' } }]);
    assert.equal((await h.pa(['chat', 'Writer', 'x'])).code, 8);
  } finally { done(); }
});

test('asks list, approve and decline', async () => {
  const { gw, h, done } = await setup();
  gw.state.approvals = [{ approvalId: 'ap-9', agentName: 'Research Scout', prompt: 'open a site', expiresAt: Date.now() + 60000 }];
  try {
    assert.match((await h.pa(['asks'])).stdout, /ap-9\s+Research Scout\s+open a site/);
    assert.equal((await h.pa(['asks', 'approve', 'ap-9'])).code, 0);
    assert.equal((await h.pa(['asks', 'decline', 'ap-9'])).code, 0);
    assert.deepEqual(gw.sent('approval.decide').map((f) => f.payload.decision), ['approve', 'reject']);
  } finally { done(); }
});

test('forbidden frames exit 3 with a scope hint; runtime errors exit 7', async () => {
  const { gw, h, done } = await setup();
  try {
    gw.on('agents.update', (_p, f) => ({ type: 'error.forbidden', payload: { replyTo: f.id, requestType: 'agents.update', requiredScope: 'admin:config', reason: 'MISSING_SCOPE', message: 'agents.update needs the admin:config scope.' } }));
    const r = await h.pa(['agent', 'group', 'Writer', 'pro']);
    assert.equal(r.code, 3);
    assert.match(r.stderr, /admin:config/);
    gw.on('agents.list', () => ({ type: 'error', payload: { code: 5030, reason: 'RUNTIME_UNAVAILABLE', message: 'The runtime did not wake' } }));
    assert.equal((await h.pa(['agent', 'list'])).code, 7);
  } finally { done(); }
});

test('chat --compact summarises the latest conversation and reports nothing to compact', async () => {
  const { gw, h, done } = await setup();
  try {
    gw.on('chat.compact', (p) => ({ type: 'chat.compacted', payload: { sessionId: p.sessionId, ok: true, compaction: { summarizedMessages: 12, trigger: 'manual' } } }));
    const r = await h.pa(['chat', 'Research Scout', '--compact']);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(gw.sent('chat.compact')[0].payload, { agentId: 'ag-1', sessionId: 'sess-old' });
    assert.match(r.stdout, /Summarized 12 earlier messages/);
    assert.equal(gw.sent('chat.send').length, 0, 'compacting never sends a message');
    gw.on('chat.compact', (p) => ({ type: 'chat.compacted', payload: { sessionId: p.sessionId, ok: false, reason: 'NOTHING_TO_COMPACT', message: 'Nothing older than the latest turn to summarize.' } }));
    const nothing = await h.pa(['chat', 'Research Scout', '--session', 'sess-x', '--compact']);
    assert.equal(nothing.code, 2);
    assert.match(nothing.stderr, /Nothing older/);
    assert.equal((await h.pa(['chat', 'Writer', '--compact'])).code, 2, 'no conversation to compact');
  } finally { done(); }
});
