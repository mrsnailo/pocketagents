import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MockGateway, harness } from './helpers.ts';
import { BUILTIN_TOOLS } from '../src/commands/builtin-tools.ts';

async function setup() {
  const gw = await new MockGateway().start();
  const h = harness(gw);
  return { gw, h, done: () => { gw.stop(); h.cleanup(); } };
}

test('project list, create and switch', async () => {
  const { gw, h, done } = await setup();
  try {
    assert.match((await h.pa(['project', 'list'])).stdout, /Default/);
    const created = await h.pa(['project', 'create', 'CLI Demo', '--json']);
    assert.equal(created.code, 0, created.stderr);
    assert.equal(gw.sent('projects.create')[0].payload.type, 'notes_only');
    const sw = await h.pa(['project', 'switch', 'cli demo']);
    assert.equal(sw.code, 0, sw.stderr);
    assert.equal(gw.sent('projects.switch')[0].payload.projectId, created.json.project.id);
    assert.equal((await h.pa(['project', 'create', 'x', '--type', 'bogus'])).code, 2);
  } finally { done(); }
});

test('agent list and show', async () => {
  const { h, done } = await setup();
  try {
    const list = await h.pa(['agent', 'list']);
    assert.match(list.stdout, /Research Scout\s+fast/);
    const show = await h.pa(['agent', 'show', 'research scout']);
    assert.equal(show.code, 0, show.stderr);
    assert.match(show.stdout, /group fast · model group default · asking ask_first/);
    const missing = await h.pa(['agent', 'show', 'Resarch']);
    assert.equal(missing.code, 2);
  } finally { done(); }
});

test('agent create matches its own broadcast and validates the model against the catalog', async () => {
  const { gw, h, done } = await setup();
  try {
    const r = await h.pa(['agent', 'create', '--name', 'Scout 2', '--persona', 'Find things', '--group', 'pro', '--model', 'kilo/nvidia/nemotron-nano:free', '--asking', 'plan', '--json']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.agent.name, 'Scout 2', 'decoy broadcast for another request is ignored');
    const p = gw.sent('agents.create')[0].payload;
    assert.equal(p.modelGroup, '@reasoning');
    assert.equal(p.approvalMode, 'plan_only');
    assert.deepEqual(JSON.parse(p.configJson).model, { provider: 'kilo', model: 'nvidia/nemotron-nano:free' });
    const typed = await h.pa(['agent', 'create', '--name', 'X', '--model', 'kilo/made-up-model']);
    assert.equal(typed.code, 2, 'no user-entered model identifiers');
    assert.match(typed.stderr, /not in the kilo catalog/);
    assert.equal((await h.pa(['agent', 'create', '--name', 'X', '--asking', 'yolo'])).code, 2);
  } finally { done(); }
});

test('agent edit merges config, preserving unrelated fields', async () => {
  const { gw, h, done } = await setup();
  try {
    const r = await h.pa(['agent', 'edit', 'Research Scout', '--group', 'pro', '--name', 'Scout']);
    assert.equal(r.code, 0, r.stderr);
    const p = gw.sent('agents.update')[0].payload;
    assert.equal(p.name, 'Scout');
    assert.deepEqual(JSON.parse(p.configJson), { modelGroup: '@reasoning', avatarSeed: 'x' });
    assert.equal((await h.pa(['agent', 'edit', 'Scout'])).code, 1, 'nothing to change');
    assert.equal((await h.pa(['agent', 'edit', 'Scout', '--disable-agent'])).code, 0);
    assert.equal(gw.sent('agents.update')[1].payload.enabled, false);
  } finally { done(); }
});

test('agent model and group shortcuts', async () => {
  const { gw, h, done } = await setup();
  try {
    assert.equal((await h.pa(['agent', 'model', 'Writer', 'kilo/nvidia/nemotron-nano:free'])).code, 0);
    assert.deepEqual(JSON.parse(gw.sent('agents.update')[0].payload.configJson).model, { provider: 'kilo', model: 'nvidia/nemotron-nano:free' });
    assert.equal((await h.pa(['agent', 'model', 'Writer', 'none'])).code, 0);
    assert.equal(JSON.parse(gw.sent('agents.update')[1].payload.configJson).model, undefined);
    assert.equal((await h.pa(['agent', 'group', 'Writer', 'fast'])).code, 0);
    assert.equal(JSON.parse(gw.sent('agents.update')[2].payload.configJson).modelGroup, '@fast');
    assert.equal((await h.pa(['agent', 'group', 'Writer', 'turbo'])).code, 2);
    assert.equal((await h.pa(['agent', 'model', 'Writer', 'nomodel'])).code, 2);
  } finally { done(); }
});

test('agent rm needs confirmation', async () => {
  const { gw, h, done } = await setup();
  try {
    assert.equal((await h.pa(['agent', 'rm', 'Writer'])).code, 1);
    assert.equal(gw.sent('agents.delete').length, 0);
    assert.equal((await h.pa(['agent', 'rm', 'Writer'], { prompter: { interactive: true, confirm: async () => false } })).code, 6);
    const r = await h.pa(['agent', 'rm', 'Writer', '--yes']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(gw.sent('agents.delete')[0].payload.agentId, 'ag-2');
  } finally { done(); }
});

test('agent tools enables built-in servers with the app grant', async () => {
  const { gw, h, done } = await setup();
  try {
    const r = await h.pa(['agent', 'tools', 'Writer', '--enable', 'browser,web_search', '--json']);
    assert.equal(r.code, 0, r.stderr);
    const attach = gw.sent('mcp.attach');
    assert.equal(attach.length, 2);
    assert.deepEqual(attach[0].payload.tools, BUILTIN_TOOLS.browser.tools);
    assert.equal(attach[1].payload.serverId, 'srv-web');
    assert.ok(r.json.tools.find((t: { name: string; attached: boolean }) => t.name === 'browser').attached);
    assert.equal((await h.pa(['agent', 'tools', 'Writer', '--disable', 'browser'])).code, 0);
    assert.equal(gw.sent('mcp.detach')[0].payload.serverId, 'srv-browser');
  } finally { done(); }
});

test('built-in tool grants mirror the app (BuiltInTools.kt)', () => {
  const source = readFileSync(resolve(import.meta.dirname, '../../android/app/src/main/java/com/pocketagents/ui/BuiltInTools.kt'), 'utf8');
  const specs = new Map<string, string[]>();
  for (const m of source.matchAll(/BuiltInToolSpec\(\s*"([^"]+)",[\s\S]*?listOf\(([\s\S]*?)\)/g)) {
    specs.set(m[1], [...m[2].matchAll(/"([^"]+)"/g)].map((t) => t[1]));
  }
  assert.deepEqual([...specs.keys()].sort(), Object.keys(BUILTIN_TOOLS).sort());
  for (const [server, spec] of Object.entries(BUILTIN_TOOLS)) assert.deepEqual(specs.get(server), spec.tools, server);
});

test('model list and model groups show/order/reset with revision safety', async () => {
  const { gw, h, done } = await setup();
  try {
    assert.match((await h.pa(['model', 'list'])).stdout, /kilo\/nvidia\/nemotron-nano:free/);
    assert.match((await h.pa(['model', 'groups', 'show'])).stdout, /Fast .* opencode → kilo/);
    const order = 'groq,kilo,opencode,gemini,nvidia,openrouter';
    const ok = await h.pa(['model', 'groups', 'order', 'fast', order, '--json']);
    assert.equal(ok.code, 0, ok.stderr);
    const set = gw.sent('config.set')[0].payload;
    assert.equal(set.expectedRevision, 3);
    assert.equal(set.changed_by, 'device:test-mac');
    assert.deepEqual(JSON.parse(set.value_json).groups['@fast'].order, order.split(','));
    const bad = await h.pa(['model', 'groups', 'order', 'pro', 'kilo,groq']);
    assert.equal(bad.code, 2, 'shared validator rejects incomplete orders before sending');
    assert.equal(gw.sent('config.set').length, 1);
    gw.on('config.set', (p) => ({ type: 'config.set', payload: { key: p.key, ok: false, error: { code: 'CONFIG_REVISION_CONFLICT' }, currentRevision: 9 } }));
    const conflict = await h.pa(['model', 'groups', 'reset']);
    assert.equal(conflict.code, 5);
  } finally { done(); }
});

test('provider list, key set (write-only, phone-confirmed), test and rm', async () => {
  const { gw, h, done } = await setup();
  try {
    assert.match((await h.pa(['provider', 'list'])).stdout, /kilo\s+not needed \(free\)/);
    const set = await h.pa(['provider', 'key', 'set', 'groq', '--from-env', 'FIXTURE_KEY'], { env: { FIXTURE_KEY: 'gsk_fixture_123' } });
    assert.equal(set.code, 0, set.stderr);
    assert.doesNotMatch(set.stdout + set.stderr, /gsk_fixture_123/);
    assert.equal(gw.sent('secrets.set')[0].payload.value, 'gsk_fixture_123');
    assert.equal((await h.pa(['provider', 'key', 'set', 'groq', '--from-env', 'K'], { env: { K: 'bad-key' } })).code, 2);
    assert.equal((await h.pa(['provider', 'key', 'set', 'groq', '--from-env', 'K'], { env: { K: 'deny-me' } })).code, 6);
    assert.equal((await h.pa(['provider', 'key', 'set', 'groq', '--from-env', 'MISSING'])).code, 2);
    assert.equal((await h.pa(['provider', 'key', 'set', 'groq'])).code, 1, 'no key on argv, no TTY');
    const onArgv = await h.pa(['provider', 'key', 'set', 'groq', 'gsk_typed_on_argv']);
    assert.equal(onArgv.code, 1);
    assert.match(onArgv.stderr, /never accepted as command-line arguments/);
    assert.doesNotMatch(onArgv.stdout + onArgv.stderr, /gsk_typed_on_argv/);
    assert.equal((await h.pa(['provider', 'key', 'set', 'groq', '--stdin'], { stdin: 'gsk_stdin\n' })).code, 0);
    assert.equal(gw.sent('secrets.set').at(-1)!.payload.value, 'gsk_stdin');
    assert.equal((await h.pa(['provider', 'key', 'set', 'acme', '--from-env', 'K'], { env: { K: 'x' } })).code, 2);
    assert.equal((await h.pa(['provider', 'key', 'get', 'groq'])).code, 1, 'keys cannot be read back');
    assert.equal((await h.pa(['provider', 'test', 'groq'])).code, 0);
    assert.equal(gw.sent('keys.test')[0].payload.apiKey, undefined);
    assert.equal((await h.pa(['provider', 'rm', 'groq', '--yes'])).code, 0);
    assert.equal((await h.pa(['provider', 'test', 'groq'])).code, 2);
  } finally { done(); }
});
