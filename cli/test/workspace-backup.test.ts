/**
 * `pa workspace export|import|undo` against the real runtime backup service (behind the
 * mock gateway): chunked transfer both ways, checksums, keys, dry run, replace and undo.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WebSocket } from 'ws';
import { MockGateway, harness } from './helpers.ts';

// Loaded at run time so the CLI's own typecheck never walks into the runtime sources.
const runtimeHelpers = new URL('../../runtime/test/helpers/workspace-backup.ts', import.meta.url).href;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const { makeWorkspace, seedWorkspace, PROVIDER_KEY } = (await import(runtimeHelpers)) as any;

const PASS = 'correct horse battery staple';

/** Routes workspace.* frames to a real WorkspaceBackupService, as the gateway would (a gateway connection). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function attach(gw: MockGateway, ws: any): string[] {
  const outbound: string[] = [];
  const types = ['workspace.backup.status', 'workspace.backup.estimate', 'workspace.export', 'workspace.export.keys', 'workspace.import.inspect',
    'workspace.import.apply', 'workspace.import.apply.keys', 'workspace.backup.cancel', 'workspace.backup.undo', 'workspace.staging.put', 'workspace.staging.get'];
  for (const type of types) {
    gw.on(type, (payload, _frame, socket: WebSocket) => {
      const conn = {
        send: (t: string, p: unknown) => { const text = JSON.stringify({ v: 1, id: 'x', type: t, ts: Date.now(), payload: p }); outbound.push(text); socket.send(text); },
        sendSensitive: (t: string, p: unknown) => { const text = JSON.stringify({ v: 1, id: 'x', type: t, ts: Date.now(), payload: p }); outbound.push(text); socket.send(text); },
        onClose: () => {}, isOpen: () => true, isGateway: () => true,
      };
      ws.service.extension.handleFrame(conn, type, payload);
      return null;
    });
  }
  gw.on('projects.list', () => ({ type: 'projects.list', payload: { projects: ws.projects.listProjects().map((p: { id: string; name: string; type: string }) => ({ id: p.id, name: p.name, type: p.type })) } }));
  return outbound;
}

async function setup(label: string, seed = true) {
  const gw = await new MockGateway().start();
  const phone = makeWorkspace(label);
  if (seed) seedWorkspace(phone);
  const outbound = attach(gw, phone);
  const h = harness(gw);
  const dir = mkdtempSync(join(tmpdir(), 'pa-ws-'));
  return { gw, phone, h, dir, outbound, done: () => { gw.stop(); h.cleanup(); phone.cleanup(); rmSync(dir, { recursive: true, force: true }); } };
}

const count = (phone: { globalDb: { query: <T>(sql: string) => T[] } }, table: string) => phone.globalDb.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)[0].n;

test('workspace export downloads the backup in chunks and checks it', async () => {
  const { gw, phone, h, dir, done } = await setup('export');
  try {
    const file = join(dir, 'b.zip');
    const r = await h.pa(['workspace', 'export', file, '--include', 'chats', '--json']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.equal(r.json.file, file);
    assert.ok(readFileSync(file).length === r.json.bytes);
    assert.equal(r.json.sections.chats.count, 1);
    assert.equal(r.json.sections.appPrefs, undefined, 'a computer has no Android preferences');
    assert.equal(r.json.keys, false);
    const exported = gw.sent('workspace.export')[0].payload;
    assert.ok(exported.sections.includes('chats') && !exported.sections.includes('memory'));
    assert.equal(exported.passphrase, undefined);
    assert.ok(gw.sent('workspace.staging.get').length >= 1);
    assert.deepEqual(readdirSync(phone.service.stagingDir), [], 'the phone deleted its copy');
    // An existing file is not replaced without --force.
    const again = await h.pa(['workspace', 'export', file]);
    assert.equal(again.code, 5);
    assert.equal((await h.pa(['workspace', 'export', file, '--force'])).code, 0);
    assert.equal((await h.pa(['workspace', 'export', file, '--force', '--include', 'bogus'])).code, 1);
  } finally { done(); }
});

test('workspace export --with-keys sends the passphrase once, over the admin:secrets frame', async () => {
  const { gw, h, dir, outbound, done } = await setup('keys');
  try {
    const file = join(dir, 'k.zip');
    const noTty = await h.pa(['workspace', 'export', file, '--with-keys']);
    assert.equal(noTty.code, 1, 'no terminal and no PA_BACKUP_PASSPHRASE');
    assert.match(noTty.stderr, /PA_BACKUP_PASSPHRASE/);
    const prompts: string[] = [];
    const mismatch = await h.pa(['workspace', 'export', file, '--with-keys'], { prompter: { interactive: true, secret: async (q: string) => { prompts.push(q); return prompts.length === 1 ? PASS : 'something else'; } } });
    assert.equal(mismatch.code, 2);
    const r = await h.pa(['workspace', 'export', file, '--with-keys', '--json'], { env: { PA_BACKUP_PASSPHRASE: PASS } });
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.equal(r.json.keys, true);
    assert.equal(gw.sent('workspace.export').length, 0);
    assert.equal(gw.sent('workspace.export.keys')[0].payload.passphrase, PASS);
    assert.ok(!r.stdout.includes(PASS) && !r.stderr.includes(PASS));
    assert.ok(!outbound.join('\n').includes(PROVIDER_KEY), 'key plaintext never crosses the gateway');
    assert.ok(!readFileSync(file).includes(Buffer.from(PROVIDER_KEY)));
  } finally { done(); }
});

test('workspace import: dry run, merge, wrong passphrase, skip keys', async () => {
  const src = await setup('imp-src');
  const dst = await setup('imp-dst', false);
  try {
    const file = join(src.dir, 'b.zip');
    assert.equal((await src.h.pa(['workspace', 'export', file, '--with-keys', '--include', 'chats,memory'], { env: { PA_BACKUP_PASSPHRASE: PASS } })).code, 0);

    const dry = await dst.h.pa(['workspace', 'import', file, '--dry-run', '--json']);
    assert.equal(dry.code, 0, dry.stderr + dry.stdout);
    assert.equal(dry.json.preview.sections.agents.count, 2);
    assert.equal(dry.json.preview.keys.present, true);
    assert.equal(count(dst.phone, 'agents'), 0, 'dry run changes nothing');
    assert.deepEqual(readdirSync(dst.phone.service.stagingDir), []);

    const wrong = await dst.h.pa(['workspace', 'import', file], { env: { PA_BACKUP_PASSPHRASE: 'not the passphrase' } });
    assert.equal(wrong.code, 2);
    assert.match(wrong.stderr, /Passphrase does not match/);
    assert.match(wrong.stderr, /--skip-keys/);
    assert.equal(count(dst.phone, 'agents'), 0);

    const noKeys = await dst.h.pa(['workspace', 'import', file, '--skip-keys', '--json']);
    assert.equal(noKeys.code, 0, noKeys.stderr + noKeys.stdout);
    assert.equal(noKeys.json.summary.added.agents, 2);
    assert.deepEqual(noKeys.json.keys, { providers: [], runtime: [] });
    assert.equal(dst.gw.sent('workspace.import.apply').at(-1)!.payload.skipKeys, true);
    assert.equal(dst.gw.sent('workspace.import.apply').at(-1)!.payload.passphrase, undefined);
    assert.deepEqual(noKeys.json.summary.review.skills.map((s: { name: string }) => s.name), ['summarize']);

    // Second time: everything clashes and is added under new names; with keys this time.
    const merged = await dst.h.pa(['workspace', 'import', file, '--json'], { env: { PA_BACKUP_PASSPHRASE: PASS } });
    assert.equal(merged.code, 0, merged.stderr + merged.stdout);
    assert.ok(merged.json.summary.renamed.length > 0);
    assert.deepEqual(merged.json.keys.providers, ['openrouter']);
    assert.ok(!merged.stdout.includes(PROVIDER_KEY), 'names only');
    assert.equal(count(dst.phone, 'agents'), 4);
  } finally { src.done(); dst.done(); }
});

test('workspace import --replace needs confirmation; undo puts the old workspace back', async () => {
  const src = await setup('rep-src');
  const dst = await setup('rep-dst', false);
  try {
    const file = join(src.dir, 'b.zip');
    assert.equal((await src.h.pa(['workspace', 'export', file])).code, 0);
    dst.phone.globalDb.run(`INSERT INTO agents (id, project_id, name, description, instructions, config_json, approval_mode, enabled, created_at, updated_at) VALUES ('mine', ?, 'Mine', '', 'x', '{}', 'ask_first', 1, 1, 1)`, dst.phone.defaultId);

    const refused = await dst.h.pa(['workspace', 'import', file, '--replace']);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /--yes/);
    assert.deepEqual(dst.phone.globalDb.query('SELECT id FROM agents').map((r: { id: string }) => r.id), ['mine']);
    assert.deepEqual(readdirSync(dst.phone.service.stagingDir), [], 'staging discarded');

    const replaced = await dst.h.pa(['workspace', 'import', file, '--replace', '--yes', '--json']);
    assert.equal(replaced.code, 0, replaced.stderr + replaced.stdout);
    assert.ok(replaced.json.undo.expiresAt > Date.now());
    assert.deepEqual(dst.phone.globalDb.query('SELECT id FROM agents ORDER BY id').map((r: { id: string }) => r.id), ['agent-1', 'agent-2']);
    assert.equal((await dst.h.pa(['workspace', 'status', '--json'])).json.undo !== null, true);

    const undone = await dst.h.pa(['workspace', 'undo', '--yes']);
    assert.equal(undone.code, 0, undone.stderr + undone.stdout);
    assert.deepEqual(dst.phone.globalDb.query('SELECT id FROM agents').map((r: { id: string }) => r.id), ['mine']);
    assert.equal((await dst.h.pa(['workspace', 'undo', '--yes'])).code, 5, 'nothing left to undo');
  } finally { src.done(); dst.done(); }
});

test('workspace import of a damaged file fails with nothing changed', async () => {
  const src = await setup('bad-src');
  const dst = await setup('bad-dst', false);
  try {
    const file = join(src.dir, 'b.zip');
    assert.equal((await src.h.pa(['workspace', 'export', file])).code, 0);
    const buf = readFileSync(file);
    // Inside the compressed data of the first entry (data/agents.jsonl: 30-byte local header + its
    // 17-byte name). A byte picked by position alone could land in a local-header size field,
    // which readers ignore in favour of the central directory.
    buf[30 + 'data/agents.jsonl'.length + 10] ^= 0xff;
    const bad = join(src.dir, 'bad.zip');
    writeFileSync(bad, buf);
    const r = await dst.h.pa(['workspace', 'import', bad]);
    assert.equal(r.code, 2, r.stderr);
    assert.match(r.stderr, /rejected this backup/);
    assert.equal(count(dst.phone, 'agents'), 0);
    assert.ok(!existsSync(join(dst.phone.dir, 'backups')));
    assert.equal((await dst.h.pa(['workspace', 'import', join(src.dir, 'missing.zip')])).code, 1);
    assert.equal((await dst.h.pa(['workspace', 'frobnicate'])).code, 1);
  } finally { src.done(); dst.done(); }
});
