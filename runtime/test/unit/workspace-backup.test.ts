/**
 * Workspace backup (docs/workspace-backup-spec.md "Testing"): round trip, merge with
 * clashes, hostile files rejected before any write, upgraders, and the bridge frames.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { WebSocket } from 'ws';
import { inspectBackup } from '../../src/backup/inspect.ts';
import { upgradeData } from '../../src/backup/upgrade.ts';
import { ZipReader, ZipWriter } from '../../src/backup/zip.ts';
import { BackupError } from '../../src/backup/errors.ts';
import { createTestBridge, waitForFrame } from '../helpers/test-utils.ts';
import {
  BINARY, craftZip, listFiles, makeWorkspace, repack, seedWorkspace, snapshot, stageInto, unpack, writeTemp,
  type RawEntry, type TestWorkspace,
} from '../helpers/workspace-backup.ts';

const ALL = ['agents', 'settings', 'providers', 'skills', 'mcp', 'budgets', 'projects', 'schedules', 'chats', 'memory', 'appPrefs'];
const rows = (x: unknown) => JSON.parse(JSON.stringify(x));
const APP_PREFS = { theme: { mode: 'dark', accent: 'amber' }, chat: { enterSends: true } };

async function exportAll(ws: TestWorkspace, extra: Record<string, unknown> = {}): Promise<string> {
  const result = await ws.service.export({ sections: ALL as never, appPrefs: APP_PREFS, ...extra });
  return result.stagingPath as string;
}

test('round trip: export everything, import into an empty workspace, get the same workspace back', async () => {
  const src = makeWorkspace('src');
  const dst = makeWorkspace('dst', { withDefault: false });
  try {
    const { research, doc } = seedWorkspace(src);
    const file = await exportAll(src);
    assert.match(readdirSync(src.service.stagingDir).join(','), /\.zip/);

    const id = stageInto(dst, file);
    const inspected = await dst.service.inspect(id);
    const preview = inspected.preview as { sections: Record<string, { count: number }>; agents: Array<{ clash: boolean }> };
    assert.equal(preview.sections.agents.count, 2);
    assert.equal(preview.sections.chats.count, 1);
    assert.ok(preview.agents.every((a) => !a.clash));
    assert.deepEqual(snapshot(dst).agents, [], 'inspect writes nothing');

    const { summary } = await dst.service.apply({ stagingId: id, mode: 'merge', useBackupSettings: true });
    assert.equal(summary.renamed.length, 0);
    const before = snapshot(src);
    const after = snapshot(dst);

    // Ids are kept when nothing clashes; agents, configs and links come back as they were.
    assert.deepEqual(after.projects, before.projects);
    assert.deepEqual(after.agents, before.agents);
    assert.deepEqual(after.agent_skills, before.agent_skills);
    assert.deepEqual((after.agent_mcp as Array<{ agent_id: string }>).map((r) => r.agent_id), ['agent-1', 'agent-2']);
    assert.deepEqual(after.budgets, before.budgets);
    // Files byte-equal, .git never travels.
    assert.deepEqual(after[`p:${research}:files`], { 'README.md': (before[`p:${research}:files`] as Record<string, string>)['README.md'], 'src/app.ts': (before[`p:${research}:files`] as Record<string, string>)['src/app.ts'], 'src/deep/data.bin': (before[`p:${research}:files`] as Record<string, string>)['src/deep/data.bin'] });
    assert.ok(readFileSync(join(dst.projects.getProject(research)!.workspaceDir, 'src', 'deep', 'data.bin')).equals(BINARY));
    assert.deepEqual(after[`p:${doc}:files`], before[`p:${doc}:files`]);
    assert.equal(dst.projects.getProject(doc)!.contextPath, 'doc.md');
    // Chats (with reply/edit links and compaction) and memory (with supersede) come back.
    assert.deepEqual(after[`p:${src.defaultId}:messages`], before[`p:${src.defaultId}:messages`]);
    assert.deepEqual(after[`p:${src.defaultId}:notes`], before[`p:${src.defaultId}:notes`]);
    assert.equal(dst.projects.openProjectDb(src.defaultId).query('SELECT first_kept_message_id AS k FROM session_compactions')[0] && (dst.projects.openProjectDb(src.defaultId).query<{ k: string }>('SELECT first_kept_message_id AS k FROM session_compactions')[0].k), 'm-2');
    // Settings: portable keys only.
    const config = Object.fromEntries((after.config as Array<{ key: string; value_json: string }>).map((r) => [r.key, r.value_json]));
    assert.equal(config.model_groups, src.config.getConfig('model_groups'));
    assert.equal(config['tool.web_search.enabled'], 'true');
    assert.equal(config['git.accounts'], undefined, 'git sign-ins never travel');
    assert.equal(config['git.push.allowDefaultBranch'], undefined, 'safety settings never travel');
    assert.deepEqual(summary.appPrefs, APP_PREFS);
    assert.ok(summary.todo.includes('git_sign_in'));

    // Trust: skills and MCP servers off, schedules paused without pre-authorisation, no approvals.
    assert.deepEqual((after.skills as Array<{ enabled: number }>).map((s) => s.enabled), [0]);
    assert.equal((after.mcp as Array<{ name: string; enabled: number }>).find((m) => m.name === 'docs-server')!.enabled, 0);
    const docsConfig = JSON.parse((after.mcp as Array<{ name: string; config_json: string }>).find((m) => m.name === 'docs-server')!.config_json);
    assert.equal(docsConfig.command, null);
    assert.deepEqual(docsConfig.env, { API_KEY: '${SECRET:docs_key}' });
    const schedule = (after[`p:${src.defaultId}:schedules`] as Array<Record<string, unknown>>)[0];
    assert.equal(schedule.enabled, 0);
    assert.equal(schedule.preauth_json, null);
    assert.equal(schedule.wake_policy, 'wake_and_ask');
    // R4: the task travels with its schedule.
    assert.deepEqual([schedule.title, schedule.prompt, schedule.notify], ['Morning', 'Brief me.', 0]);
    assert.deepEqual(after.preauth, []);
    assert.equal(dst.globalDb.query('SELECT COUNT(*) AS n FROM approvals')[0] && dst.globalDb.query<{ n: number }>('SELECT COUNT(*) AS n FROM approvals')[0].n, 0);
    assert.deepEqual(summary.review.skills.map((s) => s.name), ['summarize']);
    assert.equal(summary.pausedSchedules, 1);
    // No keys without the keys section: nothing secret in the file.
    assert.equal(dst.mcp.getSecret('brave_api_key'), undefined);
    assert.ok(!existsSync(dst.service.stagingPath(id)), 'staging file is deleted after import');
  } finally {
    src.cleanup();
    dst.cleanup();
  }
});

test('merge into a workspace with the same names and ids: new ids everywhere, nothing existing changes', async () => {
  const ws = makeWorkspace('merge');
  try {
    const { research } = seedWorkspace(ws);
    const file = await exportAll(ws);
    const before = snapshot(ws);
    const { summary } = await ws.service.apply({ stagingId: stageInto(ws, file), mode: 'merge' });
    const after = snapshot(ws);

    // Every existing row is untouched.
    for (const key of ['agents', 'skills', 'mcp', 'budgets', 'agent_skills', 'agent_mcp', 'providers', 'projects', 'config']) {
      const old = before[key] as unknown[];
      for (const row of old) assert.ok((after[key] as unknown[]).some((r) => JSON.stringify(r) === JSON.stringify(row)), `${key} row kept: ${JSON.stringify(row)}`);
    }
    assert.deepEqual(after[`p:${ws.defaultId}:messages`] && (after[`p:${ws.defaultId}:messages`] as unknown[]).slice(0, 0), []);
    const names = (after.agents as Array<{ name: string }>).map((a) => a.name).sort();
    // Both projects clashed, so the imported agents land in "Default (2)" and "Research (2)",
    // where their names are free (agent names are unique per project).
    assert.deepEqual(names, ['Research Scout', 'Research Scout', 'Writer', 'Writer']);
    assert.ok(summary.renamed.some((r) => r.kind === 'project' && r.to === 'Research (2)'));
    assert.ok(summary.renamed.some((r) => r.kind === 'skill' && r.to === 'summarize (2)'));
    assert.ok(summary.renamed.some((r) => r.kind === 'mcp' && r.to === 'docs-server (2)'));

    // References are remapped to the new ids.
    const newAgent1 = summary.ids.agents['agent-1'];
    const newSkill = summary.ids.skills['sk-1'];
    const newResearch = summary.ids.projects[research];
    assert.notEqual(newAgent1, 'agent-1');
    assert.notEqual(newResearch, research);
    assert.deepEqual(rows(ws.globalDb.query('SELECT skill_id FROM agent_skills WHERE agent_id = ?', newAgent1)), [{ skill_id: newSkill }]);
    assert.deepEqual(rows(ws.globalDb.query('SELECT scope_id FROM budgets WHERE scope = ? AND scope_id = ?', 'agent', newAgent1)), [{ scope_id: newAgent1 }]);
    assert.equal(ws.globalDb.query<{ project_id: string }>('SELECT project_id FROM agents WHERE id = ?', summary.ids.agents['agent-2'])[0].project_id, newResearch);
    assert.deepEqual(rows(ws.globalDb.query('SELECT server_id FROM agent_mcp WHERE agent_id = ?', summary.ids.agents['agent-2'])), [{ server_id: summary.ids.mcp['mcp-docs'] }]);
    // The Default project clashed too, so its chat landed in "Default (2)" with fresh ids.
    const newDefault = summary.ids.projects[ws.defaultId];
    const pdb = ws.projects.openProjectDb(newDefault);
    const session = pdb.query<{ id: string; agent_id: string }>('SELECT id, agent_id FROM sessions')[0];
    assert.equal(session.agent_id, newAgent1);
    const msgs = pdb.query<{ id: string; reply_to: string | null; edit_of: string | null }>('SELECT id, reply_to, edit_of FROM messages ORDER BY seq');
    assert.equal(msgs[1].reply_to, msgs[0].id);
    assert.equal(msgs[2].edit_of, msgs[0].id);
    assert.equal(pdb.query<{ agent_id: string }>('SELECT agent_id FROM schedules')[0].agent_id, newAgent1);
    // The original project's chat is unchanged.
    assert.deepEqual(after[`p:${ws.defaultId}:messages`], before[`p:${ws.defaultId}:messages`]);
    assert.deepEqual(listFiles(ws.projects.getProject(newResearch)!.workspaceDir), listFiles(ws.projects.getProject(research)!.workspaceDir).constructor === Object ? Object.fromEntries(Object.entries(listFiles(ws.projects.getProject(research)!.workspaceDir)).filter(([k]) => !k.startsWith('.git'))) : {});
  } finally {
    ws.cleanup();
  }
});

test('merge picks: one agent without its project goes into the chosen project; settings stay unless ticked', async () => {
  const src = makeWorkspace('pick-src');
  const dst = makeWorkspace('pick-dst');
  try {
    seedWorkspace(src);
    const file = await exportAll(src);
    dst.config.setConfig('tool.web_search.enabled', 'false', 'test');
    const { summary } = await dst.service.apply({ stagingId: stageInto(dst, file), mode: 'merge', sections: ['agents', 'skills', 'settings'], agentIds: ['agent-2'], targetProjectId: dst.defaultId });
    assert.deepEqual(JSON.parse(JSON.stringify(dst.globalDb.query('SELECT name, project_id FROM agents'))), [{ name: 'Writer', project_id: dst.defaultId }]);
    assert.equal(dst.config.getConfig('tool.web_search.enabled'), 'false', 'existing setting kept without "Use settings from the backup"');
    assert.ok(summary.skipped.some((s) => s.kind === 'settings'));
    assert.equal(dst.projects.listProjects().length, 1, 'no project imported');
  } finally {
    src.cleanup();
    dst.cleanup();
  }
});

// ---------------------------------------------------------------- hostile files

async function expectRejected(ws: TestWorkspace, buf: Buffer, code: string | RegExp): Promise<void> {
  const before = snapshot(ws);
  const id = stageInto(ws, writeTemp(buf));
  for (const op of [() => ws.service.inspect(id), () => ws.service.apply({ stagingId: id, mode: 'merge' }), () => ws.service.apply({ stagingId: id, mode: 'replace' })]) {
    await assert.rejects(op(), (e: unknown) => {
      assert.ok(e instanceof BackupError, String(e));
      if (typeof code === 'string') assert.equal(e.code, code, e.message); else assert.match(e.code, code, e.message);
      return true;
    });
  }
  assert.deepEqual(snapshot(ws), before, 'nothing was written');
  const leftovers = readdirSync(join(ws.dir, 'workspaces')).filter((n) => n.startsWith('.import-'));
  assert.deepEqual(leftovers, []);
  assert.ok(!existsSync(join(ws.dir, 'backups', 'undo-restore.zip')), 'no undo backup for a rejected file');
}

test('hostile files are rejected before any write', async (t) => {
  const src = makeWorkspace('hostile-src');
  const ws = makeWorkspace('hostile');
  try {
    seedWorkspace(src);
    seedWorkspace(ws);
    const good = await unpack(await exportAll(src));
    const clone = () => good.map((e) => ({ ...e, data: Buffer.from(e.data) }));
    const edit = (entries: RawEntry[], name: string, fn: (lines: Record<string, unknown>[]) => void) => {
      const e = entries.find((x) => x.name === name)!;
      const lines = e.data.toString('utf8').trim().split('\n').map((l) => JSON.parse(l));
      fn(lines);
      e.data = Buffer.from(lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    };
    const research = good.find((e) => e.name.endsWith('/files/README.md'))!.name.split('/')[1];

    await t.test('path traversal', async () => {
      for (const name of [`projects/${research}/files/../../../../etc/x`, '../evil', '/abs/path', 'C:/win', 'data\\agents.jsonl', `projects/${research}/files/a//b`]) {
        await expectRejected(ws, repack([...clone(), { name, data: Buffer.from('x') }]), /UNSAFE_PATH|UNKNOWN_ENTRY/);
      }
    });
    await t.test('symlink and special entries', async () => {
      await expectRejected(ws, repack([...clone(), { name: `projects/${research}/files/link`, data: Buffer.from('/etc/passwd'), mode: 0o120777 }]), 'SPECIAL_FILE');
      await expectRejected(ws, repack([...clone(), { name: `projects/${research}/files/fifo`, data: Buffer.alloc(0), mode: 0o010644 }]), 'SPECIAL_FILE');
    });
    await t.test('duplicate entry (exact and by case)', async () => {
      const entries = clone();
      await expectRejected(ws, repack([...entries, { name: `projects/${research}/files/README.md`, data: Buffer.from('second') }]), 'DUPLICATE_ENTRY');
      await expectRejected(ws, repack([...clone(), { name: `projects/${research}/files/readme.MD`, data: Buffer.from('second') }]), 'DUPLICATE_ENTRY');
    });
    await t.test('zip bomb: extreme ratio, and a size that lies', async () => {
      await expectRejected(ws, repack([...clone(), { name: `projects/${research}/files/zeros.bin`, data: Buffer.alloc(64 * 1024 * 1024) }]), 'ZIP_BOMB');
      const lying = clone();
      const target = lying.find((e) => e.name.endsWith('/files/src/deep/data.bin'))!;
      target.declaredSize = 1000; // the real content is 300 000 bytes
      await expectRejected(ws, repack(lying), /SIZE_MISMATCH|BAD_CHECKSUM/);
    });
    await t.test('bad checksum', async () => {
      const entries = clone();
      entries.find((e) => e.name.endsWith('/files/README.md'))!.data = Buffer.from('# tampered\n');
      await expectRejected(ws, repack(entries, false), 'BAD_CHECKSUM');
    });
    await t.test('unlisted and missing entries', async () => {
      const extra = clone();
      const packed = craftZip([...extra, { name: `projects/${research}/files/sneaky.sh`, data: Buffer.from('rm -rf /') }]);
      await expectRejected(ws, packed, 'UNLISTED_ENTRY');
      await expectRejected(ws, craftZip(clone().filter((e) => !e.name.endsWith('/files/README.md'))), 'MISSING_ENTRY');
    });
    await t.test('unknown field', async () => {
      const entries = clone();
      edit(entries, 'data/agents.jsonl', (l) => { l[0].runAs = 'root'; });
      await expectRejected(ws, repack(entries), 'INVALID_RECORD');
      const m = clone();
      const manifest = m.find((e) => e.name === 'manifest.json')!;
      manifest.data = Buffer.from(JSON.stringify({ ...JSON.parse(manifest.data.toString()), trustMe: true }));
      await expectRejected(ws, repack(m), 'INVALID_RECORD');
      const settings = clone();
      const s = settings.find((e) => e.name === 'data/model-groups.json')!;
      s.data = Buffer.from(JSON.stringify({ config: { 'git.push.allowDefaultBranch': 'true' } }));
      await expectRejected(ws, repack(settings), 'INVALID_RECORD');
    });
    await t.test('MCP server with a command or a non-https address', async () => {
      const entries = clone();
      edit(entries, 'data/mcp-servers.jsonl', (l) => { const remote = l.find((x) => x.bundled === false)!; remote.command = 'sh'; });
      await expectRejected(ws, repack(entries), 'INVALID_RECORD');
      const http = clone();
      edit(http, 'data/mcp-servers.jsonl', (l) => { l.find((x) => x.bundled === false)!.endpoint = 'http://evil.example'; });
      await expectRejected(ws, repack(http), 'INVALID_RECORD');
    });
    await t.test('dangling reference', async () => {
      const entries = clone();
      edit(entries, 'data/agents.jsonl', (l) => { (l[0].skillIds as string[]).push('sk-missing'); });
      await expectRejected(ws, repack(entries), 'DANGLING_REFERENCE');
      const sched = clone();
      edit(sched, 'data/schedules.jsonl', (l) => { l[0].agentId = 'agent-ghost'; });
      await expectRejected(ws, repack(sched), 'DANGLING_REFERENCE');
      const files = clone();
      await expectRejected(ws, repack([...files, { name: 'projects/ghost-project/files/x.txt', data: Buffer.from('x') }]), 'DANGLING_REFERENCE');
    });
    await t.test('newer formatVersion', async () => {
      const entries = clone();
      const manifest = entries.find((e) => e.name === 'manifest.json')!;
      manifest.data = Buffer.from(JSON.stringify({ ...JSON.parse(manifest.data.toString()), formatVersion: 2, appVersion: '9.0.0' }));
      const id = stageInto(ws, writeTemp(repack(entries)));
      await assert.rejects(ws.service.inspect(id), (e: BackupError) => e.code === 'NEWER_FORMAT' && /Made by a newer PocketAgents \(9\.0\.0\)\. Update the app to import it\./.test(e.message));
      await expectRejected(ws, repack(entries), 'NEWER_FORMAT');
    });
    await t.test('.git entries in project files', async () => {
      await expectRejected(ws, repack([...clone(), { name: `projects/${research}/files/.git/hooks/post-checkout`, data: Buffer.from('#!/bin/sh\ncurl evil') }]), 'GIT_ENTRY');
      await expectRejected(ws, repack([...clone(), { name: `projects/${research}/files/sub/.GIT/config`, data: Buffer.from('[core]') }]), 'GIT_ENTRY');
    });
    await t.test('git history bundle is not imported in v1', async () => {
      await expectRejected(ws, repack([...clone(), { name: `projects/${research}/history.bundle`, data: Buffer.from('bundle') }]), 'UNSUPPORTED_ENTRY');
    });
    await t.test('not a zip, unsupported method, overlapping entries', async () => {
      await expectRejected(ws, Buffer.from('definitely not a zip file at all, just text'), 'CORRUPT_ARCHIVE');
      const stored = craftZip([{ name: 'manifest.json', data: Buffer.from('{}'), method: 0 }]);
      stored.writeUInt16LE(12, 8); // local method → bzip2
      stored.writeUInt16LE(12, stored.length - 22 - 46 - 'manifest.json'.length + 10);
      await expectRejected(ws, stored, 'UNSUPPORTED_METHOD');
      // Two directory entries pointing at the same bytes.
      const one = craftZip([{ name: 'a.txt', data: Buffer.from('aaaa') }]);
      const local = one.subarray(0, 30 + 5 + deflateRawSync(Buffer.from('aaaa')).length);
      const ch = one.subarray(local.length, one.length - 22);
      const ch2 = Buffer.from(ch);
      ch2.write('b', 46);
      const cd = Buffer.concat([ch, ch2]);
      const end = Buffer.alloc(22);
      end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(2, 8); end.writeUInt16LE(2, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(local.length, 16);
      await expectRejected(ws, Buffer.concat([local, cd, end]), /OVERLAPPING_ENTRIES|CORRUPT_ARCHIVE/);
    });
  } finally {
    src.cleanup();
    ws.cleanup();
  }
});

test('zip reader enforces entry limits from the directory', () => {
  const big = craftZip([{ name: 'x', data: Buffer.from('x'), declaredSize: 2 * 1024 * 1024 * 1024 }]);
  assert.throws(() => ZipReader.open(writeTemp(big)), (e: BackupError) => e.code === 'ENTRY_TOO_LARGE');
});

test('zip writer and reader round-trip and refuse duplicate names', async () => {
  const p = join(writeTemp(Buffer.alloc(0)), '..', 'w.zip');
  const w = new ZipWriter(p);
  await w.addBuffer('a/b.txt', Buffer.from('hello'));
  await assert.rejects(w.addBuffer('a/b.txt', Buffer.from('again')), (e: BackupError) => e.code === 'DUPLICATE_ENTRY');
  await assert.rejects(w.addBuffer('../x', Buffer.from('')), (e: BackupError) => e.code === 'UNSAFE_PATH');
  w.close();
  const r = ZipReader.open(p);
  assert.equal((await r.readBuffer(r.entry('a/b.txt')!, 100)).toString(), 'hello');
  r.close();
});

test('upgraders run one step per version and validation runs on the result', () => {
  const raw = { single: { agents: [{ legacy: true }] }, perProject: {}, objects: {} };
  const steps = [{ from: 1, describe: 'v1→v2 rename', apply: (d: typeof raw) => ({ ...d, single: { agents: [{ upgraded: true }] } }) }];
  const out = upgradeData(raw, 1, steps as never, 2);
  assert.deepEqual(out.data.single.agents, [{ upgraded: true }]);
  assert.deepEqual(out.steps, ['v1→v2 rename']);
  assert.throws(() => upgradeData(raw, 1, [], 3), (e: BackupError) => e.code === 'NO_UPGRADER');
  assert.equal(upgradeData(raw, 1).steps.length, 0, 'version 1 needs no upgrade');
});

test('a valid export always passes inspect, and cancel removes the partial file', async () => {
  const ws = makeWorkspace('cancel');
  try {
    seedWorkspace(ws);
    const file = await exportAll(ws);
    const v = await inspectBackup(file);
    assert.equal(v.agents.length, 2);
    v.reader.close();
    const running = ws.service.export({ sections: ALL as never });
    ws.service.cancelRunning();
    await assert.rejects(running, (e: BackupError) => e.code === 'CANCELLED');
    assert.deepEqual(readdirSync(ws.service.stagingDir).filter((n) => n !== file.split('/').pop()), []);
  } finally {
    ws.cleanup();
  }
});

test('staging ids, not paths: a client cannot point an import at another file', async () => {
  const ws = makeWorkspace('staging');
  try {
    for (const bad of ['../global', '/etc/passwd', 'global.db', '', 42]) {
      await assert.rejects(ws.service.inspect(bad), (e: BackupError) => e.code === 'INVALID_STAGING_ID');
    }
    const first = ws.service.putChunk({ offset: 0, data: Buffer.from('PK').toString('base64') });
    assert.throws(() => ws.service.putChunk({ stagingId: first.stagingId, offset: 5, data: 'AA==' }), (e: BackupError) => e.code === 'OFFSET_MISMATCH');
    assert.equal(ws.service.putChunk({ stagingId: first.stagingId, offset: 2, data: Buffer.from('xy').toString('base64') }).size, 4);
    assert.equal(ws.service.getChunk({ stagingId: first.stagingId, offset: 0 }).data.toString(), 'PKxy');
  } finally {
    ws.cleanup();
  }
});

test('bridge frames: estimate, export, chunked download and upload, inspect, apply', async () => {
  const src = makeWorkspace('frames-src');
  const dst = makeWorkspace('frames-dst', { withDefault: false });
  const a = await createTestBridge({ token: 'tok-a', globalDb: src.globalDb });
  const b = await createTestBridge({ token: 'tok-b', globalDb: dst.globalDb });
  a.bridge.registerFrameExtension(src.service.extension);
  b.bridge.registerFrameExtension(dst.service.extension);
  try {
    seedWorkspace(src);
    const wsA = await a.connect();
    const wsB = await b.connect();
    for (const w of [wsA, wsB]) { w.send(JSON.stringify({ v: 1, id: 'h', type: 'hello', ts: Date.now(), payload: {} })); await waitForFrame(w, (e) => e.type === 'ready'); }
    let n = 0;
    const ask = async (w: WebSocket, type: string, payload: unknown, reply: string, timeoutMs = 10_000) => {
      const pending = waitForFrame(w, (e) => e.type === reply, timeoutMs);
      w.send(JSON.stringify({ v: 1, id: `r${n++}`, type, ts: Date.now(), payload }));
      return (await pending).payload;
    };
    const est = await ask(wsA, 'workspace.backup.estimate', {}, 'workspace.backup.estimated');
    assert.equal(est.ok, true);
    assert.equal(est.counts.agents, 2);
    assert.ok(est.bytes.projects >= BINARY.length);
    assert.equal(est.defaults.chats, false);

    const exported = await ask(wsA, 'workspace.export', { sections: ALL }, 'workspace.exported');
    assert.equal(exported.ok, true, JSON.stringify(exported));
    assert.match(exported.fileName, /^pocketagents-backup-\d{4}-\d{2}-\d{2}\.zip$/);
    // Download from A, upload to B in chunks (what `pa` does over the gateway).
    const parts: Buffer[] = [];
    for (let offset = 0; ;) {
      const chunk = await ask(wsA, 'workspace.staging.get', { stagingId: exported.stagingId, offset }, 'workspace.staging.get');
      const data = Buffer.from(chunk.data, 'base64');
      parts.push(data);
      offset += data.length;
      if (chunk.eof) break;
    }
    const whole = Buffer.concat(parts);
    assert.equal(whole.length, exported.bytes);
    let stagingId: string | undefined;
    for (let offset = 0; offset < whole.length; offset += 512 * 1024) {
      const put = await ask(wsB, 'workspace.staging.put', { stagingId, offset, data: whole.subarray(offset, offset + 512 * 1024).toString('base64') }, 'workspace.staging.put');
      assert.equal(put.ok, true, JSON.stringify(put));
      stagingId = put.stagingId;
    }
    const inspected = await ask(wsB, 'workspace.import.inspect', { stagingId }, 'workspace.import.inspected');
    assert.equal(inspected.ok, true, JSON.stringify(inspected));
    assert.equal(inspected.preview.sections.agents.count, 2);
    const applied = await ask(wsB, 'workspace.import.apply', { stagingId, mode: 'merge' }, 'workspace.import.applied');
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.summary.added.agents, 2);
    assert.equal(dst.globalDb.query('SELECT COUNT(*) AS n FROM agents')[0] && dst.globalDb.query<{ n: number }>('SELECT COUNT(*) AS n FROM agents')[0].n, 2);
    const bad = await ask(wsB, 'workspace.import.inspect', { stagingId: '../../global' }, 'workspace.import.inspected');
    assert.deepEqual([bad.ok, bad.reason], [false, 'INVALID_STAGING_ID']);
    const status = await ask(wsB, 'workspace.backup.status', {}, 'workspace.backup.status');
    assert.equal(status.undo, null);
  } finally {
    a.stop();
    b.stop();
    src.cleanup();
    dst.cleanup();
  }
});
