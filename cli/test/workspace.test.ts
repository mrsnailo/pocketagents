import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockGateway, harness } from './helpers.ts';

async function setup() {
  const gw = await new MockGateway().start();
  const h = harness(gw);
  return { gw, h, done: () => { gw.stop(); h.cleanup(); } };
}

test('skill list, show, add, attach, detach, enable, rm', async () => {
  const { gw, h, done } = await setup();
  try {
    assert.match((await h.pa(['skill', 'list'])).stdout, /summarize/);
    assert.equal((await h.pa(['skill', 'show', 'summarize'])).code, 0);
    const add = await h.pa(['skill', 'add', 'https://github.com/x/skills', '--agent', 'Writer']);
    assert.equal(add.code, 0, add.stderr);
    assert.deepEqual(gw.sent('skills.install')[0].payload.agentIds, ['ag-2']);
    assert.deepEqual(gw.sent('skills.install')[0].payload.names, ['triage']);
    const dir = mkdtempSync(join(tmpdir(), 'skill-'));
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: triage\ndescription: x\n---\nBody');
    assert.equal((await h.pa(['skill', 'add', '--file', join(dir, 'SKILL.md')])).code, 0);
    assert.match(gw.sent('skills.resolve')[1].payload.content, /name: triage/);
    assert.equal(gw.sent('skills.resolve')[1].payload.url, undefined);
    assert.equal((await h.pa(['skill', 'add'])).code, 1);
    assert.equal((await h.pa(['skill', 'attach', 'summarize', 'Research Scout'])).code, 0);
    assert.deepEqual(gw.sent('skills.attach')[0].payload, { agentId: 'ag-1', skillId: 'sk-1' });
    assert.equal((await h.pa(['skill', 'detach', 'summarize', 'Research Scout'])).code, 0);
    assert.equal((await h.pa(['skill', 'disable', 'summarize'])).code, 0);
    assert.equal(gw.sent('skills.setEnabled')[0].payload.enabled, false);
    assert.equal((await h.pa(['skill', 'rm', 'summarize'])).code, 1);
    assert.equal((await h.pa(['skill', 'rm', 'summarize', '-y'])).code, 0);
  } finally { done(); }
});

test('mcp list, add (https only, tested first), attach, detach, test, rm', async () => {
  const { gw, h, done } = await setup();
  try {
    assert.match((await h.pa(['mcp', 'list'])).stdout, /web-search/);
    assert.equal((await h.pa(['mcp', 'add', 'http://insecure.example/mcp'])).code, 2);
    const add = await h.pa(['mcp', 'add', 'https://mcp.example.com/mcp', '--name', 'Example']);
    assert.equal(add.code, 0, add.stderr);
    const up = gw.sent('mcp.upsert')[0].payload;
    assert.deepEqual(up.allowedTools, ['lookup']);
    assert.equal(up.command, undefined, 'never sends a command');
    assert.equal((await h.pa(['mcp', 'attach', 'web-search', 'Writer', '--tools', 'web_search'])).code, 0);
    assert.deepEqual(gw.sent('mcp.attach')[0].payload.tools, ['web_search']);
    assert.equal((await h.pa(['mcp', 'detach', 'web-search', 'Writer'])).code, 0);
    assert.equal((await h.pa(['mcp', 'test', 'web-search'])).code, 0);
    assert.equal((await h.pa(['mcp', 'rm', 'git', '--yes'])).code, 0);
  } finally { done(); }
});

test('budget list, set and rm', async () => {
  const { gw, h, done } = await setup();
  try {
    const set = await h.pa(['budget', 'set', 'agent', 'Research Scout', 'cost_day', '0.5']);
    assert.equal(set.code, 0, set.stderr);
    // USD in, micro-USD on the wire (the app's unit for cost_day).
    assert.deepEqual(gw.sent('budgets.set')[0].payload, { scope: 'agent', scopeId: 'ag-1', kind: 'cost_day', limit: 500000 });
    assert.match((await h.pa(['budget', 'list'])).stdout, /Research Scout\s+cost_day\s+\$0\.50/);
    assert.equal((await h.pa(['budget', 'set', 'agent', 'Writer', 'tokens_turn', '1.5'])).code, 2);
    assert.equal((await h.pa(['budget', 'set', 'agent', 'Research Scout', 'cost_day', '-1'])).code, 2);
    assert.equal((await h.pa(['budget', 'set', 'agent', 'Research Scout', 'dollars', '1'])).code, 2);
    assert.equal((await h.pa(['budget', 'rm', 'agent', 'Research Scout', 'cost_day'])).code, 0);
    assert.equal(gw.sent('budgets.set')[1].payload.limit, null);
    // Orphaned budget of a deleted agent: rm accepts the raw id, set does not.
    gw.state.budgets.push({ scope: 'agent', scopeId: 'agent-gone', kind: 'cost_day', limitValue: 1, updatedAt: 1 });
    assert.equal((await h.pa(['budget', 'set', 'agent', 'agent-gone', 'cost_day', '2'])).code, 2);
    assert.equal((await h.pa(['budget', 'rm', 'agent', 'agent-gone', 'cost_day'])).code, 0);
    assert.equal(gw.sent('budgets.set').at(-1)!.payload.scopeId, 'agent-gone');
  } finally { done(); }
});

test('schedule add, list, pause, rm; never pre-authorizes', async () => {
  const { gw, h, done } = await setup();
  try {
    // R4: a schedule carries its task; without --prompt nothing is sent.
    assert.notEqual((await h.pa(['schedule', 'add', 'Writer', '--cron', '0 9 * * *'])).code, 0);
    assert.equal(gw.sent('schedule.update').length, 0);
    const add = await h.pa(['schedule', 'add', 'Writer', '--cron', '0 9 * * *', '--prompt', 'Brief me', '--title', 'Morning', '--silent']);
    assert.equal(add.code, 0, add.stderr);
    const sched = gw.sent('schedule.update')[0].payload.schedule;
    assert.equal(sched.wakePolicy, 'wake_and_ask');
    assert.equal(sched.prompt, 'Brief me');
    assert.equal(sched.title, 'Morning');
    assert.equal(sched.notify, false);
    const runs = await h.pa(['schedule', 'runs', sched.id]);
    assert.equal(runs.code, 0, runs.stderr);
    assert.match(runs.stdout, /completed\s+Kotlin 2\.1 is out\./);
    assert.equal(gw.sent('schedule.runs')[0].payload.scheduleId, sched.id);
    assert.equal(sched.agentId, 'ag-2');
    assert.match((await h.pa(['schedule', 'list'])).stdout, /Writer\s+0 9 \* \* \*/);
    assert.equal((await h.pa(['schedule', 'pause', sched.id])).code, 0);
    assert.equal(gw.sent('schedule.update')[1].payload.action, 'pause');
    assert.equal((await h.pa(['schedule', 'add', 'Writer', '--cron', '* * * * *', '--wake', 'scoped_preauth'])).code, 2);
    assert.equal((await h.pa(['schedule', 'add', 'Writer'])).code, 1);
    assert.equal((await h.pa(['schedule', 'rm', sched.id, '--yes'])).code, 0);
  } finally { done(); }
});

test('browser hosts, http allow/deny, spaces, clear-data', async () => {
  const { gw, h, done } = await setup();
  try {
    assert.equal((await h.pa(['browser', 'http', 'allow', 'intranet.local'])).code, 0);
    assert.deepEqual(gw.state.httpHosts, ['intranet.local']);
    assert.match((await h.pa(['browser', 'hosts'])).stdout, /intranet\.local/);
    assert.equal((await h.pa(['browser', 'http', 'deny', 'intranet.local'])).code, 0);
    assert.deepEqual(gw.state.httpHosts, []);
    assert.equal((await h.pa(['browser', 'http', 'allow', 'bad host!'])).code, 2);
    assert.match((await h.pa(['browser', 'spaces'])).stdout, /owner/);
    assert.equal((await h.pa(['browser', 'clear-data'])).code, 1);
    assert.equal((await h.pa(['browser', 'clear-data', '--yes'])).code, 0);
  } finally { done(); }
});

test('memory add, list, search, rm', async () => {
  const { gw, h, done } = await setup();
  try {
    const add = await h.pa(['memory', 'add', 'Deploy window', '--body', 'Fridays are frozen', '--tags', 'ops', '--json']);
    assert.equal(add.code, 0, add.stderr);
    assert.deepEqual(gw.sent('notes.upsert')[0].payload, { title: 'Deploy window', body: 'Fridays are frozen', tags: ['ops'], source: 'user' });
    assert.match((await h.pa(['memory', 'search', 'frozen'])).stdout, /Deploy window/);
    assert.match((await h.pa(['memory', 'list'])).stdout, /Deploy window/);
    assert.equal((await h.pa(['memory', 'rm', add.json.id])).code, 0);
    assert.equal((await h.pa(['memory', 'rm', 'n-404'])).code, 2);
    assert.equal((await h.pa(['memory', 'add', 'empty'])).code, 1);
  } finally { done(); }
});

test('usage summary, filters and csv', async () => {
  const { gw, h, done } = await setup();
  try {
    const r = await h.pa(['usage', '--range', '30d', '--by', 'model', '--agent', 'Writer']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /30d: 3 turns · 4 calls · 150 tokens/);
    assert.deepEqual(gw.sent('usage.query')[0].payload, { range: '30d', groupBy: 'model', filter: { agentId: 'ag-2' } });
    const c = await h.pa(['usage', '--csv']);
    assert.match(c.stdout, /^bucket,turns,calls,inputTokens,outputTokens,costUsd\nag-1,3,4,100,50,0.0123/);
    assert.equal((await h.pa(['usage', '--range', '1y'])).code, 2);
  } finally { done(); }
});

test('session trace shows model and tool rows', async () => {
  const { gw, h, done } = await setup();
  try {
    const r = await h.pa(['session', 'trace', 'sess-old', '--turn', 't1', '--limit', '20']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /openrouter\/x/);
    assert.match(r.stdout, /900\/20 \(800 cached\)/);
    assert.match(r.stdout, /→ web_search/);
    assert.match(r.stdout, /TIMEOUT/);
    assert.deepEqual(gw.sent('trace.query')[0].payload, { sessionId: 'sess-old', turnId: 't1', limit: 20 });
  } finally { done(); }
});

test('session list and new', async () => {
  const { gw, h, done } = await setup();
  try {
    assert.match((await h.pa(['session', 'list', '--agent', 'Research Scout'])).stdout, /sess-old/);
    assert.equal((await h.pa(['session', 'new', 'Writer'])).code, 0);
    assert.equal(gw.sent('sessions.create')[0].payload.agentId, 'ag-2');
  } finally { done(); }
});
