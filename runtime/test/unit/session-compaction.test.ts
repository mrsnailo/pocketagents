import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { Bridge } from '../../src/bridge/index.ts';
import { Router } from '../../src/router/index.ts';
import type { ChatMessage } from '../../src/router/client.ts';
import { COMPACTION_SYSTEM_PROMPT } from '../../src/chat/tool-loop.ts';
import { planSessionCompaction, type HistoryRow } from '../../src/chat/session-compaction.ts';
import { createTempDb } from '../helpers/test-utils.ts';

const LONG = 'x'.repeat(10_000);

function fixture() {
  const global = createTempDb('global');
  const project = createTempDb('project');
  project.db.run("INSERT INTO sessions (id, project_id, agent_id, started_at) VALUES ('s', 'p', 'a', ?)", Date.now());
  let seq = 0;
  const add = (role: string, content: string, id = `m${seq + 1}`) => {
    seq++;
    project.db.run('INSERT INTO messages (id, session_id, role, content, ts, seq) VALUES (?, ?, ?, ?, ?, ?)', id, 's', role, content, Date.now(), seq);
    return id;
  };
  // The thresholds below are written for a 32k window; the agent states it instead of the served model.
  global.db.run("INSERT OR IGNORE INTO projects (id, name, created_at) VALUES ('p', 'P', 1)");
  global.db.run("INSERT INTO agents (id, project_id, name, description, instructions, config_json, created_at, updated_at) VALUES ('a', 'p', 'A', '', '', ?, 1, 1)",
    JSON.stringify({ loop: { contextWindowTokens: 32_000 } }));
  const requests: ChatMessage[][] = [];
  const router = new Router({ db: global.db });
  router.streamWithFallback = async function* (_group, messages) {
    requests.push(messages);
    const summarising = messages[0]?.content === COMPACTION_SYSTEM_PROMPT;
    yield { type: 'text' as const, delta: summarising ? `SUMMARY-${requests.length}` : 'answer' };
    yield { type: 'complete' as const, toolCalls: [] };
  };
  const bridge = new Bridge({ host: '127.0.0.1', port: 0, token: 'fixture', globalDb: global.db, projectDb: project.db, projectId: 'p', router });
  const frames: Array<{ type: string; payload: any }> = [];
  const ws = { readyState: WebSocket.OPEN, send(raw: string) { frames.push(JSON.parse(raw)); }, once() {}, off() {} } as unknown as WebSocket;
  const internals = bridge as unknown as {
    streamAssistantResponse(ws: WebSocket, sessionId: string, userId: string, content: string, agentId: string): Promise<void>;
    handleChatCompact(ws: WebSocket, payload: unknown): Promise<void>;
    handleChatResync(ws: WebSocket, payload: unknown): void;
  };
  /** One owner turn as chat.send runs it: the user row is stored first. */
  const turn = async (text: string) => {
    const id = add('user', text);
    await internals.streamAssistantResponse(ws, 's', id, text, 'a');
  };
  const compactions = () => project.db.query<{ trigger: string; covers_through_seq: number; summary: string; first_kept_message_id: string }>(
    'SELECT trigger, covers_through_seq, summary, first_kept_message_id FROM session_compactions ORDER BY created_at');
  const summarising = () => requests.filter((r) => r[0]?.content === COMPACTION_SYSTEM_PROMPT);
  return { project, add, requests, frames, ws, internals, turn, compactions, summarising,
    cleanup() { project.cleanup(); global.cleanup(); } };
}

test('session compaction plan keeps the latest turns verbatim and starts them on a user row', () => {
  const rows: HistoryRow[] = ['user', 'assistant', 'tool', 'assistant', 'user', 'assistant', 'tool', 'assistant']
    .map((role, i) => ({ id: `r${i}`, seq: i + 1, role, content: '', blocksJson: '[]' }));
  const plan = planSessionCompaction(rows, 2)!;
  assert.equal(plan.coversThroughSeq, 4);
  assert.equal(plan.firstKept?.id, 'r4');
  assert.equal(planSessionCompaction(rows.slice(0, 4), 2), null, 'a single turn has nothing older to fold');
});

test('a long session is summarised once before the turn and the saved summary is used on the next send', async () => {
  const f = fixture();
  try {
    for (let i = 0; i < 5; i++) { f.add('user', `question ${i} ${LONG}`); f.add('assistant', `reply ${i} ${LONG}`); }
    await f.turn('first new question');
    assert.equal(f.summarising().length, 1, 'one summary request');
    const saved = f.compactions();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].trigger, 'auto');
    assert.match(saved[0].summary, /^SUMMARY-/);
    const chat1 = f.requests[f.requests.length - 1];
    assert.ok(chat1.some((m) => m.role === 'system' && m.content.includes(saved[0].summary)), 'turn sends the summary');
    assert.ok(!chat1.some((m) => m.content.startsWith('question 0')), 'covered rows are not resent');
    assert.equal(chat1[chat1.length - 1].content, 'first new question');

    await f.turn('second new question');
    assert.equal(f.summarising().length, 1, 'no new summary below the threshold');
    const chat2 = f.requests[f.requests.length - 1];
    assert.ok(chat2.some((m) => m.content.includes(saved[0].summary)), 'next send loads the persisted summary');
    assert.ok(!chat2.some((m) => m.content.startsWith('question 0')));
    assert.ok(chat2.some((m) => m.content === 'first new question'), 'messages after the summary stay verbatim');
    // Raw rows are never rewritten.
    assert.equal(f.project.db.query('SELECT id FROM messages').length, 14);

    f.internals.handleChatResync(f.ws, { sessionId: 's', agentId: 'a' });
    const history = f.frames.filter((x) => x.type === 'chat.history').pop()!;
    assert.equal(history.payload.messages.length, 14, 'the app still gets every message');
    assert.equal(history.payload.compaction.firstKeptMessageId, saved[0].first_kept_message_id);
  } finally { f.cleanup(); }
});

test('nothing is compacted below the threshold', async () => {
  const f = fixture();
  try {
    for (let i = 0; i < 4; i++) { f.add('user', `short ${i}`); f.add('assistant', `ok ${i}`); }
    await f.turn('next');
    assert.equal(f.summarising().length, 0);
    assert.equal(f.compactions().length, 0);
    assert.ok(f.requests[0].some((m) => m.content === 'short 0'));
  } finally { f.cleanup(); }
});

test('chat.compact summarises on request, keeps the latest turn, and refuses when nothing is older', async () => {
  const f = fixture();
  try {
    f.add('user', 'only turn'); f.add('assistant', 'only reply');
    await f.internals.handleChatCompact(f.ws, { sessionId: 's', agentId: 'a' });
    assert.equal(f.frames.pop()!.payload.reason, 'NOTHING_TO_COMPACT');
    f.add('user', 'second turn'); f.add('assistant', 'second reply');
    await f.internals.handleChatCompact(f.ws, { sessionId: 's', agentId: 'a' });
    const reply = f.frames.pop()!;
    assert.equal(reply.type, 'chat.compacted');
    assert.equal(reply.payload.ok, true);
    assert.equal(reply.payload.compaction.coversThroughSeq, 2);
    assert.equal(reply.payload.compaction.trigger, 'manual');
    assert.equal(f.compactions()[0].first_kept_message_id, 'm3');
    await f.turn('third');
    const chat = f.requests[f.requests.length - 1];
    assert.ok(!chat.some((m) => m.content === 'only turn'));
    assert.ok(chat.some((m) => m.content === 'second turn'));
    await f.internals.handleChatCompact(f.ws, { sessionId: 's', agentId: 'other' });
    assert.equal(f.frames.pop()!.payload.ok, false, 'another agent cannot compact this chat');
  } finally { f.cleanup(); }
});
