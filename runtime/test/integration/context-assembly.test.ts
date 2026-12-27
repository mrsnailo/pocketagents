/**
 * R2 prompt and context, end to end against the scripted fake provider: the append-only
 * request prefix, the environment block, skills (listing, skill_read, built-ins, forced),
 * the frozen memory block, compaction at the threshold and on a provider overflow error.
 * No network and no model.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startLoopHarness, type FakeRequest, type HarnessTool, type LoopHarness } from '../helpers/fake-provider.ts';
import { COMPACTION_SYSTEM_PROMPT, OUTPUT_CUTOFF_NOTE, RUNTIME_NOTE_PREFIX } from '../../src/chat/tool-loop.ts';
import { SUMMARY_SECTIONS } from '../../src/chat/session-compaction.ts';
import { ProviderError } from '../../src/router/client.ts';
import { seedBuiltinSkills } from '../../src/skills/builtin.ts';

const lookup = (result: (args: Record<string, unknown>) => unknown = (args) => ({ echo: args })): HarnessTool => ({
  name: 'lookup',
  description: 'Look something up',
  inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  handler: (args) => result(args),
});

const isPrefix = (earlier: FakeRequest, later: FakeRequest): boolean =>
  later.messages.length >= earlier.messages.length
  && earlier.messages.every((m, i) => JSON.stringify(m) === JSON.stringify(later.messages[i]));

const environmentNotes = (r: FakeRequest) => r.messages.filter((m) => m.role === 'user' && m.content.includes('<environment>'));
const system = (r: FakeRequest, marker: string) => r.messages.find((m) => m.role === 'system' && m.content.startsWith(marker));
const summarising = (r: FakeRequest) => r.messages[0]?.content === COMPACTION_SYSTEM_PROMPT;
const addSkill = (h: LoopHarness, name: string, description: string, body: string, attach = true): string => {
  const { skillId } = h.skills.importSkill({ name, description, source: 'test', content: `---\nname: ${name}\ndescription: ${description}\n---\n${body}` });
  h.skills.enableSkill(skillId, true);
  if (attach) h.skills.attachSkill(h.agentId, skillId);
  return skillId;
};

test('every request of a session starts with the previous request, within a turn and across turns', async () => {
  const h = await startLoopHarness({
    tools: [lookup(), { name: 'alpha', handler: () => 'a' }, { name: 'zeta', handler: () => 'z' }],
    script: (req) => {
      switch (req.n) {
        case 1: return { text: 'Looking.', toolCalls: [{ name: 'lookup', args: { query: 'one' } }] };
        case 2: return { text: 'Again.', toolCalls: [{ name: 'lookup', raw: '{"query":"cut' }], finishReason: 'length' };
        case 3: return { toolCalls: [{ name: 'lookup', args: { query: 'two' } }, { name: 'alpha' }] };
        case 4: return { text: 'First answer.' };
        case 5: return { toolCalls: [{ name: 'zeta' }] };
        default: return { text: 'Second answer.' };
      }
    },
  });
  try {
    const first = await h.turn('first question');
    await h.turn('second question', { sessionId: first.sessionId });
    const requests = h.provider.requests;
    assert.equal(requests.length, 6);
    for (let i = 1; i < requests.length; i++) {
      assert.ok(isPrefix(requests[i - 1], requests[i]), `request ${i + 1} starts with request ${i}`);
      assert.ok(requests[i].messages.length > requests[i - 1].messages.length, `request ${i + 1} is longer`);
      assert.equal(JSON.stringify(requests[i].tools), JSON.stringify(requests[0].tools), 'the tool list is the same bytes every time');
    }
    assert.deepEqual(requests[0].tools!.map((t) => t.function.name), ['alpha', 'lookup', 'zeta'], 'tools are sent in name order');
    assert.ok(requests[2].messages.some((m) => m.content === OUTPUT_CUTOFF_NOTE), 'runtime notes stay in the transcript');
    assert.equal(requests[5].messages.filter((m) => m.content === OUTPUT_CUTOFF_NOTE).length, 1, 'and are sent again in later turns, once');
    assert.ok(!h.rows().some((r) => r.content.includes(RUNTIME_NOTE_PREFIX)), 'notes are not stored as chat messages');
  } finally {
    h.cleanup();
  }
});

test('the environment block is sent once, and again only when a value changes', async () => {
  const before = { device: process.env.PA_DEVICE, zone: process.env.PA_TIMEZONE };
  process.env.PA_DEVICE = 'Test Phone, Android 15';
  process.env.PA_TIMEZONE = 'Asia/Dhaka';
  const h = await startLoopHarness({ tools: [lookup()], script: () => ({ text: 'ok' }) });
  try {
    const first = await h.turn('hello');
    await h.turn('again', { sessionId: first.sessionId });
    const [r1, r2] = h.provider.requests;
    assert.equal(environmentNotes(r1).length, 1);
    const block = environmentNotes(r1)[0].content;
    assert.match(block, /^\[Runtime note\] Environment of this chat:\n<environment>\ndate: \d{4}-\d{2}-\d{2} \(\w+\)\ntimezone: Asia\/Dhaka\ndevice: Test Phone, Android 15\nmodel: \S+\n<\/environment>$/);
    assert.equal(r1.messages.at(-1)!.content, 'hello', 'the block comes before the owner message');
    assert.equal(r1.messages.at(-2)!.content, block);
    assert.equal(environmentNotes(r2).length, 1, 'nothing changed: not sent again');

    process.env.PA_DEVICE = 'Other Phone, Android 16';
    await h.turn('third', { sessionId: first.sessionId });
    const r3 = h.provider.requests[2];
    assert.equal(environmentNotes(r3).length, 2);
    assert.match(environmentNotes(r3)[1].content, /The environment changed\. Current values:[\s\S]*device: Other Phone, Android 16/);
    assert.ok(isPrefix(r2, r3), 'the new block is appended, the earlier one is not rewritten');
    assert.equal(r3.messages.at(-2)!.content, environmentNotes(r3)[1].content);
  } finally {
    h.cleanup();
    if (before.device === undefined) delete process.env.PA_DEVICE; else process.env.PA_DEVICE = before.device;
    if (before.zone === undefined) delete process.env.PA_TIMEZONE; else process.env.PA_TIMEZONE = before.zone;
  }
});

test('attached skills are listed by name and description; skill_read returns the body without an approval', async () => {
  let h: LoopHarness;
  h = await startLoopHarness({
    tools: [lookup()],
    script: (req) => {
      switch (req.n) {
        case 1: return { toolCalls: [{ name: 'skill_read', args: { name: 'Report-Style' } }] };
        case 2: return { toolCalls: [{ name: 'skill_read', args: { name: 'nope' } }] };
        case 3: return { toolCalls: [{ name: 'skill_read' }] };
        default: return { text: 'done' };
      }
    },
  });
  try {
    addSkill(h, 'report-style', 'How to write reports', 'Always use bullet points.\nSECRET-BODY-LINE');
    addSkill(h, 'unattached', 'Not for this agent', 'body', false);
    const { done, frames } = await h.turn('write a report');
    assert.equal(done.payload.status, 'completed');
    const r1 = h.provider.requests[0];
    const listing = system(r1, '<skills>')!;
    assert.ok(listing, 'a <skills> system message');
    assert.match(listing.content, /\n- report-style: How to write reports\n/);
    assert.ok(!listing.content.includes('SECRET-BODY-LINE'), 'bodies are not in the listing');
    assert.ok(!listing.content.includes('unattached'));
    assert.ok(r1.tools!.some((t) => t.function.name === 'skill_read'));
    assert.ok(!frames.some((f) => f.type === 'approval.request'), 'reading a skill asks nobody');
    const results = h.rows().filter((r) => r.role === 'tool').map((r) => r.content);
    assert.match(results[0], /^<skill name="report-style" version="1">\nAlways use bullet points\.\nSECRET-BODY-LINE\n<\/skill>$/);
    assert.deepEqual(JSON.parse(results[1]).error, 'SKILL_NOT_FOUND');
    assert.deepEqual(JSON.parse(results[1]).available, ['report-style']);
    assert.deepEqual(JSON.parse(results[2]).skills, [{ name: 'report-style', description: 'How to write reports' }]);
  } finally {
    h.cleanup();
  }
});

test('an agent without skills gets no listing and no skill_read tool', async () => {
  const h = await startLoopHarness({ tools: [lookup()], script: () => ({ text: 'ok' }) });
  try {
    await h.turn('hi');
    const r1 = h.provider.requests[0];
    assert.equal(system(r1, '<skills>'), undefined);
    assert.deepEqual(r1.tools!.map((t) => t.function.name), ['lookup']);
  } finally {
    h.cleanup();
  }
});

test('a built-in skill attaches once to an agent that holds matching tools and stays off after the owner removes it', async () => {
  const h = await startLoopHarness({
    tools: [{ name: 'git_status', handler: () => 'clean' }],
    script: () => ({ text: 'ok' }),
  });
  try {
    assert.deepEqual(seedBuiltinSkills(h.skills, h.globalDb).sort(), ['browser-operator', 'git-workflow']);
    await h.turn('status?');
    assert.deepEqual(h.skills.listAgentSkills(h.agentId).map((s) => s.name), ['git-workflow'], 'only the skill whose tools the agent holds');
    const listing = system(h.provider.requests[0], '<skills>')!;
    assert.match(listing.content, /\n- git-workflow: /);
    assert.ok(!listing.content.includes('browser-operator'));

    const attached = h.skills.listAgentSkills(h.agentId)[0];
    h.skills.detachSkill(h.agentId, attached.id);
    await h.turn('again');
    assert.deepEqual(h.skills.listAgentSkills(h.agentId), [], 'not attached a second time');
    assert.equal(system(h.provider.requests[1], '<skills>'), undefined);
  } finally {
    h.cleanup();
  }
});

test('the owner can force a skill with /skill <name> or chat.send {skill}; an unknown name is reported', async () => {
  const h = await startLoopHarness({ tools: [lookup()], script: () => ({ text: 'ok' }) });
  try {
    addSkill(h, 'house-style', 'House style', 'Write in British English.', false);
    await h.turn('/skill house-style write the letter');
    const r1 = h.provider.requests[0];
    const forced = r1.messages.at(-2)!;
    assert.equal(r1.messages.at(-1)!.content, '/skill house-style write the letter');
    assert.equal(forced.role, 'user');
    assert.match(forced.content, /^\[Runtime note\] The owner asked you to use the skill "house-style"[\s\S]*<skill name="house-style">\nWrite in British English\.\n<\/skill>$/);

    await h.turn('write another', { skill: 'HOUSE-STYLE' });
    assert.ok(h.provider.requests[1].messages.at(-2)!.content.includes('Write in British English.'));

    await h.turn('/skill missing-one do it');
    const note = h.provider.requests[2].messages.at(-2)!.content;
    assert.match(note, /no enabled skill has that name\. Enabled skills: house-style\./);
  } finally {
    h.cleanup();
  }
});

test('memory is one block of note titles, frozen when the session starts', async () => {
  const h = await startLoopHarness({
    tools: [{ name: 'memory_search', handler: () => ({ notes: [] }) }],
    script: () => ({ text: 'ok' }),
  });
  try {
    h.notes.createNote({ title: 'Client prefers email', body: 'Never call before noon.\nSecond line.' });
    const first = await h.turn('hello');
    const block = system(h.provider.requests[0], '<memory>')!;
    assert.match(block.content, /\n- Client prefers email: Never call before noon\.\n/);
    assert.ok(!block.content.includes('Second line'));

    h.notes.createNote({ title: 'Saved later', body: 'x' });
    await h.turn('again', { sessionId: first.sessionId });
    assert.equal(system(h.provider.requests[1], '<memory>')!.content, block.content, 'the block does not change inside a session');
    assert.ok(isPrefix(h.provider.requests[0], h.provider.requests[1]));

    await h.turn('new chat');
    assert.match(system(h.provider.requests[2], '<memory>')!.content, /Saved later/);
  } finally {
    h.cleanup();
  }
});

test('an agent without the memory tool gets no memory block', async () => {
  const h = await startLoopHarness({ tools: [lookup()], script: () => ({ text: 'ok' }) });
  try {
    h.notes.createNote({ title: 'A note', body: 'x' });
    await h.turn('hello');
    assert.equal(system(h.provider.requests[0], '<memory>'), undefined);
  } finally {
    h.cleanup();
  }
});

const SUMMARY = SUMMARY_SECTIONS.map((s) => `## ${s}\n- ${s} text`).join('\n');
const BIG = 'x'.repeat(6_000);

test('compaction runs at window − max(15%, 16k): older rows fold into one summary and the turn goes on', async () => {
  const h = await startLoopHarness({
    agentConfig: { loop: { contextWindowTokens: 32_000 } },
    tools: [lookup(() => ({ data: BIG }))],
    script: (req) => {
      if (summarising(req)) return { text: SUMMARY };
      if (req.messages.some((m) => m.role === 'system' && m.content.startsWith('Summary of the earlier conversation'))) return { text: 'Final answer.' };
      return { toolCalls: [{ name: 'lookup', args: { query: `q${req.n}` } }] };
    },
  });
  try {
    const { done, sessionId } = await h.turn('collect the big data');
    assert.equal(done.payload.status, 'completed');
    const requests = h.provider.requests;
    const summaryIndex = requests.findIndex(summarising);
    assert.ok(summaryIndex > 0, 'a summary request was sent');
    assert.equal(requests.filter(summarising).length, 1);
    assert.equal(requests[summaryIndex].tools, undefined, 'the summary request carries no tools');
    const userText = requests[summaryIndex].messages.at(-1)!.content;
    for (const section of SUMMARY_SECTIONS) assert.ok(userText.includes(section), `the summary request asks for "${section}"`);

    // Before the threshold nothing was rewritten or shortened.
    for (let i = 1; i < summaryIndex; i++) assert.ok(isPrefix(requests[i - 1], requests[i]));
    assert.ok(requests[summaryIndex - 1].messages.filter((m) => m.role === 'tool').every((m) => m.content.includes(BIG)), 'old results are not cleared outside compaction');

    const after = requests[summaryIndex + 1];
    const note = after.messages.find((m) => m.role === 'system' && m.content.startsWith('Summary of the earlier conversation'))!;
    assert.ok(note.content.includes('## Goal'));
    assert.ok(note.content.includes('collect the big data'), "the owner's message is repeated verbatim");
    assert.equal(environmentNotes(after).length, 1, 'the environment block is sent again after the fold');
    assert.ok(after.messages.length < requests[summaryIndex - 1].messages.length);
    // The kept tail is a valid transcript: every tool result follows its call.
    const calls = new Set(after.messages.flatMap((m) => m.toolCalls ?? []).map((t) => t.callId));
    for (const m of after.messages) if (m.role === 'tool') assert.ok(calls.has(m.toolCallId!), 'no orphaned tool result');
    const saved = h.projectDb.query<{ trigger: string; summary: string }>('SELECT trigger, summary FROM session_compactions WHERE session_id = ?', sessionId);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].trigger, 'auto');
    assert.equal(h.rows(sessionId).filter((r) => r.role === 'tool').every((r) => r.content.includes(BIG)), true, 'stored rows are never shortened');
  } finally {
    h.cleanup();
  }
});

test('a later compaction updates the saved summary instead of starting over', async () => {
  let summaries = 0;
  const h = await startLoopHarness({
    agentConfig: { loop: { contextWindowTokens: 32_000 } },
    tools: [lookup(() => ({ data: BIG }))],
    script: (req) => {
      if (summarising(req)) return { text: `${SUMMARY}\n- pass ${++summaries}` };
      return summaries >= 2 ? { text: 'Final.' } : { toolCalls: [{ name: 'lookup', args: { query: `q${req.n}` } }] };
    },
  });
  try {
    const first = await h.turn('part one');
    assert.equal(first.done.payload.status, 'completed');
    const second = h.provider.requests.filter(summarising)[1];
    assert.ok(second, 'two summary requests');
    const text = second.messages.at(-1)!.content;
    assert.ok(text.startsWith('Update the summary below'), 'the second request updates the first summary');
    assert.ok(text.includes('pass 1'));
    const saved = h.projectDb.query<{ summary: string }>('SELECT summary FROM session_compactions WHERE session_id = ? ORDER BY covers_through_seq', first.sessionId);
    assert.equal(saved.length, 2);
    assert.ok(saved[1].summary.includes('pass 2'));
    const last = h.provider.requests.at(-1)!;
    assert.equal(last.messages.filter((m) => m.role === 'system' && m.content.startsWith('Summary of the earlier conversation')).length, 1, 'one summary in the request');
  } finally {
    h.cleanup();
  }
});

test('a provider overflow error compacts once and sends the request again', async () => {
  let failed = false;
  const h = await startLoopHarness({
    agentConfig: { loop: { contextWindowTokens: 200_000 } },
    tools: [lookup(() => ({ data: BIG }))],
    script: (req) => {
      if (summarising(req)) return { text: SUMMARY };
      const results = req.messages.filter((m) => m.role === 'tool').length;
      if (results >= 4 && !failed) {
        failed = true;
        return { error: new ProviderError('fake', 400, "HTTP 400: This model's maximum context length is 8192 tokens.") };
      }
      if (failed) return { text: 'Answer after the fold.' };
      return { toolCalls: [{ name: 'lookup', args: { query: `q${req.n}` } }] };
    },
  });
  try {
    const { done, sessionId } = await h.turn('collect');
    assert.equal(done.payload.status, 'completed');
    const requests = h.provider.requests;
    const failedAt = requests.findIndex((r) => !summarising(r) && r.messages.filter((m) => m.role === 'tool').length >= 4);
    assert.ok(summarising(requests[failedAt + 1]), 'the overflow is answered with a summary request');
    const retry = requests[failedAt + 2];
    assert.ok(retry.messages.some((m) => m.role === 'system' && m.content.startsWith('Summary of the earlier conversation')));
    assert.ok(retry.messages.length < requests[failedAt].messages.length);
    assert.equal(h.rows(sessionId).at(-1)!.content, 'Answer after the fold.');
  } finally {
    h.cleanup();
  }
});

test('a second overflow in the same turn is not compacted again: the turn fails with the provider error', async () => {
  const h = await startLoopHarness({
    agentConfig: { loop: { contextWindowTokens: 200_000 } },
    tools: [lookup(() => ({ data: BIG }))],
    script: (req) => {
      if (summarising(req)) return { text: SUMMARY };
      const results = req.messages.filter((m) => m.role === 'tool').length;
      const folded = req.messages.some((m) => m.role === 'system' && m.content.startsWith('Summary of the earlier conversation'));
      if (results >= 4 || folded) return { error: new ProviderError('fake', 400, 'HTTP 400: prompt is too long') };
      return { toolCalls: [{ name: 'lookup', args: { query: `q${req.n}` } }] };
    },
  });
  try {
    const { done } = await h.turn('collect');
    assert.notEqual(done.payload.status, 'completed');
    assert.equal(h.provider.requests.filter(summarising).length, 1);
  } finally {
    h.cleanup();
  }
});

test('an attached file is part of the stored transcript: later requests carry it and still start with the earlier ones', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-attach-'));
  writeFileSync(join(dir, 'notes.txt'), 'the launch code is BLUE-42\n');
  const h = await startLoopHarness({
    workspaceDir: dir,
    tools: [lookup()],
    script: (req) => {
      switch (req.n) {
        case 1: return { toolCalls: [{ name: 'lookup', args: { query: 'one' } }] };
        case 2: return { text: 'Read it.' };
        default: return { text: 'Still there.' };
      }
    },
  });
  try {
    const first = await h.turn('what is in this file?', { attachments: [{ path: 'notes.txt' }] });
    await h.turn('and now?', { sessionId: first.sessionId });
    const requests = h.provider.requests;
    assert.equal(requests.length, 3);
    for (const [i, r] of requests.entries()) {
      const carrying = r.messages.filter((m) => m.content.includes('BLUE-42'));
      assert.equal(carrying.length, 1, `request ${i + 1} carries the file once`);
      assert.equal(carrying[0].role, 'user');
    }
    assert.ok(isPrefix(requests[0], requests[1]));
    assert.ok(isPrefix(requests[1], requests[2]), 'the next turn starts with the same bytes, file included');
    const owner = h.rows().find((r) => r.role === 'user');
    assert.equal(owner?.content, 'what is in this file?', 'the chat row holds only what the owner typed');
  } finally {
    h.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});
