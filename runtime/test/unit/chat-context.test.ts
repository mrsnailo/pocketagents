/**
 * R2 prompt and context: the pure parts of request assembly.
 * The end-to-end behaviour is covered in test/integration/context-assembly.test.ts.
 */
import test from 'node:test';
import assert from 'node:assert';
import {
  canonicalize, canonicalToolDefinitions, currentEnvironment, environmentNote, interleaveContext,
  memoryBlock, sameEnvironment, skillsListing, MEMORY_BLOCK_MAX_CHARS, SKILL_ENTRY_MAX_CHARS,
  type ContextEntry,
} from '../../src/chat/context.ts';
import { buildToolRequest, type AgentToolDescriptor } from '../../src/chat/tool-loop.ts';
import {
  compactionNote, compactionTriggerTokens, planAutoCompaction, prunedToolResult, sessionSummaryRequest,
  SUMMARY_SECTIONS, type HistoryRow,
} from '../../src/chat/session-compaction.ts';
import { buildRequestBody, cachedTokensOf, usesCacheBreakpoints, ProviderError, type ChatMessage } from '../../src/router/client.ts';
import { contextOverflowed, skillBodyText, SKILL_BODY_MAX_CHARS } from '../../src/bridge/index.ts';
import { SkillManager } from '../../src/skills/index.ts';
import { attachBuiltinSkills, builtinAttachKey, seedBuiltinSkills, BUILTIN_SKILLS, type BuiltinSkill } from '../../src/skills/builtin.ts';
import { createTempDb } from '../helpers/test-utils.ts';

const descriptor = (serverId: string, tool: string, inputSchema: unknown = { type: 'object', properties: {} }): AgentToolDescriptor => ({
  serverId, serverName: serverId, tool, name: `${serverId}.${tool}`, description: `does ${tool}`, inputSchema,
} as AgentToolDescriptor);

test('canonicalize: sorts object keys at every level and keeps array order', () => {
  const a = canonicalize({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: undefined } });
  assert.equal(JSON.stringify(a), '{"a":{"d":[3,{"y":2,"z":1}]},"b":1}');
});

test('buildToolRequest: same tools give the same bytes whatever the input order and schema key order', () => {
  const one = [
    descriptor('s1', 'zeta', { type: 'object', properties: { q: { type: 'string', description: 'x' }, a: { type: 'number' } }, required: ['q'] }),
    descriptor('s2', 'alpha'),
    descriptor('s1', 'search'),
    descriptor('s2', 'search'),
  ];
  const two = [
    descriptor('s2', 'search'),
    descriptor('s1', 'search'),
    descriptor('s2', 'alpha'),
    descriptor('s1', 'zeta', { required: ['q'], properties: { a: { type: 'number' }, q: { description: 'x', type: 'string' } }, type: 'object' }),
  ];
  const first = buildToolRequest(one);
  const second = buildToolRequest(two);
  assert.equal(JSON.stringify(first.tools), JSON.stringify(second.tools));
  const names = first.tools.map((t) => t.function.name);
  assert.deepEqual(names, [...names].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)));
  assert.deepEqual([...first.index.keys()], names);
  // The colliding tool keeps the same wire name in both orders.
  assert.equal(first.index.get('s1__search')?.serverId, 's1');
  assert.equal(second.index.get('s1__search')?.serverId, 's1');
});

test('canonicalToolDefinitions: fixed key order inside a definition', () => {
  const [def] = canonicalToolDefinitions([
    { type: 'function', function: { parameters: { type: 'object' }, name: 'x', description: 'd' } } as never,
  ]);
  assert.equal(JSON.stringify(def), '{"type":"function","function":{"name":"x","description":"d","parameters":{"type":"object"}}}');
});

test('buildRequestBody: equal inputs give equal bytes; a longer transcript starts with the previous request', () => {
  const tools = buildToolRequest([descriptor('s1', 'search')]).tools;
  const turn1: ChatMessage[] = [
    { role: 'system', content: 'head' },
    { role: 'user', content: 'find it' },
  ];
  const turn2: ChatMessage[] = [
    ...turn1,
    { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'search', arguments: '{"q":"x"}' }] } as ChatMessage,
    { role: 'tool', content: 'result', toolCallId: 'c1' } as ChatMessage,
  ];
  const a = buildRequestBody('groq', 'llama', turn1, { tools, includeUsage: true });
  const b = buildRequestBody('groq', 'llama', turn1, { tools, includeUsage: true });
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  const c = buildRequestBody('groq', 'llama', turn2, { tools, includeUsage: true });
  const prev = JSON.stringify(a.messages);
  const next = JSON.stringify(c.messages);
  assert.ok(next.startsWith(prev.slice(0, -1)), 'messages of request N are a byte prefix of request N+1');
  assert.equal(JSON.stringify(a.tools), JSON.stringify(c.tools));
  assert.deepEqual(Object.keys(a), Object.keys(c));
});

test('cache breakpoints: only for Anthropic models through OpenRouter', () => {
  assert.equal(usesCacheBreakpoints('openrouter', 'anthropic/claude-sonnet-4'), true);
  assert.equal(usesCacheBreakpoints('openrouter', 'openai/gpt-4o'), false);
  assert.equal(usesCacheBreakpoints('groq', 'anthropic/claude-sonnet-4'), false);
  assert.equal(usesCacheBreakpoints('openai', 'gpt-4o'), false);

  const messages: ChatMessage[] = [
    { role: 'system', content: 'project' },
    { role: 'system', content: 'head' },
    { role: 'user', content: 'one' },
    { role: 'assistant', content: 'two' },
    { role: 'user', content: 'three' },
  ];
  const plain = buildRequestBody('groq', 'llama', messages);
  assert.ok(!JSON.stringify(plain).includes('cache_control'));

  const marked = buildRequestBody('openrouter', 'anthropic/claude-sonnet-4', messages).messages as Array<{ role: string; content: unknown }>;
  const withMark = marked.map((m, i) => (JSON.stringify(m).includes('cache_control') ? i : -1)).filter((i) => i >= 0);
  assert.deepEqual(withMark, [1, 4], 'the last system message and the last message');
  assert.deepEqual(marked[1].content, [{ type: 'text', text: 'head', cache_control: { type: 'ephemeral' } }]);
  assert.equal(marked[0].content, 'project');
  assert.equal(marked[2].content, 'one');
});

test('cachedTokensOf: the three provider shapes', () => {
  assert.equal(cachedTokensOf({ prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 7 } }), 7);
  assert.equal(cachedTokensOf({ cache_read_input_tokens: 5 }), 5);
  assert.equal(cachedTokensOf({ prompt_cache_hit_tokens: '3' }), 3);
  assert.equal(cachedTokensOf({ prompt_tokens_details: {} }), 0);
  assert.equal(cachedTokensOf({ prompt_tokens: 10 }), undefined);
});

test('compactionTriggerTokens: window less max(15%, 16k), the reserve bounded by half a small window', () => {
  assert.equal(compactionTriggerTokens(200_000), 170_000);
  assert.equal(compactionTriggerTokens(128_000), 108_800);
  assert.equal(compactionTriggerTokens(32_000), 16_000);
  assert.equal(compactionTriggerTokens(8_000), 4_000);
});

const row = (seq: number, role: string, chars: number): HistoryRow => ({ id: `m${seq}`, seq, role, content: 'x'.repeat(chars), blocksJson: '[]' });

test('planAutoCompaction: keeps a tail inside the budget and never starts it on a tool result', () => {
  const rows = [
    row(1, 'user', 400), row(2, 'assistant', 400), row(3, 'tool', 4000),
    row(4, 'assistant', 400), row(5, 'tool', 400), row(6, 'assistant', 400),
  ];
  // Budget 250 tokens holds rows 6 and 5 (100 each) and would start on the tool row: it moves back to row 4.
  const plan = planAutoCompaction(rows, 250);
  assert.ok(plan);
  assert.equal(plan.firstKept?.seq, 4);
  assert.equal(plan.coversThroughSeq, 3);
  assert.deepEqual(plan.covered.map((r) => r.seq), [1, 2, 3]);
  assert.equal(plan.prunedThroughSeq, 0);
});

test('planAutoCompaction: nothing to fold when everything fits, or with one row', () => {
  assert.equal(planAutoCompaction([row(1, 'user', 40), row(2, 'assistant', 40)], 10_000), null);
  assert.equal(planAutoCompaction([row(1, 'user', 40_000)], 10), null);
});

test('planAutoCompaction: old tool results inside the kept tail are marked for shortening', () => {
  const rows: HistoryRow[] = [row(1, 'user', 40), row(2, 'assistant', 40), row(3, 'user', 40)];
  let seq = 4;
  for (let i = 0; i < 5; i++) { rows.push(row(seq++, 'assistant', 40)); rows.push(row(seq++, 'tool', 40)); }
  // The tail holds everything after row 2: five tool results (seq 5, 7, 9, 11, 13); the last three stay whole.
  const plan = planAutoCompaction(rows, 115);
  assert.ok(plan);
  assert.equal(plan.firstKept?.seq, 3);
  assert.equal(plan.prunedThroughSeq, 7);
});

test('prunedToolResult: short results are kept, long ones cut to a head with the size', () => {
  assert.equal(prunedToolResult('short'), 'short');
  const long = 'a'.repeat(5000);
  const cut = prunedToolResult(long);
  assert.ok(cut.length < 600);
  assert.ok(cut.startsWith('a'.repeat(100)));
  assert.match(cut, /5000/);
});

test('summary request: structured sections, and an earlier summary is updated rather than replaced', () => {
  const covered: ChatMessage[] = [{ role: 'user', content: 'do the thing' }, { role: 'assistant', content: 'done part one' }];
  const fresh = JSON.stringify(sessionSummaryRequest(null, covered));
  for (const section of SUMMARY_SECTIONS) assert.ok(fresh.includes(section), `names section ${section}`);
  assert.ok(fresh.includes('do the thing'));
  const update = JSON.stringify(sessionSummaryRequest('## Goal\nship it', covered));
  assert.ok(update.includes('ship it'));
  assert.notEqual(update, fresh);

  const note = compactionNote('## Goal\nship it', 'please ship it today');
  assert.equal(note.role, 'system');
  assert.ok(String(note.content).includes('ship it'));
  assert.ok(String(note.content).includes('please ship it today'));
});

test('skillsListing: sorted, one line each, capped at 2% of the window', () => {
  assert.deepEqual(skillsListing([], 32_000), { text: '', listed: 0, omitted: 0 });

  const few = skillsListing([{ name: 'zeta', description: 'last' }, { name: 'alpha', description: 'first\nline' }], 32_000);
  assert.equal(few.listed, 2);
  assert.ok(few.text.indexOf('- alpha: first line') < few.text.indexOf('- zeta: last'));
  assert.ok(few.text.startsWith('<skills>') && few.text.endsWith('</skills>'));

  const many = Array.from({ length: 60 }, (_, i) => ({ name: `skill-${String(i).padStart(2, '0')}`, description: 'd'.repeat(600) }));
  const window = 32_000;
  const capped = skillsListing(many, window);
  assert.ok(capped.omitted > 0);
  assert.equal(capped.listed + capped.omitted, 60);
  const lines = capped.text.split('\n').filter((l) => l.startsWith('- '));
  assert.ok(lines.every((l) => l.length <= SKILL_ENTRY_MAX_CHARS));
  assert.ok(lines.join('\n').length <= window * 0.02 * 4, 'entries stay inside 2% of the window');
  assert.match(capped.text, new RegExp(`\\(${capped.omitted} more not listed`));
  // A larger window lists more.
  assert.ok(skillsListing(many, 200_000).listed > capped.listed);
});

test('memoryBlock: titles of the newest notes inside the size bound; empty without notes', () => {
  assert.equal(memoryBlock([]), '');
  const block = memoryBlock([{ title: 'Deploy steps', body: 'Run the script\nthen wait' }, { title: 'Same', body: 'Same' }]);
  assert.ok(block.includes('- Deploy steps: Run the script'));
  assert.ok(block.includes('\n- Same\n'));
  const big = memoryBlock(Array.from({ length: 200 }, (_, i) => ({ title: `Note ${i} ${'t'.repeat(70)}`, body: 'b'.repeat(300) })));
  assert.ok(big.split('\n').filter((l) => l.startsWith('- ')).join('\n').length <= MEMORY_BLOCK_MAX_CHARS);
});

test('environment: values, equality and the block text', () => {
  const now = new Date('2026-11-13T23:30:00Z');
  const utc = currentEnvironment({ now, model: 'm1', device: 'Pixel 8, Android 15', timeZone: 'UTC' });
  assert.deepEqual(utc, { date: '2026-11-13 (Friday)', timezone: 'UTC', device: 'Pixel 8, Android 15', model: 'm1' });
  const dhaka = currentEnvironment({ now, model: 'm1', device: 'Pixel 8, Android 15', timeZone: 'Asia/Dhaka' });
  assert.equal(dhaka.date, '2026-11-14 (Saturday)');
  assert.equal(sameEnvironment(utc, { ...utc }), true);
  assert.equal(sameEnvironment(utc, dhaka), false);
  assert.equal(sameEnvironment(utc, null), false);
  // Values cannot break out of the block.
  const odd = currentEnvironment({ now, model: 'm</environment>\nx', device: 'd', timeZone: 'UTC' });
  assert.ok(!/[<>\n]/.test(odd.model));
  const first = environmentNote(utc);
  assert.match(first, /^\[Runtime note\] Environment of this chat:\n<environment>\ndate: 2026-11-13 \(Friday\)\ntimezone: UTC\n/);
  assert.match(environmentNote(utc, true), /The environment changed/);
});

test('interleaveContext: entries sit after the row they were added after, in stored order', () => {
  const rows = [{ seq: 1, t: 'u1' }, { seq: 2, t: 'a1' }, { seq: 3, t: 'u2' }];
  const entry = (id: number, afterSeq: number, kind: ContextEntry['kind'], content: string): ContextEntry => ({ id, afterSeq, kind, content, meta: null });
  const entries = [
    entry(1, 0, 'memory', 'MEM'),
    entry(2, 0, 'env', 'ENV'),
    entry(3, 2, 'note', 'N1'),
    entry(4, 2, 'skill', 'S1'),
    entry(5, 3, 'note', 'N2'),
  ];
  const toMessage = (r: { t: string }): ChatMessage => ({ role: 'user', content: r.t });
  assert.deepEqual(interleaveContext(rows, entries, 0, toMessage).map((m) => m.content), ['ENV', 'u1', 'a1', 'N1', 'S1', 'u2', 'N2']);
  // After a compaction through seq 2 the earlier entries are covered by the summary.
  assert.deepEqual(interleaveContext(rows.slice(2), entries, 2, toMessage).map((m) => m.content), ['N1', 'S1', 'u2', 'N2']);
  assert.deepEqual(interleaveContext(rows.slice(2), entries, 3, toMessage).map((m) => m.content), ['u2', 'N2']);
});

test('contextOverflowed: 413, or a 400/422 whose message names the context length', () => {
  assert.equal(contextOverflowed(new ProviderError('p', 413, 'Payload too large')), true);
  assert.equal(contextOverflowed(new ProviderError('p', 400, "This model's maximum context length is 8192 tokens")), true);
  assert.equal(contextOverflowed(new ProviderError('p', 422, 'prompt is too long: 250000 tokens > 200000 maximum')), true);
  assert.equal(contextOverflowed(new ProviderError('p', 400, 'tools are not supported by this model')), false);
  assert.equal(contextOverflowed(new ProviderError('p', 429, 'context length rate limit')), false);
  assert.equal(contextOverflowed(new Error('context length')), false);
});

test('skillBodyText: frontmatter removed, long bodies cut with a notice', () => {
  assert.equal(skillBodyText('---\nname: a\ndescription: b\n---\n\n# Title\nbody\n'), '# Title\nbody');
  assert.equal(skillBodyText('# No frontmatter'), '# No frontmatter');
  const long = skillBodyText(`---\nname: a\n---\n${'x'.repeat(SKILL_BODY_MAX_CHARS + 500)}`);
  assert.ok(long.length < SKILL_BODY_MAX_CHARS + 200);
  assert.match(long, /Skill text cut at/);
});

test('built-in skills: every body fits one skill_read and names only tools it requires by prefix', () => {
  for (const skill of BUILTIN_SKILLS) {
    assert.match(skill.version, /^\d+\.\d+\.\d+$/);
    assert.ok(skill.body.length < SKILL_BODY_MAX_CHARS, `${skill.name} fits in one read`);
    assert.ok(skill.description.length <= SKILL_ENTRY_MAX_CHARS - skill.name.length - 4, `${skill.name} description fits one listing line`);
    for (const tool of skill.requiredTools) assert.ok(skill.toolPrefixes.some((p) => tool.startsWith(p)));
  }
});

test('seedBuiltinSkills: stored enabled once, a new version is added on change, an imported skill of the same name is left alone', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const manager = new SkillManager(db);
    const v1: BuiltinSkill = { name: 'demo-skill', version: '1.0.0', description: 'Demo', toolPrefixes: ['demo_'], requiredTools: ['demo_run'], body: '# Demo\none' };
    assert.deepEqual(seedBuiltinSkills(manager, db, [v1]), ['demo-skill']);
    const stored = db.query<{ id: string; enabled: number; source: string; source_ref: string }>('SELECT id, enabled, source, source_ref FROM skills WHERE name = ?', 'demo-skill')[0];
    assert.equal(stored.source, 'builtin');
    assert.equal(stored.source_ref, '1.0.0');
    assert.equal(Number(stored.enabled), 1);
    // Same version again: nothing written.
    assert.deepEqual(seedBuiltinSkills(manager, db, [v1]), []);
    assert.equal(db.query('SELECT 1 FROM skill_versions WHERE skill_id = ?', stored.id).length, 1);

    // The owner disables it; a changed text adds a version and keeps it disabled.
    manager.enableSkill(stored.id, false);
    assert.deepEqual(seedBuiltinSkills(manager, db, [{ ...v1, version: '1.1.0', body: '# Demo\ntwo' }]), ['demo-skill']);
    assert.equal(db.query('SELECT 1 FROM skills WHERE name = ?', 'demo-skill').length, 1);
    assert.equal(db.query('SELECT 1 FROM skill_versions WHERE skill_id = ?', stored.id).length, 2);
    const after = db.query<{ enabled: number; source_ref: string }>('SELECT enabled, source_ref FROM skills WHERE id = ?', stored.id)[0];
    assert.equal(after.source_ref, '1.1.0');
    assert.equal(Number(after.enabled), 0);
    assert.ok(skillBodyText(manager.getSkill(stored.id)!.content).includes('two'));

    // A skill the owner imported under a built-in's name is not overwritten.
    manager.importSkill({ name: 'mine', description: 'Owner skill', source: 'local', content: '# Mine\nkeep' });
    assert.deepEqual(seedBuiltinSkills(manager, db, [{ ...v1, name: 'mine' }]), []);
    const mine = db.query<{ id: string; source: string }>('SELECT id, source FROM skills WHERE name = ?', 'mine')[0];
    assert.equal(mine.source, 'local');
    assert.ok(manager.getSkill(mine.id)!.content.includes('keep'));
  } finally {
    cleanup();
  }
});

test('attachBuiltinSkills: attached once per agent when a matching tool is held; a detached skill stays detached', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const manager = new SkillManager(db);
    const store = new Map<string, string>();
    const config = { getConfig: (k: string) => store.get(k) ?? null, setConfig: (k: string, v: string) => { store.set(k, v); } };
    const skill: BuiltinSkill = { name: 'demo-skill', version: '1.0.0', description: 'Demo', toolPrefixes: ['demo_'], requiredTools: ['demo_run'], body: '# Demo' };
    seedBuiltinSkills(manager, db, [skill]);
    const id = db.query<{ id: string }>('SELECT id FROM skills WHERE name = ?', 'demo-skill')[0].id;
    db.run(`INSERT INTO projects (id, name, created_at) VALUES ('proj-1', 'Project 1', ?)`, Date.now());
    for (const agent of ['agent-1', 'agent-2']) {
      db.run(
        `INSERT INTO agents (id, project_id, name, description, instructions, created_at, updated_at) VALUES (?, 'proj-1', ?, 'Desc', 'instructions', ?, ?)`,
        agent, agent, Date.now(), Date.now(),
      );
    }

    assert.deepEqual(attachBuiltinSkills(manager, db, config, 'agent-1', ['other_tool'], [skill]), []);
    assert.equal(store.has(builtinAttachKey('agent-1')), false);
    assert.deepEqual(attachBuiltinSkills(manager, db, config, 'agent-1', ['other_tool', 'demo_run'], [skill]), ['demo-skill']);
    assert.ok(manager.getProgressiveSkills('agent-1').some((s) => s.name === 'demo-skill'));

    manager.detachSkill('agent-1', id);
    assert.deepEqual(attachBuiltinSkills(manager, db, config, 'agent-1', ['demo_run'], [skill]), []);
    assert.ok(!manager.getProgressiveSkills('agent-1').some((s) => s.name === 'demo-skill'));
    // Another agent gets its own attachment.
    assert.deepEqual(attachBuiltinSkills(manager, db, config, 'agent-2', ['demo_run'], [skill]), ['demo-skill']);
  } finally {
    cleanup();
  }
});
