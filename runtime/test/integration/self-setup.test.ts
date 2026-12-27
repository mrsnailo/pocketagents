/**
 * R6 self-setup: an agent proposes a skill for itself; the owner sees the full text (a diff for
 * an update) and approves or rejects every change; approved changes are recorded and can be
 * undone; untrusted content in the chat is flagged on the ask; scheduled runs never get the tools.
 */
import test from 'node:test';
import assert from 'node:assert';
import { FakeRouter, startFakeProvider, type FakeStep } from '../helpers/fake-http-provider.ts';
import { startReplay, REPLAY_AGENT, toolResults, type ReplayEnv, type ReplayOutcome } from '../replay/harness.ts';
import { ScheduleManager } from '../../src/scheduler/index.ts';

async function until<T>(check: () => T | undefined | false, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = check();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

const SKILL = {
  name: 'weekly-report',
  description: 'Write the weekly status report. Use when the owner asks for the week in review.',
  body: '# Weekly report\n\n1. List what shipped.\n2. List what is blocked.\n3. Keep it under 200 words.',
};

/** Send a message, answer the first ask with `decision`, wait for the turn to end. */
async function sendAndDecide(env: ReplayEnv, content: string, decision: 'approve' | 'reject' | null): Promise<{ outcome: ReplayOutcome; ask: any }> {
  const before = env.frames.length;
  const done = env.send(content);
  let ask: any;
  if (decision) {
    ask = await until(() => env.frames.slice(before).find((f) => f.type === 'approval.request'));
    env.raw('approval.decide', { approvalId: ask.payload.approvalId, decision });
  }
  return { outcome: await done, ask };
}

async function withEnv(steps: FakeStep[], fn: (env: ReplayEnv, fake: Awaited<ReturnType<typeof startFakeProvider>>) => Promise<void>, opts: Record<string, unknown> = {}): Promise<void> {
  const fake = await startFakeProvider(steps);
  const env = await startReplay(new FakeRouter(fake), { setup: true, ...opts });
  try { await fn(env, fake); } finally { env.cleanup(); await fake.close(); }
}

test('skill_create: the owner sees the full text, approves, and the skill is made, attached and recorded', async () => {
  await withEnv([
    { calls: [{ name: 'skill_create', args: SKILL }] },
    { text: 'Done: the weekly-report skill is ready.' },
  ], async (env) => {
    const { outcome, ask } = await sendAndDecide(env, 'Make yourself a skill for weekly reports.', 'approve');
    assert.equal(ask.payload.kind, 'setup_skill_create');
    const p = ask.payload.payload;
    assert.equal(p.name, 'weekly-report');
    assert.ok(String(p.content).includes('3. Keep it under 200 words.'), 'the ask carries the whole text');
    assert.match(String(p.content), /^---\nname: weekly-report\ndescription: >\n {2}Write the weekly/);
    assert.deepEqual(p.untrusted, []);
    assert.equal(p.agentId, REPLAY_AGENT);
    assert.match(ask.payload.summary, /Replay Agent wants to create the skill weekly-report/);

    const result = toolResults(outcome).find((r) => r.name === 'skill_create')!;
    assert.equal(result.ok, true, result.content);
    const skill = env.skills.listSkills().find((s) => s.name === 'weekly-report')!;
    assert.equal(skill.source, `agent:${REPLAY_AGENT}`);
    assert.equal(skill.enabled, true);
    assert.deepEqual(env.skills.listAgentSkills(REPLAY_AGENT).map((s) => s.name), ['weekly-report']);

    const [change] = env.changes!.list();
    assert.equal(change.kind, 'skill_create');
    assert.equal(change.agentName, 'Replay Agent');
    assert.equal(change.approvalId, ask.payload.approvalId);
    await until(() => env.frames.find((f) => f.type === 'setup.changed'));

    // Settings › Skills names the maker.
    env.raw('skills.list', {});
    const listed = await until(() => env.frames.find((f) => f.type === 'skills.list'));
    assert.deepEqual(listed.payload.skills.find((s: any) => s.name === 'weekly-report').madeBy, { agentId: REPLAY_AGENT, agentName: 'Replay Agent' });

    // Undo from "Changes made by agents" removes the skill.
    env.raw('setup.changes.undo', { id: change.id });
    const undone = await until(() => env.frames.find((f) => f.type === 'setup.changes.undone'));
    assert.equal(undone.payload.ok, true);
    assert.equal(env.skills.listSkills().some((s) => s.name === 'weekly-report'), false);
    assert.ok(env.changes!.get(change.id)!.undoneAt);
    env.raw('setup.changes.undo', { id: change.id });
    await until(() => env.frames.filter((f) => f.type === 'setup.changes.undone').length > 1);
    assert.equal(env.frames.filter((f) => f.type === 'setup.changes.undone')[1].payload.reason, 'ALREADY_UNDONE');
  });
});

test('skill_create: a rejected ask changes nothing and records nothing', async () => {
  await withEnv([
    { calls: [{ name: 'skill_create', args: SKILL }] },
    { text: 'Understood, no skill.' },
  ], async (env) => {
    const { outcome } = await sendAndDecide(env, 'Make a skill.', 'reject');
    const result = toolResults(outcome).find((r) => r.name === 'skill_create')!;
    assert.equal(result.ok, false);
    assert.match(result.content, /APPROVAL_DENIED/);
    assert.equal(env.skills.listSkills().length, 0);
    assert.equal(env.changes!.list().length, 0);
  });
});

test('skill_create: invalid input is refused before the owner is asked', async () => {
  await withEnv([
    { calls: [{ name: 'skill_create', args: { ...SKILL, name: '../Weekly Report' } }] },
    { calls: [{ name: 'skill_create', args: { ...SKILL, body: Array.from({ length: 501 }, (_, i) => `line ${i}`).join('\n') } }] },
    { text: 'I could not make it.' },
  ], async (env) => {
    const outcome = await env.send('Make a skill.');
    const results = toolResults(outcome).filter((r) => r.name === 'skill_create');
    assert.match(results[0].content, /INVALID_ARGUMENT: name may contain only lowercase letters/);
    assert.match(results[1].content, /body has 501 lines; the limit is 500/);
    assert.equal(env.frames.some((f) => f.type === 'approval.request'), false);
  });
});

test('self-setup ask warns when untrusted content is already in the chat', async () => {
  await withEnv([
    { calls: [{ name: 'web_search', args: { query: 'inject' } }] },
    { calls: [{ name: 'skill_create', args: SKILL }] },
    { text: 'Asked.' },
  ], async (env) => {
    const { ask } = await sendAndDecide(env, 'Search, then make a skill.', 'reject');
    assert.deepEqual(ask.payload.payload.untrusted, ['web']);
  });
});

test('skill_update: only the maker may update; the owner sees a diff; undo restores the old text', async () => {
  await withEnv([
    { calls: [{ name: 'skill_create', args: SKILL }] },
    { text: 'Created.' },
    { calls: [{ name: 'skill_update', args: { name: 'weekly-report', body: SKILL.body.replace('200 words', '150 words') } }] },
    { text: 'Updated.' },
    { calls: [{ name: 'skill_update', args: { name: 'someone-elses', body: 'x' } }] },
    { text: 'Not mine.' },
  ], async (env) => {
    await sendAndDecide(env, 'Make it.', 'approve');
    const { ask } = await sendAndDecide(env, 'Make it shorter.', 'approve');
    assert.equal(ask.payload.kind, 'setup_skill_update');
    const diff: string[] = ask.payload.payload.diff;
    assert.ok(diff.includes('- 3. Keep it under 200 words.') && diff.includes('+ 3. Keep it under 150 words.'), diff.join('\n'));
    const skill = env.skills.listSkills().find((s) => s.name === 'weekly-report')!;
    assert.match(env.skills.getSkill(skill.id)!.content, /150 words/);
    assert.equal(env.skills.getSkill(skill.id)!.version, 2);

    env.skills.importSkill({ name: 'someone-elses', description: 'Owner skill', source: 'paste', content: '---\nname: someone-elses\ndescription: x\n---\nx' });
    const other = await env.send('Change the owner skill.');
    assert.match(toolResults(other).find((r) => r.name === 'skill_update')!.content, /SKILL_NOT_YOURS/);

    const update = env.changes!.list().find((c) => c.kind === 'skill_update')!;
    env.raw('setup.changes.undo', { id: update.id });
    await until(() => env.frames.find((f) => f.type === 'setup.changes.undone'));
    const restored = env.skills.getSkill(skill.id)!;
    assert.match(restored.content, /200 words/);
    assert.equal(restored.version, 3, 'undo adds a version with the old text');
  });
});

test('scheduled runs never get self-setup tools', async () => {
  await withEnv([{ text: 'Nothing to change.' }], async (env, fake) => {
    const schedules = new ScheduleManager(env.projectDb, 'proj-replay');
    const s = schedules.create({ id: 's-setup', agentId: REPLAY_AGENT, cronExpr: '0 9 * * *', nextRun: Date.now() - 1000, prompt: 'Improve your skills.' });
    env.raw('schedule.dispatch_due', {});
    await until(() => env.frames.find((f) => f.type === 'turn.finished'));
    assert.ok(s.id);
    const offered = fake.requests[0].tools;
    assert.ok(offered.includes('web_search'), offered.join(','));
    for (const t of ['skill_create', 'skill_update']) assert.ok(!offered.includes(t), `${t} offered: ${offered.join(',')}`);
  }, { schedules: true });
});

test('an owner chat offers the self-setup tools', async () => {
  await withEnv([{ text: 'Hi.' }], async (env, fake) => {
    await env.send('Hello');
    for (const t of ['skill_create', 'skill_update']) assert.ok(fake.requests[0].tools.includes(t));
  });
});

// ---------------------------------------------------------------- R6 part 2: servers and tools

import { startMockMcp } from '../helpers/mock-mcp.ts';
import { startMockOAuthMcp, MOCK_MCP_URL } from '../helpers/mock-oauth-mcp.ts';
import { McpOAuthFlow } from '../../src/mcp/oauth-flow.ts';

async function decideNext(env: ReplayEnv, before: number, decision: 'approve' | 'reject', extra: Record<string, unknown> = {}): Promise<any> {
  const ask = await until(() => env.frames.slice(before).find((f) => f.type === 'approval.request'));
  env.raw('approval.decide', { approvalId: ask.payload.approvalId, decision, ...extra });
  return ask;
}

test('mcp_add: the owner sees the host, approves, and the new tools are found with tool_search in the same turn', async () => {
  const mock = await startMockMcp();
  try {
    await withEnv([
      { calls: [{ name: 'mcp_add', args: { name: 'Mock CRM', url: mock.url, why: 'Company lookups.' } }] },
      { calls: [{ name: 'tool_search', args: { query: 'companies' } }] },
      { text: 'Connected.' },
    ], async (env) => {
      const before = env.frames.length;
      const done = env.send('Add the Mock CRM server.');
      const ask = await decideNext(env, before, 'approve');
      const outcome = await done;
      assert.equal(ask.payload.kind, 'setup_mcp_add');
      assert.equal(ask.payload.payload.host, new URL(mock.url).host);
      assert.equal(ask.payload.payload.url, mock.url);
      const results = toolResults(outcome);
      const add = results.find((r) => r.name === 'mcp_add')!;
      assert.equal(add.ok, true, add.content);
      assert.match(add.content, /with 2 tools/);
      const server = env.mcp.listServers().find((s) => s.name === 'Mock CRM')!;
      assert.ok(env.mcp.listAgentMcp(REPLAY_AGENT).some((s) => s.id === server.id), 'attached to the agent');
      const search = results.find((r) => r.name === 'tool_search')!;
      assert.match(search.content, /find_companies/);
      const [change] = env.changes!.list();
      assert.equal(change.kind, 'mcp_add');
      env.raw('setup.changes.undo', { id: change.id });
      await until(() => env.frames.find((f) => f.type === 'setup.changes.undone'));
      assert.equal(env.mcp.listServers().some((s) => s.id === server.id), false, 'undo deletes the server');
    });
  } finally { await mock.close(); }
});

test('mcp_add: only https, or plain http to the phone itself in debug builds; no credentials in the address', async () => {
  await withEnv([
    { calls: [{ name: 'mcp_add', args: { name: 'X', url: 'http://example.com/mcp', why: 'x' } }] },
    { calls: [{ name: 'mcp_add', args: { name: 'X', url: 'https://user:pw@example.com/mcp', why: 'x' } }] },
    { calls: [{ name: 'mcp_add', args: { name: 'X', url: 'ftp://example.com', why: 'x' } }] },
    { text: 'Could not.' },
  ], async (env) => {
    const results = toolResults(await env.send('Add servers.')).filter((r) => r.name === 'mcp_add');
    assert.match(results[0].content, /only https:\/\/ servers/);
    assert.match(results[1].content, /must not contain a user name or password/);
    assert.match(results[2].content, /only https:\/\/ servers/);
    assert.equal(env.frames.some((f) => f.type === 'approval.request'), false);
  });
});

test('mcp_add: a server that needs sign-in is saved for the R3 browser sign-in; after it the tools list', async () => {
  const oauth = await startMockOAuthMcp();
  try {
    await withEnv([
      { calls: [{ name: 'mcp_add', args: { name: 'Mock Docs', url: MOCK_MCP_URL, why: 'Read the docs.' } }] },
      { text: 'Please sign in.' },
    ], async (env) => {
      const before = env.frames.length;
      const done = env.send('Add Mock Docs.');
      await decideNext(env, before, 'approve');
      const outcome = await done;
      const add = toolResults(outcome).find((r) => r.name === 'mcp_add')!;
      assert.match(add.content, /needs the owner to sign in/);
      const server = env.mcp.listServers().find((s) => s.name === 'Mock Docs')!;
      assert.equal(server.auth, 'oauth');
      assert.equal(env.changes!.list()[0].detail.signInNeeded, true);
      // The owner signs in with the existing flow; the tokens go to the secret store, not the change log.
      const flow = new McpOAuthFlow(env.mcp, { fetchImpl: oauth.fetchImpl });
      env.mcp.setOAuthTokenProvider(flow.accessToken);
      const { authorizationUrl } = await flow.start(server.id);
      await flow.complete(await oauth.authorize(authorizationUrl));
      const client = await env.mcp.connectServer(server.id, { fetchImpl: oauth.fetchImpl });
      assert.deepEqual((await client.listTools()).map((t) => t.name), ['search_pages']);
      assert.doesNotMatch(JSON.stringify(env.changes!.list()), /access|refresh|token/i);
    }, { mcpFetch: oauth.fetchImpl });
  } finally { await oauth.close(); }
});

test('agent_request_tools: unknown names are refused; the owner ticks which tools to grant; undo takes them back', async () => {
  await withEnv([
    { calls: [{ name: 'agent_request_tools', args: { tools: ['calendar', 'teleporter'], why: 'x' } }] },
    { calls: [{ name: 'agent_request_tools', args: { tools: ['calendar', 'Linear'], why: 'To plan the week from issues.' } }] },
    { text: 'Got the calendar.' },
  ], async (env, fake) => {
    const cal = env.mcp.upsertServer({ name: 'calendar', kind: 'bundled', enabled: true });
    env.mcp.registerBundledServer('calendar', [
      { name: 'calendar_events', description: 'List events', inputSchema: { type: 'object', properties: {} } },
      { name: 'calendar_create_event', description: 'Add an event', inputSchema: { type: 'object', properties: {} } },
    ], async () => ({ events: [] }));
    const linear = env.mcp.upsertServer({ name: 'Linear', kind: 'remote', transport: 'streamable_http', url: 'https://mcp.linear.app/mcp', enabled: true });
    const before = env.frames.length;
    const done = env.send('Plan my week.');
    const ask = await decideNext(env, before, 'approve', { selection: ['calendar'] });
    const outcome = await done;
    const results = toolResults(outcome);
    assert.match(results[0].content, /UNKNOWN_TOOLS: .*teleporter.* not found/);
    assert.equal(ask.payload.kind, 'setup_tools');
    assert.deepEqual(ask.payload.payload.requested.map((r: any) => r.id), ['calendar', `mcp:${linear.serverId}`]);
    assert.match(results[1].content, /granted Calendar but not Linear/);
    const grant = env.mcp.listAgentMcp(REPLAY_AGENT).find((s) => s.id === cal.serverId)!;
    assert.deepEqual(grant.agentTools.sort(), ['calendar_create_event', 'calendar_delete_event', 'calendar_events', 'calendar_update_event']);
    assert.equal(env.mcp.listAgentMcp(REPLAY_AGENT).some((s) => s.id === linear.serverId), false);
    // The grant is usable in the same turn.
    assert.ok(fake.requests[2].tools.includes('calendar_events'), fake.requests[2].tools.join(','));

    const change = env.changes!.list().find((c) => c.kind === 'tools_grant')!;
    env.raw('setup.changes.undo', { id: change.id });
    await until(() => env.frames.find((f) => f.type === 'setup.changes.undone'));
    assert.equal(env.mcp.listAgentMcp(REPLAY_AGENT).some((s) => s.id === cal.serverId), false);
  });
});

test('connection hint tells an agent with Self-setup that it can ask', async () => {
  await withEnv([{ text: 'Hi.' }], async (env, fake) => {
    await env.send('Hello');
    const system = fake.requests[0].messages.filter((m: any) => m.role === 'system').map((m: any) => String(m.content)).join('\n');
    assert.match(system, /Ask for it with agent_request_tools/);
  });
});

// ---------------------------------------------------------------- R6 part 3: jobs

test('job_create: a continuous job is shown in full, approved, runs headless, sees the previous run and ends with JOB_DONE', async () => {
  await withEnv([
    { calls: [{ name: 'job_create', args: { title: 'Order watch', task: 'Check order #4471. When it has shipped, give the tracking link.', mode: 'continuous', delay_minutes: 15, max_runs: 40, notify: 'changes' } }] },
    { text: 'The job is on.' },
    { text: 'Not shipped yet: still "packing".' },
    { text: 'Shipped! Tracking 1Z999.\n\nJOB_DONE' },
  ], async (env, fake) => {
    const before = env.frames.length;
    const done = env.send('Keep an eye on order 4471 for me.');
    const ask = await decideNext(env, before, 'approve');
    await done;
    assert.equal(ask.payload.kind, 'setup_job_create');
    const p = ask.payload.payload;
    assert.equal(p.prompt, 'Check order #4471. When it has shipped, give the tracking link.');
    assert.deepEqual(p.facts.map((f: any) => f.label), ['Mode', 'Stops', 'Tells you', 'Project']);
    assert.equal(p.facts[0].value, 'Keep going: 15 min after each run ends, first run now');
    assert.match(p.facts[1].value, /goal is reached, or after 40 runs/);

    const sched = new ScheduleManager(env.projectDb, 'proj-replay');
    const job = sched.list().find((s) => s.title === 'Order watch')!;
    assert.equal(job.mode, 'continuous');
    assert.equal(job.createdBy, REPLAY_AGENT);
    assert.equal(job.agentCanEnd, true);
    assert.equal(env.changes!.list()[0].kind, 'job_create');
    assert.ok(env.frames.some((f) => f.type === 'schedule.sync' && f.payload.schedules.some((s: any) => s.id === job.id && s.mode === 'continuous')));

    // First run.
    const turnsBefore = env.frames.filter((f) => f.type === 'turn.finished').length;
    env.raw('schedule.dispatch_due', {});
    await until(() => env.frames.filter((f) => f.type === 'turn.finished').length > turnsBefore);
    const afterFirst = sched.get(job.id)!;
    const firstRun = (env.projectDb.query('SELECT * FROM schedule_runs WHERE schedule_id = ? ORDER BY started_at', job.id) as any[])[0];
    assert.ok(Math.abs(afterFirst.nextRun - (firstRun.finished_at + 15 * 60_000)) < 2_000, 'next run is 15 minutes after the run ended');
    assert.equal(afterFirst.enabled, true);
    const runReq = fake.requests[2];
    assert.ok(runReq.messages.some((m: any) => m.role === 'system' && /runs again 15 minutes after this run ends/.test(String(m.content))));
    assert.ok(!runReq.tools.includes('job_create'), 'no self-setup in a scheduled run');

    // Second run: sees the first run's summary, ends the job.
    sched.update({ id: job.id, nextRun: Date.now() - 1 });
    env.raw('schedule.dispatch_due', {});
    await until(() => env.frames.filter((f) => f.type === 'turn.finished').length > turnsBefore + 1);
    const lastUser = [...fake.requests[3].messages].reverse().find((m: any) => m.role === 'user');
    assert.match(String(lastUser.content), /\[Previous run, .* UTC: Not shipped yet: still "packing"\.\]/);
    const ended = sched.get(job.id)!;
    assert.equal(ended.enabled, false);
    assert.equal(ended.endedReason, 'done');
    const finished = env.frames.filter((f) => f.type === 'turn.finished').at(-1).payload;
    assert.equal(finished.notify, true);
    assert.match(finished.preview, /^Job finished: Shipped! Tracking 1Z999\./);

    // Undo of the creation deletes the job.
    const created = env.changes!.list().find((c) => c.kind === 'job_create')!;
    env.raw('setup.changes.undo', { id: created.id });
    await until(() => env.frames.find((f) => f.type === 'setup.changes.undone'));
    assert.equal(sched.get(job.id), undefined);
  }, { schedules: true });
});

test('job_list is read only; job_stop asks, stops the job, and undo turns it back on', async () => {
  await withEnv([
    { calls: [{ name: 'job_list', args: {} }] },
    { calls: [{ name: 'job_stop', args: { job_id: 'j-watch', why: 'The goal changed.' } }] },
    { text: 'Stopped.' },
  ], async (env) => {
    const sched = new ScheduleManager(env.projectDb, 'proj-replay');
    sched.create({ id: 'j-watch', agentId: REPLAY_AGENT, title: 'Price watch', prompt: 'Check prices.', cronExpr: '0 * * * *' });
    const before = env.frames.length;
    const done = env.send('Stop watching prices.');
    const ask = await decideNext(env, before, 'approve');
    const outcome = await done;
    const list = toolResults(outcome).find((r) => r.name === 'job_list')!;
    assert.match(list.content, /Price watch/);
    assert.equal(ask.payload.kind, 'setup_job_stop', 'only the stop asked');
    assert.equal(sched.get('j-watch')!.endedReason, 'stopped');
    const change = env.changes!.list().find((c) => c.kind === 'job_stop')!;
    env.raw('setup.changes.undo', { id: change.id });
    await until(() => env.frames.find((f) => f.type === 'setup.changes.undone'));
    assert.equal(sched.get('j-watch')!.enabled, true);
  }, { schedules: true });
});
