/**
 * Settings › Skills / MCP bridge additions: skill catalogue facts, version
 * history, GitHub shorthand links, paste source, MCP upsert validation and
 * saved-server probe (settings-skills-mcp-spec §2, §4, §5).
 */
import test from 'node:test';
import assert from 'node:assert';
import { SkillManager } from '../../src/skills/index.ts';
import { SkillInstaller } from '../../src/skills/install.ts';
import { parseSkillLink, previewFromContent } from '../../src/skills/resolve.ts';
import { McpManager, InMemorySecretStore, validateServerConfig } from '../../src/mcp/index.ts';
import { createTempDb, createTestBridge, waitForFrame, type TestEnvelope } from '../helpers/test-utils.ts';

const TOKEN = 'probe-secret-token-71ad';

function seedAgent(db: any, agentId: string): void {
  db.run(`INSERT OR IGNORE INTO projects (id, name, created_at) VALUES ('proj-c', 'Project', ?)`, Date.now());
  db.run(
    `INSERT INTO agents (id, project_id, name, description, instructions, created_at, updated_at)
     VALUES (?, 'proj-c', 'Agent', 'd', 'i', ?, ?)`,
    agentId,
    Date.now(),
    Date.now(),
  );
}

const SKILL = '---\nname: notes-helper\ndescription: Helps with notes\nrequiredTools: [memory.search]\n---\nBody';

function installOne(db: any, skills: SkillManager, agentIds: string[]): string {
  const installer = new SkillInstaller(db, skills, { fetchImpl: fetch });
  const item = previewFromContent(SKILL, false);
  installer.rememberResolved({ source: 'github', ref: 'main', sha: 'sha-1', input: 'o/r', items: [item], contents: new Map([[item.name, SKILL]]) });
  return installer.installFromDescriptor({ source: 'github', ref: 'main', sha: 'sha-1', names: ['notes-helper'], agentIds })[0].skillId;
}

test('skills catalogue: version, ref, needs and attach count', () => {
  const { db, cleanup } = createTempDb('global');
  try {
    seedAgent(db, 'a1');
    seedAgent(db, 'a2');
    const skills = new SkillManager(db);
    const id = installOne(db, skills, ['a1', 'a2']);
    skills.rollbackSkill(id, 1);

    const [row] = skills.listSkillCatalog();
    assert.equal(row.id, id);
    assert.equal(row.version, 2, 'latest version after rollback');
    assert.equal(row.sourceRef, 'main');
    assert.deepEqual(row.requiredTools, ['memory.search']);
    assert.equal(row.agentCount, 2);
    assert.equal(row.enabled, true);

    const versions = skills.listVersions(id);
    assert.deepEqual(versions.map((v) => v.version), [2, 1], 'newest first');
    assert.equal(versions[1].sha, 'sha-1');
    assert.deepEqual(skills.listSkillAgentIds(id), ['a1', 'a2']);
  } finally {
    cleanup();
  }
});

test('skills install: pasted SKILL.md is stored with source "paste", not its body', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const skills = new SkillManager(db);
    const installer = new SkillInstaller(db, skills, { fetchImpl: fetch });
    const resolved = await installer.resolve({ content: SKILL });
    installer.installFromDescriptor({ source: resolved.source, ref: resolved.ref, sha: resolved.sha, names: ['notes-helper'], agentIds: [] });
    const [row] = skills.listSkillCatalog();
    assert.equal(row.source, 'paste');
    const update = await installer.checkUpdate(row.id);
    assert.equal(update.updateAvailable, false, 'paste never re-resolves');
  } finally {
    cleanup();
  }
});

test('skills link: GitHub shorthand owner/repo[/path][@ref]', () => {
  assert.deepEqual(parseSkillLink('anthropics/skills'), { kind: 'github', input: 'anthropics/skills', owner: 'anthropics', repo: 'skills' });
  assert.deepEqual(parseSkillLink('anthropics/skills/skills/pdf@main'), {
    kind: 'github',
    input: 'anthropics/skills/skills/pdf@main',
    owner: 'anthropics',
    repo: 'skills',
    ref: 'main',
    path: 'skills/pdf',
  });
  assert.equal(parseSkillLink('o/r/../etc'), null, 'no path traversal');
  assert.equal(parseSkillLink('not a link'), null);
  assert.equal(parseSkillLink('skills.sh/o/r')?.kind, 'skills_sh', 'hosts still win over shorthand');
});

test('bridge skills.list / skills.detail carry catalogue, versions and agents', async () => {
  const { db, cleanup } = createTempDb('global');
  const skills = new SkillManager(db);
  seedAgent(db, 'a1');
  const id = installOne(db, skills, ['a1']);
  const tb = await createTestBridge({ globalDb: db, skillManager: skills });
  const ws = await tb.connect();
  try {
    ws.send(JSON.stringify({ v: 1, id: 'l1', type: 'skills.list', ts: Date.now(), payload: {} }));
    const list = await waitForFrame<TestEnvelope>(ws, (e) => e.type === 'skills.list');
    assert.equal(list.payload.skills[0].agentCount, 1);
    assert.equal(list.payload.skills[0].version, 1);

    ws.send(JSON.stringify({ v: 1, id: 'g1', type: 'skills.get', ts: Date.now(), payload: { skillId: id } }));
    const detail = await waitForFrame<TestEnvelope>(ws, (e) => e.type === 'skills.detail');
    assert.equal(detail.payload.skill.id, id);
    assert.deepEqual(detail.payload.agentIds, ['a1']);
    assert.equal(detail.payload.versions[0].version, 1);
  } finally {
    ws.close();
    tb.stop();
    cleanup();
  }
});

test('mcp validation: HTTPS only, named, known transport/auth', () => {
  assert.equal(validateServerConfig({ name: 'x', kind: 'remote', transport: 'streamable_http', url: 'https://a.test/mcp' }), null);
  assert.equal(validateServerConfig({ name: 'x', kind: 'remote', url: 'http://a.test/mcp' }), 'MCP_HTTPS_ONLY');
  assert.equal(validateServerConfig({ name: 'x', kind: 'remote', url: 'nope' }), 'MCP_URL_INVALID');
  assert.equal(validateServerConfig({ name: '  ', kind: 'remote', url: 'https://a.test' }), 'MCP_NAME_INVALID');
  assert.equal(validateServerConfig({ name: 'x', transport: 'stdio', url: 'https://a.test' }), 'MCP_TRANSPORT_INVALID');
  assert.equal(validateServerConfig({ name: 'x', url: 'https://a.test', auth: 'basic' }), 'MCP_AUTH_INVALID');
  assert.equal(validateServerConfig({ name: 'b', kind: 'bundled', transport: 'bundled_js' }), null);
});

/** Minimal Streamable-HTTP MCP over an injected fetch. Records auth headers. */
function fakeMcpFetch(opts: { status?: number; seenAuth: string[] }): typeof fetch {
  return (async (_url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    opts.seenAuth.push(headers.get('authorization') ?? '');
    if (opts.status && opts.status !== 200) return new Response('no', { status: opts.status });
    const msg = JSON.parse(String(init?.body ?? '{}'));
    if (msg.method === 'notifications/initialized') return new Response(null, { status: 202 });
    const result =
      msg.method === 'initialize'
        ? { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'fake', version: '1' } }
        : { tools: [{ name: 'read_doc', annotations: { readOnlyHint: true } }, { name: 'write_doc' }] };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

test('mcp probe: stored token used in memory only, tools risk-tagged, 401 mapped', async () => {
  const { db, cleanup } = createTempDb('global');
  try {
    const mgr = new McpManager(db, new InMemorySecretStore());
    const s = mgr.upsertServer({ name: 'docs', kind: 'remote', transport: 'streamable_http', url: 'https://docs.test/mcp', enabled: true, auth: 'token' });
    mgr.setServerToken(s.serverId, TOKEN);

    const seenAuth: string[] = [];
    const ok = await mgr.probeServer(s.serverId, { fetchImpl: fakeMcpFetch({ seenAuth }) });
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.tools?.map((t) => [t.name, t.risk]), [['read_doc', 'read'], ['write_doc', 'write']]);
    assert.ok(seenAuth.every((h) => h === `Bearer ${TOKEN}`));
    assert.ok(!JSON.stringify(ok).includes(TOKEN), 'probe result never contains the token');

    const denied = await mgr.probeServer(s.serverId, { fetchImpl: fakeMcpFetch({ status: 401, seenAuth: [] }) });
    assert.deepEqual(denied, { ok: false, error: 'MCP_TOKEN_REJECTED' });
    assert.deepEqual(await mgr.probeServer('missing'), { ok: false, error: 'MCP_SERVER_NOT_FOUND' });
  } finally {
    cleanup();
  }
});

test('bridge mcp.upsert rejects plain HTTP; mcp.probe answers per server', async () => {
  const { db, cleanup } = createTempDb('global');
  const mgr = new McpManager(db, new InMemorySecretStore());
  // Stored directly (pre-validation data) so the probe guard is exercised.
  const legacy = mgr.upsertServer({ name: 'legacy', kind: 'remote', transport: 'streamable_http', url: 'http://legacy.test/mcp', enabled: true });
  const tb = await createTestBridge({ globalDb: db, mcpManager: mgr });
  const ws = await tb.connect();
  try {
    ws.send(JSON.stringify({ v: 1, id: 'u1', type: 'mcp.upsert', ts: Date.now(), payload: { name: 'plain', kind: 'remote', transport: 'streamable_http', url: 'http://x.test/mcp', enabled: true } }));
    const rejected = await waitForFrame<TestEnvelope>(ws, (e) => e.type === 'mcp.server_upserted');
    assert.deepEqual(rejected.payload, { ok: false, error: 'MCP_HTTPS_ONLY' });
    assert.equal(mgr.listServers().some((r) => r.name === 'plain'), false, 'nothing stored');

    ws.send(JSON.stringify({ v: 1, id: 'u2', type: 'mcp.upsert', ts: Date.now(), payload: { name: 'good', kind: 'remote', transport: 'sse', url: 'https://x.test/sse', enabled: true } }));
    const accepted = await waitForFrame<TestEnvelope>(ws, (e) => e.type === 'mcp.server_upserted' && e.payload.ok === true);
    assert.ok(accepted.payload.serverId);

    ws.send(JSON.stringify({ v: 1, id: 'p1', type: 'mcp.probe', ts: Date.now(), payload: { serverId: legacy.serverId } }));
    const probe = await waitForFrame<TestEnvelope>(ws, (e) => e.type === 'mcp.probe_result');
    assert.deepEqual(probe.payload, { serverId: legacy.serverId, ok: false, error: 'MCP_HTTPS_ONLY' });
  } finally {
    ws.close();
    tb.stop();
    cleanup();
  }
});

test('github adapter: a scripts folder listed as a tree entry plus blobs is flagged', async () => {
  const { resolveGithubSource } = await import('../../src/skills/adapters/github.ts');
  const md = '---\nname: pdf\ndescription: PDFs\n---\nbody';
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/repos/o/r')) return Response.json({ default_branch: 'main' });
    if (url.includes('/commits/')) return Response.json({ sha: 'abc' });
    if (url.includes('/git/trees/')) {
      return Response.json({
        tree: [
          { path: 'skills', type: 'tree' },
          { path: 'skills/pdf', type: 'tree' },
          { path: 'skills/pdf/SKILL.md', type: 'blob' },
          { path: 'skills/pdf/scripts', type: 'tree' },
          { path: 'skills/pdf/scripts/run.py', type: 'blob' },
          { path: 'skills/docx/SKILL.md', type: 'blob' },
        ],
      });
    }
    return new Response(url.includes('docx') ? md.replace('pdf', 'docx') : md, { status: 200 });
  }) as typeof fetch;
  const r = await resolveGithubSource({ kind: 'github', input: 'o/r', owner: 'o', repo: 'r' }, { fetchImpl, apiBase: 'https://api.test', rawBase: 'https://raw.test' });
  assert.deepEqual(r.items.map((i) => [i.name, i.hasScripts]), [['pdf', true], ['docx', false]]);
});

test('github adapter: a rate-limited ref lookup is reported as HTTP 403, not a missing ref', async () => {
  const { resolveGithubSource } = await import('../../src/skills/adapters/github.ts');
  const fetchImpl = (async () => new Response('rate limited', { status: 403 })) as unknown as typeof fetch;
  await assert.rejects(
    () => resolveGithubSource({ kind: 'github', input: 'o/r', owner: 'o', repo: 'r', ref: 'main' }, { fetchImpl, apiBase: 'https://api.test' }),
    /SKILL_FETCH_HTTP: HTTP 403/,
  );
});
