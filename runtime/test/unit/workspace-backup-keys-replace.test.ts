/**
 * Workspace backup B4 (docs/workspace-backup-spec.md "Keys", "Replace", "Testing"):
 * secrets.enc with the right, wrong and a foreign passphrase/AAD; plaintext never in logs
 * or files; Replace with its automatic backup, Undo, injected failures and crash recovery.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runtimeProviderKeys } from '../../src/router/keys.ts';
import { BackupError } from '../../src/backup/errors.ts';
import { recoverInterruptedImports } from '../../src/backup/import.ts';
import { UNDO_WINDOW_MS } from '../../src/bridge/workspace-backup.ts';
import { createTestBridge, waitForFrame } from '../helpers/test-utils.ts';
import {
  BRAVE_KEY, MCP_TOKEN, PROVIDER_KEY, makeWorkspace, repack, seedWorkspace, snapshot, stageInto, unpack, writeTemp,
  type TestWorkspace,
} from '../helpers/workspace-backup.ts';

const ALL = ['agents', 'settings', 'providers', 'skills', 'mcp', 'budgets', 'projects', 'schedules', 'chats', 'memory', 'appPrefs'];
const PASS = 'correct horse battery staple';
const PLAINTEXTS = [PROVIDER_KEY, BRAVE_KEY, MCP_TOKEN, 'docs-secret-value', PASS];

/** Captures everything written to stdout/stderr while `fn` runs (structured logs go there). */
async function captureOutput<T>(fn: () => Promise<T>): Promise<{ result: T; output: string }> {
  const chunks: string[] = [];
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array, ...rest: unknown[]) => { chunks.push(String(c)); return out(c as never, ...(rest as [])); }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array, ...rest: unknown[]) => { chunks.push(String(c)); return err(c as never, ...(rest as [])); }) as typeof process.stderr.write;
  try {
    return { result: await fn(), output: chunks.join('') };
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
}

function filesContaining(root: string, needles: string[]): string[] {
  const hits: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) { walk(p); continue; }
      const data = readFileSync(p);
      for (const n of needles) if (data.includes(Buffer.from(n))) hits.push(`${p} contains ${n.slice(0, 6)}…`);
    }
  };
  walk(root);
  return hits;
}

test('keys: the right passphrase restores provider and runtime keys; plaintext never in logs or files', async () => {
  const src = makeWorkspace('keys-src');
  const dst = makeWorkspace('keys-dst', { withDefault: false });
  try {
    seedWorkspace(src);
    await assert.rejects(src.service.export({ sections: ALL as never, withKeys: true, passphrase: 'short' }), (e: BackupError) => e.code === 'WEAK_PASSPHRASE');
    const { result: exported, output: exportOut } = await captureOutput(() => src.service.export({ sections: ALL as never, withKeys: true, passphrase: PASS }));
    const file = exported.stagingPath as string;
    assert.deepEqual((exported.sections as Record<string, { count: number }>).keys, { count: 4 });
    const entries = await unpack(file);
    const manifest = JSON.parse(entries.find((e) => e.name === 'manifest.json')!.data.toString());
    assert.deepEqual(manifest.secrets, { present: true, kdf: 'scrypt', count: 4 });

    const id = stageInto(dst, file);
    const preview = (await dst.service.inspect(id)).preview as { keys: { present: boolean; count: number } };
    assert.deepEqual(preview.keys, { present: true, count: 4 });
    const { result, output: importOut } = await captureOutput(() => dst.service.apply({ stagingId: id, mode: 'merge', passphrase: PASS }));
    assert.deepEqual(Object.keys(result.keys.providers), ['openrouter']);
    assert.equal(result.keys.providers.openrouter, PROVIDER_KEY, 'handed back to the app for the Keystore');
    assert.equal(runtimeProviderKeys(dst.globalDb).openrouter, PROVIDER_KEY, 'usable right away');
    assert.equal(dst.mcp.getSecret('brave_api_key'), BRAVE_KEY);
    assert.equal(dst.mcp.getSecret('docs_key'), 'docs-secret-value');
    assert.equal(dst.mcp.getSecret('mcp_mcp-docs_token'), MCP_TOKEN);
    assert.deepEqual(result.keys.runtime.sort(), ['brave_api_key', 'docs_key', 'mcp_mcp-docs_token']);

    // Never in logs, the staging folder, the data folder or the databases.
    for (const out of [exportOut, importOut, JSON.stringify(src.logs), JSON.stringify(dst.logs)]) {
      for (const p of PLAINTEXTS) assert.ok(!out.includes(p), 'plaintext leaked into output');
    }
    assert.deepEqual(filesContaining(dst.dir, PLAINTEXTS), []);
    assert.deepEqual(filesContaining(src.service.stagingDir, PLAINTEXTS), []);
  } finally {
    src.cleanup();
    dst.cleanup();
  }
});

test('keys: a wrong passphrase imports nothing; skipping keys imports everything else', async () => {
  const src = makeWorkspace('wrong-src');
  const dst = makeWorkspace('wrong-dst', { withDefault: false });
  try {
    seedWorkspace(src);
    const file = (await src.service.export({ sections: ALL as never, withKeys: true, passphrase: PASS })).stagingPath as string;
    const before = snapshot(dst);
    const id = stageInto(dst, file);
    await assert.rejects(dst.service.apply({ stagingId: id, mode: 'merge', passphrase: 'not the right one' }), (e: BackupError) => e.code === 'PASSPHRASE_MISMATCH' && e.message === 'Passphrase does not match.');
    await assert.rejects(dst.service.apply({ stagingId: id, mode: 'merge' }), (e: BackupError) => e.code === 'PASSPHRASE_REQUIRED');
    assert.deepEqual(snapshot(dst), before, 'nothing imported');
    assert.equal(dst.mcp.getSecret('brave_api_key'), undefined);
    const { keys, summary } = await dst.service.apply({ stagingId: id, mode: 'merge', skipKeys: true });
    assert.deepEqual(keys, { providers: {}, runtime: [] });
    assert.equal(summary.added.agents, 2);
    assert.equal(dst.mcp.getSecret('brave_api_key'), undefined);
    assert.deepEqual(runtimeProviderKeys(dst.globalDb), {});
  } finally {
    src.cleanup();
    dst.cleanup();
  }
});

test('keys: secrets.enc moved into another backup fails its AAD check', async () => {
  const src = makeWorkspace('aad-src');
  const dst = makeWorkspace('aad-dst', { withDefault: false });
  try {
    seedWorkspace(src);
    const a = await unpack((await src.service.export({ sections: ['agents', 'skills'] as never, withKeys: true, passphrase: PASS })).stagingPath as string);
    await new Promise((r) => setTimeout(r, 5));
    const b = await unpack((await src.service.export({ sections: ALL as never, withKeys: true, passphrase: PASS })).stagingPath as string);
    b.find((e) => e.name === 'secrets.enc')!.data = a.find((e) => e.name === 'secrets.enc')!.data;
    const id = stageInto(dst, writeTemp(repack(b)));
    await (dst.service.inspect(id));
    await assert.rejects(dst.service.apply({ stagingId: id, mode: 'merge', passphrase: PASS }), (e: BackupError) => e.code === 'PASSPHRASE_MISMATCH');
    assert.equal(dst.globalDb.query<{ n: number }>('SELECT COUNT(*) AS n FROM agents')[0].n, 0);
  } finally {
    src.cleanup();
    dst.cleanup();
  }
});

test('keys over the gateway: a device never receives plaintext; the app gets the provider keys', async () => {
  const src = makeWorkspace('gw-src');
  const dst = makeWorkspace('gw-dst', { withDefault: false });
  const bridge = await createTestBridge({ token: 'tok-gw', globalDb: dst.globalDb });
  bridge.bridge.registerFrameExtension(dst.service.extension);
  (dst.service as unknown as { deps: { sendToApp: unknown } }).deps.sendToApp = (type: string, payload: unknown, sensitive: boolean) => bridge.bridge.sendToAppClients(type, payload, sensitive);
  try {
    seedWorkspace(src);
    const file = (await src.service.export({ sections: ALL as never, withKeys: true, passphrase: PASS })).stagingPath as string;
    const app = await bridge.connect();
    const device = await bridge.connect();
    app.send(JSON.stringify({ v: 1, id: 'h1', type: 'hello', ts: Date.now(), payload: {} }));
    device.send(JSON.stringify({ v: 1, id: 'h2', type: 'hello', ts: Date.now(), payload: { capabilities: ['gateway'] } }));
    await waitForFrame(app, (e) => e.type === 'ready');
    await waitForFrame(device, (e) => e.type === 'ready');
    const seen: string[] = [];
    device.on('message', (d) => seen.push(d.toString()));

    // Without admin:secrets (plain apply), a passphrase is refused.
    const id1 = stageInto(dst, file);
    const refused = waitForFrame(device, (e) => e.type === 'workspace.import.applied');
    device.send(JSON.stringify({ v: 1, id: 'a1', type: 'workspace.import.apply', ts: Date.now(), payload: { stagingId: id1, mode: 'merge', passphrase: PASS } }));
    assert.equal((await refused).payload.reason, 'FORBIDDEN');

    const id2 = stageInto(dst, file);
    const appKeys = waitForFrame(app, (e) => e.type === 'workspace.import.providerKeys', 60_000);
    const applied = waitForFrame(device, (e) => e.type === 'workspace.import.applied', 60_000);
    device.send(JSON.stringify({ v: 1, id: 'a2', type: 'workspace.import.apply.keys', ts: Date.now(), payload: { stagingId: id2, mode: 'merge', passphrase: PASS } }));
    const reply = (await applied).payload;
    assert.equal(reply.ok, true, JSON.stringify(reply));
    assert.deepEqual(reply.keys.providers, ['openrouter'], 'names only');
    assert.equal((await appKeys).payload.providerKeys.openrouter, PROVIDER_KEY);
    for (const p of PLAINTEXTS) assert.ok(!seen.join('\n').includes(p), 'a gateway device saw plaintext');
  } finally {
    bridge.stop();
    src.cleanup();
    dst.cleanup();
  }
});

function seedOther(ws: TestWorkspace): string {
  const old = ws.projects.createProject({ name: 'Old work', type: 'git_repo' });
  writeFileSync(join(old.workspaceDir, 'keep.txt'), 'old project file');
  const t = 1_600_000_000_000;
  ws.globalDb.run(`INSERT INTO agents (id, project_id, name, description, instructions, config_json, approval_mode, enabled, created_at, updated_at) VALUES ('old-agent', ?, 'Old Agent', '', 'x', '{"modelGroup":"@fast"}', 'ask_first', 1, ?, ?)`, old.id, t, t);
  ws.globalDb.run(`INSERT INTO skills (id, name, description, source, enabled, created_at) VALUES ('old-skill', 'old-skill', 'd', 'local', 1, ?)`, t);
  ws.globalDb.run(`INSERT INTO skill_versions (id, skill_id, version, content_json, created_at) VALUES ('ov', 'old-skill', 1, '"body"', ?)`, t);
  ws.config.setConfig('tool.web_search.enabled', 'false', 'test');
  const pdb = ws.projects.openProjectDb(old.id);
  pdb.run(`INSERT INTO sessions (id, project_id, agent_id, title, started_at) VALUES ('old-session', ?, 'old-agent', 'Old chat', ?)`, old.id, t);
  pdb.run(`INSERT INTO messages (id, session_id, role, content, blocks_json, tokens, ts, seq) VALUES ('old-m', 'old-session', 'user', 'old message', '[]', 1, ?, 1)`, t);
  pdb.run(`INSERT INTO schedules (id, project_id, agent_id, cron_expr, next_run, enabled, created_at) VALUES ('old-s', ?, 'old-agent', '0 8 * * *', ?, 1, ?)`, old.id, t, t);
  ws.setActive(old.id);
  return old.id;
}

test('replace: swaps the workspace, keeps an automatic backup, and Undo brings the old one back', async () => {
  const src = makeWorkspace('rep-src');
  const dst = makeWorkspace('rep-dst');
  try {
    const { research } = seedWorkspace(src);
    const oldId = seedOther(dst);
    const before = snapshot(dst);
    const file = (await src.service.export({ sections: ALL as never, appPrefs: { theme: { mode: 'dark', accent: 'amber' }, chat: { enterSends: true } } })).stagingPath as string;

    dst.busy.value = true;
    await assert.rejects(dst.service.apply({ stagingId: stageInto(dst, file), mode: 'replace' }), (e: BackupError) => e.code === 'RUN_ACTIVE' && e.message === 'Finish or stop running agents first.');
    dst.busy.value = false;
    assert.deepEqual(snapshot(dst), before);

    const { summary, undo } = await dst.service.apply({ stagingId: stageInto(dst, file), mode: 'replace', currentAppPrefs: { theme: { mode: 'light' } } });
    assert.ok(undo && Math.abs(undo.expiresAt - Date.now() - UNDO_WINDOW_MS) < 60_000, 'undo for 7 days');
    assert.deepEqual(dst.projects.listProjects().map((p) => p.id).sort(), [src.defaultId, research, summary.ids.projects[Object.keys(summary.ids.projects).find((k) => k !== src.defaultId && k !== research)!]].sort());
    assert.deepEqual(dst.globalDb.query<{ id: string }>('SELECT id FROM agents ORDER BY id').map((r) => r.id), ['agent-1', 'agent-2']);
    assert.equal(dst.projects.getProject(oldId), null);
    assert.ok(!existsSync(join(dst.dir, 'projects', `${oldId}.db`)), 'old project database removed');
    assert.ok(!existsSync(join(dst.dir, 'workspaces', oldId)), 'old workspace removed');
    assert.ok(dst.globalDb.query("SELECT 1 FROM mcp_servers WHERE name = 'web-search'").length === 1, 'built-in servers stay');
    assert.equal(dst.config.getConfig('tool.web_search.enabled'), 'true', 'settings replaced');
    assert.deepEqual(summary.appPrefs, { theme: { mode: 'dark', accent: 'amber' }, chat: { enterSends: true } });
    assert.deepEqual(readdirSync(dst.dir).filter((n) => n.startsWith('.replace-trash-')), []);
    assert.deepEqual((dst.service.status().undo as { bytes: number }).bytes > 0, true);

    const undone = await dst.service.undo();
    assert.deepEqual(undone.summary.appPrefs, { theme: { mode: 'light' } });
    const restored = snapshot(dst);
    assert.deepEqual(restored, before, 'Undo restores the earlier workspace exactly');
    assert.equal(readFileSync(join(dst.projects.getProject(oldId)!.workspaceDir, 'keep.txt'), 'utf8'), 'old project file');
    assert.equal(dst.service.status().undo, null, 'the undo backup is used up');
  } finally {
    src.cleanup();
    dst.cleanup();
  }
});

test('replace failing part-way (injected) rolls back to the earlier state', async () => {
  const src = makeWorkspace('fail-src');
  const dst = makeWorkspace('fail-dst');
  try {
    seedWorkspace(src);
    seedOther(dst);
    const file = (await src.service.export({ sections: ALL as never })).stagingPath as string;
    const before = snapshot(dst);
    const dbFiles = readdirSync(join(dst.dir, 'projects')).sort();
    for (const step of ['files', 'global', 'projectDb', 'rename'] as const) {
      await assert.rejects(
        dst.service.apply({ stagingId: stageInto(dst, file), mode: 'replace' }, undefined, { inject: (s) => { if (s === step) throw new BackupError('INJECTED', `fail at ${s}`); } }),
        (e: BackupError) => e.code === 'INJECTED',
      );
      assert.deepEqual(snapshot(dst), before, `rolled back after a failure at ${step}`);
      assert.deepEqual(readdirSync(join(dst.dir, 'projects')).filter((n) => n.endsWith('.db')).sort(), dbFiles.filter((n) => n.endsWith('.db')));
      assert.deepEqual(readdirSync(dst.dir).filter((n) => n.startsWith('.replace-trash-')), []);
      assert.deepEqual(readdirSync(join(dst.dir, 'workspaces')).filter((n) => n.startsWith('.import-')), []);
    }
    // Merge failing part-way leaves no trace either.
    await assert.rejects(dst.service.apply({ stagingId: stageInto(dst, file), mode: 'merge' }, undefined, { inject: (s) => { if (s === 'rename') throw new BackupError('INJECTED', 'x'); } }));
    assert.deepEqual(snapshot(dst), before);
  } finally {
    src.cleanup();
    dst.cleanup();
  }
});

test('a replace interrupted by a crash is undone at the next start', () => {
  const ws = makeWorkspace('crash');
  try {
    const oldId = seedOther(ws);
    ws.projects.close();
    const trash = join(ws.dir, '.replace-trash-test');
    mkdirSync(trash);
    const dbFrom = join(ws.dir, 'projects', `${oldId}.db`);
    const wsFrom = join(ws.dir, 'workspaces', oldId);
    const items = [{ from: dbFrom, to: join(trash, `${oldId}.db`) }, { from: wsFrom, to: join(trash, `ws-${oldId}`) }];
    writeFileSync(join(trash, 'journal.json'), JSON.stringify({ state: 'pending', items }));
    for (const i of items) renameSync(i.from, i.to);
    mkdirSync(join(ws.dir, 'workspaces', '.import-x', 'p'), { recursive: true });
    const recovered = recoverInterruptedImports(join(ws.dir, 'workspaces'), ws.dir);
    assert.deepEqual(recovered, [{ trash: '.replace-trash-test', state: 'pending' }]);
    assert.ok(existsSync(dbFrom));
    assert.equal(readFileSync(join(wsFrom, 'repo', 'keep.txt'), 'utf8'), 'old project file');
    assert.ok(!existsSync(trash));
    assert.ok(!existsSync(join(ws.dir, 'workspaces', '.import-x')));
    // A replace that committed only leaves leftovers to delete.
    mkdirSync(trash);
    writeFileSync(join(trash, 'journal.json'), JSON.stringify({ state: 'committed', items: [{ from: join(ws.dir, 'nowhere'), to: join(trash, 'x') }] }));
    writeFileSync(join(trash, 'x'), 'old');
    assert.deepEqual(recoverInterruptedImports(join(ws.dir, 'workspaces'), ws.dir), [{ trash: '.replace-trash-test', state: 'committed' }]);
    assert.ok(!existsSync(join(ws.dir, 'nowhere')));
  } finally {
    ws.cleanup();
  }
});

test('gateway scopes: keys need admin:secrets, plaintext frames never reach a device', () => {
  const scopes = JSON.parse(readFileSync(join(import.meta.dirname, '../../../shared/protocol/gateway-scopes.json'), 'utf8'));
  assert.equal(scopes.inbound['workspace.export'], 'admin:config');
  assert.equal(scopes.inbound['workspace.export.keys'], 'admin:secrets');
  assert.equal(scopes.inbound['workspace.import.apply'], 'admin:config');
  assert.equal(scopes.inbound['workspace.import.apply.keys'], 'admin:secrets');
  assert.deepEqual(scopes.forbiddenPayloadFields['workspace.export'], ['withKeys', 'passphrase', 'appPrefs']);
  assert.deepEqual(scopes.forbiddenPayloadFields['workspace.import.apply'], ['passphrase', 'currentAppPrefs']);
  for (const type of ['workspace.import.providerKeys', 'workspace.import.appPrefs']) {
    assert.ok(!(type in scopes.outbound), `${type} must never reach a device`);
  }
});
