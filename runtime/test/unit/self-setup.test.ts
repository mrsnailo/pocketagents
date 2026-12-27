import test from 'node:test';
import assert from 'node:assert';
import { checkSkillDraft, skillMarkdown, skillMaker, agentSkillSource } from '../../src/setup/skill-text.ts';
import { lineDiff } from '../../src/setup/diff.ts';
import { parseSkillFrontmatter } from '../../src/skills/resolve.ts';
import { isKindScopedApproval, kindScopedApprovalCovers } from '../../src/tools/gateway.ts';
import { untrustedSource } from '../../src/tools/untrusted.ts';
import { argsDigest } from '../../src/setup/index.ts';

test('skill draft: names follow the Agent Skills rules and paths are refused', () => {
  for (const bad of ['../etc', 'Weekly', 'a--b', '-a', 'a-', 'a/b', 'a b', 'x'.repeat(65), '']) {
    assert.ok('fault' in checkSkillDraft({ name: bad, description: 'd', body: 'b' }), bad);
  }
  assert.ok('draft' in checkSkillDraft({ name: 'weekly-report-2', description: 'd', body: 'b' }));
});

test('skill draft: description, body lines, frontmatter and control characters are checked', () => {
  assert.match((checkSkillDraft({ name: 'a', description: 'x'.repeat(1025), body: 'b' }) as { fault: string }).fault, /1024/);
  assert.match((checkSkillDraft({ name: 'a', description: 'd', body: Array(501).fill('l').join('\n') }) as { fault: string }).fault, /501 lines/);
  assert.ok('draft' in checkSkillDraft({ name: 'a', description: 'd', body: Array(500).fill('l').join('\n') }));
  assert.match((checkSkillDraft({ name: 'a', description: 'd', body: '---\nname: x\n---\nhi' }) as { fault: string }).fault, /frontmatter/);
  assert.match((checkSkillDraft({ name: 'a', description: 'd', body: 'bell\u0007' }) as { fault: string }).fault, /control/);
});

test('skill markdown round-trips through the installer parser, whatever the description says', () => {
  const draft = { name: 'notes', description: 'Use when: "quotes", #hash and: colons', body: 'Body' };
  const parsed = parseSkillFrontmatter(skillMarkdown(draft));
  assert.equal(parsed.frontmatter?.name, 'notes');
  assert.equal(parsed.frontmatter?.description, draft.description);
});

test('maker of a skill comes from its source', () => {
  assert.equal(skillMaker(agentSkillSource('agent-1')), 'agent-1');
  assert.equal(skillMaker('paste'), null);
  assert.equal(skillMaker('agent:'), null);
});

test('line diff marks added and removed lines and folds unchanged runs', () => {
  const before = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n');
  const after = before.replace('line 10', 'line ten');
  const d = lineDiff(before, after);
  assert.equal(d.added, 1);
  assert.equal(d.removed, 1);
  assert.ok(d.lines.includes('- line 10') && d.lines.includes('+ line ten'));
  assert.ok(d.lines.some((l) => /unchanged lines/.test(l)));
  assert.ok(d.lines.length < 12);
});

test('self-setup approvals are kind-scoped: bound to their kind, agent and chat', () => {
  assert.equal(isKindScopedApproval('setup_skill_create'), true);
  const approval = { kind: 'setup_skill_create', payload: { agentId: 'a1', sessionId: 's1' } };
  assert.equal(kindScopedApprovalCovers(approval, 'setup_skill_create', 'a1', 's1'), true);
  assert.equal(kindScopedApprovalCovers(approval, 'setup_skill_update', 'a1', 's1'), false);
  assert.equal(kindScopedApprovalCovers(approval, 'setup_skill_create', 'a2', 's1'), false);
  assert.equal(kindScopedApprovalCovers(approval, 'setup_skill_create', 'a1', 's2'), false);
  assert.equal(kindScopedApprovalCovers({ kind: 'tool_call', payload: { agentId: 'a1' } }, 'setup_skill_create', 'a1', 's1'), false);
});

test('approvals bind to the exact arguments', () => {
  assert.equal(argsDigest('skill_create', { a: 1, b: [1, { c: 2, d: 3 }] }), argsDigest('skill_create', { b: [1, { d: 3, c: 2 }], a: 1 }));
  assert.notEqual(argsDigest('skill_create', { a: 1 }), argsDigest('skill_create', { a: 2 }));
  assert.notEqual(argsDigest('skill_create', { a: 1 }), argsDigest('skill_update', { a: 1 }));
});

test('mail output is untrusted (R6 warning source)', () => {
  assert.equal(untrustedSource({ kind: 'bundled', name: 'mail' }), 'mail');
  assert.equal(untrustedSource({ kind: 'bundled', name: 'memory' }), null);
});

import { checkMcpUrl } from '../../src/setup/connect.ts';
import { ApprovalManager, applyToolSelection } from '../../src/approval/index.ts';
import { REQUESTABLE_GROUPS, SETUP_TOOLS } from '../../src/setup/catalog.ts';
import { BUILTIN_TOOLS } from '../../../cli/src/commands/builtin-tools.ts';

test('mcp_add addresses: https, loopback http only when allowed, no credentials', () => {
  assert.deepEqual(checkMcpUrl('https://mcp.example.com/mcp#x', false), { url: 'https://mcp.example.com/mcp', host: 'mcp.example.com' });
  assert.ok('fault' in checkMcpUrl('http://127.0.0.1:8765/mcp', false));
  assert.ok('url' in checkMcpUrl('http://127.0.0.1:8765/mcp', true));
  assert.ok('url' in checkMcpUrl('http://localhost:8765/mcp', true));
  assert.ok('fault' in checkMcpUrl('http://10.0.2.2:8765/mcp', true), 'only the phone itself');
  assert.ok('fault' in checkMcpUrl('https://a:b@mcp.example.com', false));
  assert.ok('fault' in checkMcpUrl('javascript:alert(1)', true));
  assert.ok('fault' in checkMcpUrl('', true));
});

test('tool selection can only narrow a setup_tools ask', () => {
  const payload = { requested: [{ id: 'calendar' }, { id: 'mail' }], grants: {} };
  assert.deepEqual((applyToolSelection(payload, ['mail', 'git']) as any).selected, ['mail']);
  const m = new ApprovalManager();
  m.request({ approvalId: 'a1', kind: 'setup_tools', payload });
  assert.deepEqual((m.decide('a1', 'approve', { selection: ['calendar', 'browser'] }).payload as any).selected, ['calendar']);
  m.request({ approvalId: 'a2', kind: 'tool_call', payload: { x: 1 } });
  assert.equal((m.decide('a2', 'approve', { selection: ['x'] }).payload as any).selected, undefined, 'other kinds ignore a selection');
});

test('requestable groups and the Self-setup group match the CLI catalogue (and the app, which the CLI test checks)', () => {
  for (const g of REQUESTABLE_GROUPS) assert.deepEqual(BUILTIN_TOOLS[g.server]?.tools, g.tools, g.server);
  assert.deepEqual(BUILTIN_TOOLS.setup?.tools, [...SETUP_TOOLS]);
});
