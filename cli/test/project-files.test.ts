import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { MockGateway, harness } from './helpers.ts';
import { httpsRemoteUrl } from '../src/commands/project-files.ts';

/** In-memory project files behind the mock gateway, mirroring runtime/src/projects/files.ts. */
function withProjectFiles(gw: MockGateway) {
  const files = new Map<string, Map<string, Buffer>>();
  const meta = new Map<string, { type: string; contextPath?: string; committed?: string }>();
  gw.on('projects.create', (p) => {
    const project = { id: `pr-${gw.state.projects.length}`, name: p.name, type: p.type };
    gw.state.projects.push(project);
    files.set(project.id, new Map());
    meta.set(project.id, { type: p.type });
    return { type: 'projects.created', payload: { ok: true, project } };
  });
  gw.on('projects.files.put', (p) => {
    const store = files.get(p.projectId);
    if (!store) return { type: 'projects.files.put', payload: { ok: false, reason: 'PROJECT_NOT_FOUND' } };
    const prev = store.get(p.path) ?? Buffer.alloc(0);
    if (p.offset !== 0 && p.offset !== prev.length) return { type: 'projects.files.put', payload: { ok: false, reason: 'OFFSET_MISMATCH' } };
    const next = Buffer.concat([p.offset === 0 ? Buffer.alloc(0) : prev, Buffer.from(p.data, 'base64')]);
    store.set(p.path, next);
    return { type: 'projects.files.put', payload: { ok: true, path: p.path, size: next.length } };
  });
  gw.on('projects.import.finish', (p) => {
    const m = meta.get(p.projectId)!;
    if (m.type === 'single_file') m.contextPath = p.contextPath; else m.committed = p.message;
    return { type: 'projects.import.finished', payload: { ok: true, projectId: p.projectId, ...(m.type === 'git_repo' ? { commit: 'a'.repeat(40) } : { contextPath: p.contextPath }), ...(p.remoteUrl ? { remote: { name: 'origin', url: p.remoteUrl, host: new URL(p.remoteUrl).host } } : {}) } };
  });
  gw.on('projects.files.list', (p) => ({ type: 'projects.files.list', payload: { ok: true, type: meta.get(p.projectId)?.type ?? 'notes_only', files: [...(files.get(p.projectId) ?? new Map()).entries()].map(([path, b]) => ({ path, size: b.length })), truncated: false } }));
  gw.on('projects.files.get', (p) => {
    const b = files.get(p.projectId)?.get(p.path);
    if (!b) return { type: 'projects.files.get', payload: { ok: false, reason: 'NOT_FOUND' } };
    const chunk = b.subarray(p.offset, p.offset + p.length);
    return { type: 'projects.files.get', payload: { ok: true, path: p.path, offset: p.offset, size: b.length, eof: p.offset + chunk.length >= b.length, data: chunk.toString('base64') } };
  });
  return { files, meta };
}

function sampleFolder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pa-import-'));
  mkdirSync(join(dir, 'docs'));
  mkdirSync(join(dir, 'node_modules', 'x'), { recursive: true });
  mkdirSync(join(dir, '.git'));
  writeFileSync(join(dir, 'README.md'), '# Notes\n');
  writeFileSync(join(dir, 'docs', 'plan.md'), 'step 1\n');
  writeFileSync(join(dir, '.env'), 'SECRET=1\n');
  writeFileSync(join(dir, 'node_modules', 'x', 'index.js'), '');
  writeFileSync(join(dir, '.git', 'HEAD'), 'ref: x');
  writeFileSync(join(dir, 'build.log'), 'noise');
  const big = Buffer.alloc(512 * 1024 * 2 + 7);
  for (let i = 0; i < big.length; i++) big[i] = i % 251;
  writeFileSync(join(dir, 'docs', 'big.bin'), big);
  return dir;
}

test('project import uploads a folder in chunks, skips junk and secrets, commits it', async () => {
  const gw = await new MockGateway().start();
  const { files, meta } = withProjectFiles(gw);
  const h = harness(gw);
  const dir = sampleFolder();
  try {
    const r = await h.pa(['project', 'import', dir, '--name', 'Laptop notes', '--exclude', '*.log', '--switch', '--json']);
    assert.equal(r.code, 0, r.stderr);
    const store = files.get(r.json.project.id)!;
    assert.deepEqual([...store.keys()].sort(), ['README.md', 'docs/big.bin', 'docs/plan.md']);
    assert.ok(store.get('docs/big.bin')!.equals(readFileSync(join(dir, 'docs', 'big.bin'))));
    assert.equal(gw.sent('projects.files.put').filter((f) => f.payload.path === 'docs/big.bin').length, 3, 'three 512 KiB chunks');
    assert.ok(r.json.skipped.includes('.env') && r.json.skipped.includes('node_modules') && r.json.skipped.includes('build.log'));
    assert.equal(meta.get(r.json.project.id)!.type, 'git_repo');
    assert.match(meta.get(r.json.project.id)!.committed!, /^Import pa-import-/);
    assert.equal(r.json.switched, true);
    assert.equal(gw.sent('projects.switch').length, 1);
  } finally { gw.stop(); h.cleanup(); rmSync(dir, { recursive: true, force: true }); }
});

test('httpsRemoteUrl: https form without credentials, null when there is none', () => {
  assert.equal(httpsRemoteUrl('https://github.com/octo/demo.git'), 'https://github.com/octo/demo.git');
  assert.equal(httpsRemoteUrl('https://hasan:ghp_secret123@github.com/octo/demo.git'), 'https://github.com/octo/demo.git');
  assert.equal(httpsRemoteUrl('git@github.com:octo/demo.git'), 'https://github.com/octo/demo.git');
  assert.equal(httpsRemoteUrl('ssh://git@github.com:22/octo/demo.git'), 'https://github.com/octo/demo.git');
  assert.equal(httpsRemoteUrl('https://gitlab.com/g/sub/repo?x=1#y'), 'https://gitlab.com/g/sub/repo');
  for (const bad of ['', '/srv/git/repo.git', '../other', 'file:///tmp/repo', 'C:\\repos\\x', 'https://github.com/', 'not a url']) {
    assert.equal(httpsRemoteUrl(bad), null, bad);
  }
});

test('project import of a git repository carries its origin (credentials removed) to the phone', async () => {
  const gw = await new MockGateway().start();
  withProjectFiles(gw);
  const h = harness(gw);
  const dir = mkdtempSync(join(tmpdir(), 'flavorindex-v2-'));
  try {
    writeFileSync(join(dir, 'README.md'), '# Flavor index\n');
    execFileSync('git', ['init', '--quiet', dir]);
    execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', 'https://hasan:ghp_secret123@github.com/octo/flavorindex-v2.git']);
    const r = await h.pa(['project', 'import', dir, '--name', 'flavorindex-v2']);
    assert.equal(r.code, 0, r.stderr);
    const finish = gw.sent('projects.import.finish')[0].payload;
    assert.equal(finish.remoteUrl, 'https://github.com/octo/flavorindex-v2.git');
    assert.ok(!JSON.stringify(gw.sent('projects.import.finish')).includes('ghp_secret123'));
    assert.match(r.stdout, /Origin: https:\/\/github\.com\/octo\/flavorindex-v2\.git/);
    assert.ok(!r.stdout.includes('ghp_secret123'));

    // A subfolder is not the repository: its parent's origin is not carried.
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'sub', 'a.md'), 'a\n');
    const sub = await h.pa(['project', 'import', join(dir, 'sub'), '--name', 'sub only', '--json']);
    assert.equal(sub.code, 0, sub.stderr);
    assert.equal(gw.sent('projects.import.finish')[1].payload.remoteUrl, undefined);
    assert.equal(sub.json.origin, null);
  } finally { gw.stop(); h.cleanup(); rmSync(dir, { recursive: true, force: true }); }
});

test('project import of one file makes a single_file document project', async () => {
  const gw = await new MockGateway().start();
  const { meta } = withProjectFiles(gw);
  const h = harness(gw);
  const dir = mkdtempSync(join(tmpdir(), 'pa-doc-'));
  try {
    writeFileSync(join(dir, 'spec.md'), '# Spec\n');
    const r = await h.pa(['project', 'import', join(dir, 'spec.md')]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /into spec \(single_file\)/);
    assert.match(r.stdout, /spec\.md in every prompt/);
    const created = gw.sent('projects.create')[0].payload;
    assert.deepEqual(created, { name: 'spec', type: 'single_file' });
    assert.equal([...meta.values()][0].contextPath, 'spec.md');
  } finally { gw.stop(); h.cleanup(); rmSync(dir, { recursive: true, force: true }); }
});

test('project import refuses an existing name (5) and reports a broken upload as partial (8)', async () => {
  const gw = await new MockGateway().start();
  withProjectFiles(gw);
  const h = harness(gw);
  const dir = sampleFolder();
  try {
    assert.equal((await h.pa(['project', 'import', dir, '--name', 'Default'])).code, 5);
    gw.on('projects.files.put', () => ({ type: 'projects.files.put', payload: { ok: false, reason: 'FILE_TOO_LARGE', message: 'files are at most 50 MB' } }));
    const r = await h.pa(['project', 'import', dir, '--name', 'Broken']);
    assert.equal(r.code, 8, r.stderr);
    assert.match(r.stderr, /stopped after 0 of 4 files/);
    assert.equal((await h.pa(['project', 'import', join(dir, 'missing')])).code, 1);
    assert.equal((await h.pa(['project', 'import', dir, '--name', 'Tiny', '--max-size', '1'])).code, 2);
  } finally { gw.stop(); h.cleanup(); rmSync(dir, { recursive: true, force: true }); }
});

test('project export downloads every file, and will not write into a non-empty folder without --force', async () => {
  const gw = await new MockGateway().start();
  withProjectFiles(gw);
  const h = harness(gw);
  const dir = sampleFolder();
  const out = mkdtempSync(join(tmpdir(), 'pa-export-'));
  try {
    assert.equal((await h.pa(['project', 'import', dir, '--name', 'Round trip'])).code, 0);
    const target = join(out, 'copy');
    const r = await h.pa(['project', 'export', 'Round trip', target, '--json']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.files, 4); // build.log is only skipped with --exclude
    assert.equal(readFileSync(join(target, 'docs', 'plan.md'), 'utf8'), 'step 1\n');
    assert.ok(readFileSync(join(target, 'docs', 'big.bin')).equals(readFileSync(join(dir, 'docs', 'big.bin'))));
    assert.equal((await h.pa(['project', 'export', 'Round trip', target])).code, 5);
    assert.equal((await h.pa(['project', 'export', 'Round trip', target, '--force'])).code, 0);
    assert.equal((await h.pa(['project', 'export', 'nope', target])).code, 2);
  } finally { gw.stop(); h.cleanup(); rmSync(dir, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); }
});

test('project export refuses unsafe paths from the phone and symlinks in the target', async () => {
  const gw = await new MockGateway().start();
  const { files, meta } = withProjectFiles(gw);
  const h = harness(gw);
  const out = mkdtempSync(join(tmpdir(), 'pa-export-evil-'));
  try {
    gw.state.projects.push({ id: 'pr-evil', name: 'Evil', type: 'git_repo' });
    meta.set('pr-evil', { type: 'git_repo' });
    for (const bad of ['.git/config', '.GIT/hooks/post-checkout', '../outside.txt', 'a/../../x', 'D:/x', 'C:\\x', '/etc/x', 'a//b']) {
      files.set('pr-evil', new Map([[bad, Buffer.from('[core]\n\tfsmonitor = touch /tmp/pwned\n')]]));
      const target = join(out, `t-${Math.random()}`);
      const r = await h.pa(['project', 'export', 'Evil', target]);
      assert.equal(r.code, 7, `${bad}: ${r.stderr}`);
      assert.match(r.stderr, /unsafe path/);
    }
    // A link already inside the target folder is never written through.
    const linked = join(out, 'linked');
    const elsewhere = join(out, 'elsewhere');
    mkdirSync(linked); mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(linked, 'docs'));
    files.set('pr-evil', new Map([['docs/authorized_keys', Buffer.from('ssh-ed25519 AAAA')]]));
    const r = await h.pa(['project', 'export', 'Evil', linked, '--force']);
    assert.equal(r.code, 5, r.stderr);
    assert.equal(existsSync(join(elsewhere, 'authorized_keys')), false);
    // A phone that never says eof cannot write more than the listed size.
    files.set('pr-evil', new Map([['big.txt', Buffer.from('0123456789')]]));
    gw.on('projects.files.list', () => ({ type: 'projects.files.list', payload: { ok: true, type: 'git_repo', files: [{ path: 'big.txt', size: 4 }], nextCursor: null } }));
    gw.on('projects.files.get', (p) => ({ type: 'projects.files.get', payload: { ok: true, path: p.path, offset: p.offset, size: 10, eof: false, data: Buffer.from('0123456789').toString('base64') } }));
    const capped = join(out, 'capped');
    assert.equal((await h.pa(['project', 'export', 'Evil', capped])).code, 0);
    assert.equal(readFileSync(join(capped, 'big.txt'), 'utf8'), '0123');
  } finally { gw.stop(); h.cleanup(); rmSync(out, { recursive: true, force: true }); }
});

test('project export pages through long file lists', async () => {
  const gw = await new MockGateway().start();
  const { files, meta } = withProjectFiles(gw);
  const h = harness(gw);
  const out = mkdtempSync(join(tmpdir(), 'pa-export-pages-'));
  try {
    gw.state.projects.push({ id: 'pr-many', name: 'Many', type: 'git_repo' });
    meta.set('pr-many', { type: 'git_repo' });
    const store = new Map<string, Buffer>();
    for (let i = 0; i < 7; i++) store.set(`f${i}.txt`, Buffer.from(String(i)));
    files.set('pr-many', store);
    const all = [...store.keys()].sort();
    gw.on('projects.files.list', (p) => {
      const start = p.cursor ?? 0;
      const page = all.slice(start, start + 3).map((path) => ({ path, size: store.get(path)!.length }));
      return { type: 'projects.files.list', payload: { ok: true, type: 'git_repo', files: page, nextCursor: start + 3 < all.length ? start + 3 : null } };
    });
    const r = await h.pa(['project', 'export', 'Many', join(out, 'x'), '--json']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.files, 7);
    assert.equal(gw.sent('projects.files.list').length, 3);
  } finally { gw.stop(); h.cleanup(); rmSync(out, { recursive: true, force: true }); }
});

test('import rules match shared/protocol/import-rules.json', async () => {
  const { readFileSync } = await import('node:fs');
  const rules = await import('../../shared/validation/import-rules.ts');
  const shared = JSON.parse(readFileSync(new URL('../../shared/protocol/import-rules.json', import.meta.url), 'utf8')) as {
    excludes: string[]; chunkBytes: number; maxFileBytes: number; maxFiles: number; defaultMaxTotalBytes: number;
    cases: Array<{ path: string; excluded: boolean }>;
  };
  assert.deepEqual([...rules.IMPORT_EXCLUDES], shared.excludes);
  assert.equal(rules.IMPORT_CHUNK_BYTES, shared.chunkBytes);
  assert.equal(rules.IMPORT_MAX_FILE_BYTES, shared.maxFileBytes);
  assert.equal(rules.IMPORT_MAX_FILES, shared.maxFiles);
  assert.equal(rules.IMPORT_DEFAULT_MAX_TOTAL_BYTES, shared.defaultMaxTotalBytes);
  const excluded = rules.importExcludeMatcher(shared.excludes);
  for (const c of shared.cases) assert.equal(excluded(c.path), c.excluded, c.path);
});
