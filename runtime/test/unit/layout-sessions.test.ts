import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApprovalManager } from '../../src/approval/index.ts';
import { ProjectManager } from '../../src/projects/manager.ts';
import type { Db } from '../../src/db/index.ts';
import { createTempDb, createTestBridge, waitForFrame } from '../helpers/test-utils.ts';

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'pa-layout-'));
  const previous = process.env.DATA_DIR;
  process.env.DATA_DIR = dir;
  const global = createTempDb('global');
  const pm = new ProjectManager(global.db);
  const a = pm.createProject({ name: 'A', type: 'notes_only' });
  const b = pm.createProject({ name: 'B', type: 'notes_only' });
  const aDb = pm.openProjectDb(a.id), bDb = pm.openProjectDb(b.id);
  const bridge = await createTestBridge({ projectManager: pm, projectId: a.id, globalDb: global.db, approvalManager: new ApprovalManager() });
  const ws = await bridge.connect();
  ws.send(JSON.stringify({ v: 1, id: 'hello', type: 'hello', ts: Date.now(), payload: {} }));
  await waitForFrame(ws, e => e.type === 'ready');
  return { a, b, aDb, bDb,
    async approval(input: Record<string, unknown>) {
      const result = waitForFrame(ws, e => e.type === 'approval.request');
      bridge.bridge.requestApproval(input);
      return (await result).payload;
    },
    async request(type: string, payload: Record<string, unknown>, reply: string) {
      const result = waitForFrame(ws, e => e.type === reply);
      ws.send(JSON.stringify({ v: 1, id: 'request', type, ts: Date.now(), payload }));
      return (await result).payload;
    },
    cleanup() {
      bridge.stop(); pm.closeProjectDb(a.id); pm.closeProjectDb(b.id); global.cleanup();
      if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
function session(db: Db, project: string, id: string, agent: string, ts = 10) {
  db.run('INSERT INTO sessions (id, project_id, agent_id, started_at, last_message_at) VALUES (?, ?, ?, ?, ?)', id, project, agent, ts, ts);
}
function message(db: Db, session: string, id: string, content: string, seq: number, ts: number) {
  db.run('INSERT INTO messages (id, session_id, role, content, ts, seq) VALUES (?, ?, ?, ?, ?, ?)', id, session, 'assistant', content, ts, seq);
}

test('Layout inbox: latest plain preview is bounded, ordered, and filtered by agent', async () => {
  const f = await fixture();
  try {
    session(f.aDb, f.a.id, 'lead', 'lead'); session(f.aDb, f.a.id, 'scout', 'scout'); session(f.aDb, f.a.id, 'empty', 'lead');
    message(f.aDb, 'lead', 'old', 'Old', 1, 100);
    message(f.aDb, 'lead', 'new', '# **New**\n[report](https://example.com) ' + 'x'.repeat(200), 2, 300);
    message(f.aDb, 'scout', 'scout-msg', 'Scout only', 1, 200);
    const listed = await f.request('sessions.list', { projectId: f.a.id }, 'sessions.listed');
    assert.equal(listed.projectId, f.a.id);
    assert.deepEqual(listed.sessions.map((s: { id: string }) => s.id), ['lead', 'scout', 'empty']);
    assert.equal(listed.sessions[0].lastMessage, 'New report ' + 'x'.repeat(109));
    assert.equal(listed.sessions[0].lastMessage.length, 120);
    assert.equal(listed.sessions[0].lastMessageAt, 300);
    assert.equal(listed.sessions[0].agentId, 'lead');
    assert.equal(listed.sessions[2].lastMessage, '');
    const filtered = await f.request('sessions.list', { projectId: f.a.id, agentId: 'scout' }, 'sessions.listed');
    assert.deepEqual(filtered.sessions.map((s: { id: string }) => s.id), ['scout']);
  } finally { f.cleanup(); }
});

test('Layout inbox: preview skips tool/system and blank rows for the latest user or assistant text', async () => {
  const f = await fixture();
  try {
    session(f.aDb, f.a.id, 'cancelled', 'lead'); session(f.aDb, f.a.id, 'user-last', 'lead'); session(f.aDb, f.a.id, 'tool-only', 'lead');
    const row = (s: string, id: string, role: string, content: string, seq: number, ts: number) =>
      f.aDb.run('INSERT INTO messages (id, session_id, role, content, ts, seq) VALUES (?, ?, ?, ?, ?, ?)', id, s, role, content, ts, seq);
    row('cancelled', 'c1', 'user', 'Find leads', 1, 100);
    row('cancelled', 'c2', 'assistant', 'Searching now', 2, 110);
    row('cancelled', 'c3', 'tool', '{"error":"CANCELLED"}', 3, 120);
    row('cancelled', 'c4', 'assistant', '   ', 4, 130);
    row('user-last', 'u1', 'assistant', 'Earlier reply', 1, 50);
    row('user-last', 'u2', 'user', 'Follow up?', 2, 60);
    row('user-last', 'u3', 'system', 'internal note', 3, 70);
    row('tool-only', 't1', 'tool', '{"error":"CANCELLED"}', 1, 40);
    const listed = await f.request('sessions.list', { projectId: f.a.id }, 'sessions.listed');
    const byId = Object.fromEntries(listed.sessions.map((s: { id: string; lastMessage: string; lastMessageAt: number }) => [s.id, s]));
    assert.equal(byId.cancelled.lastMessage, 'Searching now');
    assert.equal(byId.cancelled.lastMessageAt, 130, 'ordering still follows the newest row');
    assert.equal(byId['user-last'].lastMessage, 'Follow up?');
    assert.equal(byId['tool-only'].lastMessage, '');
  } finally { f.cleanup(); }
});

test('Layout inbox: listing another project never repoints active chat persistence', async () => {
  const f = await fixture();
  try {
    session(f.bDb, f.b.id, 'b-session', 'scout');
    const listed = await f.request('sessions.list', { projectId: f.b.id }, 'sessions.listed');
    assert.equal(listed.sessions[0].id, 'b-session');
    await f.request('chat.send', { sessionId: 'a-new', agentId: 'lead', content: 'hello' }, 'chat.done');
    assert.equal(f.aDb.query('SELECT id FROM sessions WHERE id = ?', 'a-new').length, 1);
    assert.equal(f.bDb.query('SELECT id FROM sessions WHERE id = ?', 'a-new').length, 0);
  } finally { f.cleanup(); }
});

test('Layout sessions: switching preserves message time and rejects another agent', async () => {
  const f = await fixture();
  try {
    session(f.aDb, f.a.id, 'lead-session', 'lead', 123);
    const mismatch = await f.request('sessions.switch', { sessionId: 'lead-session', agentId: 'scout' }, 'sessions.switched');
    assert.equal(mismatch.ok, false);
    const switched = await f.request('sessions.switch', { sessionId: 'lead-session', agentId: 'lead' }, 'sessions.switched');
    assert.equal(switched.ok, true); assert.equal(switched.agentId, 'lead');
    assert.equal(f.aDb.query<{ last_message_at: number }>('SELECT last_message_at FROM sessions')[0].last_message_at, 123);
  } finally { f.cleanup(); }
});

test('Layout sessions: first send creates correct agent and rejects cross-agent resync/send', async () => {
  const f = await fixture();
  try {
    await f.request('chat.send', { sessionId: 'scout-session', agentId: 'scout', content: 'start' }, 'chat.done');
    assert.equal(f.aDb.query<{ agent_id: string }>('SELECT agent_id FROM sessions')[0].agent_id, 'scout');
    const before = f.aDb.query('SELECT id FROM messages').length;
    const resync = await f.request('chat.resync', { sessionId: 'scout-session', agentId: 'lead' }, 'error');
    assert.match(resync.message, /does not belong/);
    const send = await f.request('chat.send', { sessionId: 'scout-session', agentId: 'lead', content: 'Wrong agent' }, 'error');
    assert.match(send.message, /does not belong/); assert.equal(f.aDb.query('SELECT id FROM messages').length, before);
  } finally { f.cleanup(); }
});

test('Session ownership: resync never creates and reports a session stored in another project', async () => {
  const f = await fixture();
  try {
    const unknown = await f.request('chat.resync', { sessionId: 'never-seen', agentId: 'lead' }, 'chat.history');
    assert.deepEqual(unknown.messages, []);
    assert.equal(f.aDb.query('SELECT id FROM sessions').length, 0, 'resync of an unknown id writes nothing');
    session(f.bDb, f.b.id, 'b-chat', 'lead');
    message(f.bDb, 'b-chat', 'b-msg', 'Lives in B', 1, 100);
    const elsewhere = await f.request('chat.resync', { sessionId: 'b-chat', agentId: 'lead' }, 'chat.history');
    assert.equal(elsewhere.ok, false);
    assert.equal(elsewhere.reason, 'SESSION_IN_OTHER_PROJECT');
    assert.equal(elsewhere.error.projectId, f.b.id);
    assert.deepEqual(elsewhere.messages, []);
    assert.equal(f.aDb.query('SELECT id FROM sessions WHERE id = ?', 'b-chat').length, 0, 'no empty copy in the active project');
    const wrongProject = await f.request('chat.resync', { sessionId: 'x', agentId: 'lead', projectId: f.b.id }, 'chat.history');
    assert.equal(wrongProject.reason, 'PROJECT_NOT_ACTIVE');
    assert.equal(wrongProject.error.projectId, f.a.id);
  } finally { f.cleanup(); }
});

test('Session ownership: send to a session of another project is refused, not forked', async () => {
  const f = await fixture();
  try {
    session(f.bDb, f.b.id, 'b-chat', 'lead');
    message(f.bDb, 'b-chat', 'b-msg', 'Lives in B', 1, 100);
    const done = await f.request('chat.send', { sessionId: 'b-chat', agentId: 'lead', content: 'continue' }, 'chat.done');
    assert.equal(done.status, 'failed');
    assert.equal(done.error.code, 'SESSION_IN_OTHER_PROJECT');
    assert.equal(done.error.projectId, f.b.id);
    assert.equal(done.projectId, undefined, 'owner project rides inside error only');
    assert.equal(f.aDb.query('SELECT id FROM sessions WHERE id = ?', 'b-chat').length, 0);
    assert.equal(f.aDb.query('SELECT id FROM messages').length, 0);
    assert.equal(f.bDb.query('SELECT id FROM messages').length, 1, 'the owning project is untouched');
    const notActive = await f.request('chat.send', { sessionId: 'fresh', agentId: 'lead', projectId: f.b.id, content: 'hi' }, 'chat.done');
    assert.equal(notActive.error.code, 'PROJECT_NOT_ACTIVE');
    assert.equal(f.aDb.query('SELECT id FROM sessions').length, 0);
  } finally { f.cleanup(); }
});

test('Session ownership: switching to a project without chats creates no empty session', async () => {
  const f = await fixture();
  try {
    const switched = await f.request('projects.switch', { projectId: f.b.id }, 'projects.switched');
    assert.equal(switched.ok, true);
    assert.ok(switched.sessionId);
    assert.equal(f.bDb.query('SELECT id FROM sessions').length, 0);
  } finally { f.cleanup(); }
});

test('Layout sessions: new session stays in active project and echoes agent identity', async () => {
  const f = await fixture();
  try {
    const created = await f.request('sessions.create', { agentId: 'scout' }, 'sessions.created');
    assert.equal(created.ok, true); assert.equal(created.projectId, f.a.id); assert.equal(created.agentId, 'scout');
    assert.equal(f.aDb.query<{ agent_id: string }>('SELECT agent_id FROM sessions')[0].agent_id, 'scout');
    const invalid = await f.request('sessions.create', { projectId: 'unregistered' }, 'sessions.created');
    assert.equal(invalid.ok, false);
  } finally { f.cleanup(); }
});


test('Layout approvals: only verified conversation context is included in the request', async () => {
  const f = await fixture();
  try {
    session(f.aDb, f.a.id, 'scout-session', 'scout');
    const request = await f.approval({ approvalId: 'known', agentId: 'scout', sessionId: 'scout-session' });
    assert.equal(request.agentId, 'scout');
    assert.equal(request.sessionId, 'scout-session');
    assert.equal(request.projectId, f.a.id);
    const legacy = await f.approval({ approvalId: 'legacy' });
    assert.equal(legacy.agentId, undefined);
    assert.equal(legacy.sessionId, undefined);
    const mismatch = await f.approval({ approvalId: 'mismatch', agentId: 'lead', sessionId: 'scout-session' });
    assert.equal(mismatch.sessionId, undefined);
  } finally { f.cleanup(); }
});

test('Session ownership: pruning removes only old empty sessions', async () => {
  const { pruneEmptySessions } = await import('../../src/projects/sessions.ts');
  const f = await fixture();
  try {
    session(f.aDb, f.a.id, 'old-empty', 'lead', 10);
    session(f.aDb, f.a.id, 'old-with-message', 'lead', 10);
    message(f.aDb, 'old-with-message', 'm1', 'keep me', 1, 20);
    session(f.aDb, f.a.id, 'new-empty', 'lead', Date.now());
    assert.equal(pruneEmptySessions(f.aDb, Date.now() - 60_000), 1);
    assert.deepEqual(f.aDb.query<{ id: string }>('SELECT id FROM sessions ORDER BY id').map((r) => r.id), ['new-empty', 'old-with-message']);
  } finally { f.cleanup(); }
});

test('Duplicate sends: a repeated clientMessageId never starts a second turn', async () => {
  const f = await fixture();
  try {
    const first = await f.request('chat.send', { sessionId: 'dup', agentId: 'lead', content: 'submit the form', clientMessageId: 'c-1' }, 'chat.done');
    assert.notEqual(first.status, 'duplicate');
    const userRows = () => f.aDb.query<{ id: string }>("SELECT id FROM messages WHERE session_id = 'dup' AND role = 'user'");
    assert.equal(userRows().length, 1);
    const turns = f.aDb.query('SELECT id FROM messages').length;
    const repeat = await f.request('chat.send', { sessionId: 'dup', agentId: 'lead', content: 'submit the form', clientMessageId: 'c-1' }, 'chat.done');
    assert.equal(repeat.status, 'duplicate');
    assert.equal(repeat.messageId, userRows()[0].id);
    assert.equal(repeat.clientMessageId, 'c-1');
    assert.equal(f.aDb.query('SELECT id FROM messages').length, turns, 'no new user row and no second answer');
    // The same text with a new id is a new message (an explicit resend or retry).
    const again = await f.request('chat.send', { sessionId: 'dup', agentId: 'lead', content: 'submit the form', clientMessageId: 'c-2' }, 'chat.done');
    assert.notEqual(again.status, 'duplicate');
    assert.equal(userRows().length, 2);
    // Without an id (older clients) nothing is deduplicated.
    await f.request('chat.send', { sessionId: 'dup', agentId: 'lead', content: 'no id' }, 'chat.done');
    await f.request('chat.send', { sessionId: 'dup', agentId: 'lead', content: 'no id' }, 'chat.done');
    assert.equal(userRows().length, 4);
  } finally { f.cleanup(); }
});

test('Duplicate sends: the stored id survives a reconnect or restart', async () => {
  const f = await fixture();
  try {
    session(f.aDb, f.a.id, 'stored', 'lead');
    f.aDb.run("INSERT INTO messages (id, session_id, role, content, ts, seq, client_message_id) VALUES ('u1', 'stored', 'user', 'hi', 1, 1, 'c-9')");
    const repeat = await f.request('chat.send', { sessionId: 'stored', agentId: 'lead', content: 'hi', clientMessageId: 'c-9' }, 'chat.done');
    assert.equal(repeat.status, 'duplicate');
    assert.equal(repeat.messageId, 'u1');
    assert.equal(f.aDb.query("SELECT id FROM messages WHERE session_id = 'stored'").length, 1);
  } finally { f.cleanup(); }
});
