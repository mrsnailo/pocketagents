import test from 'node:test';
import assert from 'node:assert';
import {
  MAX_SKILL_MD_BYTES,
  fetchSkillText,
  parseSkillFrontmatter,
  parseSkillLink,
  isPastedSkill,
  type FetchLike,
} from '../../src/skills/resolve.ts';
import { resolveSkillInput, previewPasted } from '../../src/skills/resolver.ts';
import { SkillResolveError } from '../../src/skills/resolve.ts';

// ── fixture plumbing ─────────────────────────────────────────────────────────

const API_BASE = 'https://api.github.test';
const RAW_BASE = 'https://raw.test';
const HUB_BASE = 'https://hub.test';

const FM = (name: string, description: string, extra = '') =>
  `---\nname: ${name}\ndescription: ${description}\n${extra}---\n# Body\nDo things.`;

interface Route {
  match: (url: URL) => boolean;
  status?: number;
  headers?: Record<string, string>;
  body: string | (() => string);
}

function fixtureFetch(routes: Route[], log: string[]): FetchLike {
  return (async (input: any) => {
    const url = typeof input === 'string' ? new URL(input) : (input as URL);
    log.push(url.toString());
    const route = routes.find((r) => r.match(url));
    if (!route) {
      return new Response('not found', { status: 404 });
    }
    const headers = new Headers(route.headers ?? {});
    const body = typeof route.body === 'function' ? route.body() : route.body;
    return new Response(body, { status: route.status ?? 200, headers });
  }) as unknown as FetchLike;
}

function githubRepoRoutes(opts: {
  owner: string;
  repo: string;
  sha: string;
  tree: Array<{ path: string; type: 'blob' | 'tree' }>;
  files: Record<string, string>;
  defaultBranch?: string;
}): Route[] {
  const { owner, repo, sha, tree, files } = opts;
  return [
    {
      match: (u) => u.host === 'api.github.test' && u.pathname === `/repos/${owner}/${repo}`,
      body: JSON.stringify({ default_branch: opts.defaultBranch ?? 'main' }),
    },
    {
      match: (u) => u.host === 'api.github.test' && u.pathname.startsWith(`/repos/${owner}/${repo}/commits/`),
      body: JSON.stringify({ sha }),
    },
    {
      match: (u) => u.host === 'api.github.test' && u.pathname === `/repos/${owner}/${repo}/git/trees/${sha}` && u.searchParams.get('recursive') === '1',
      body: JSON.stringify({ tree }),
    },
    ...Object.entries(files).map(([path, content]) => ({
      match: (u: URL) => u.host === 'raw.test' && u.pathname === `/${owner}/${repo}/${sha}/${path}`,
      body: content,
    })),
  ];
}

// ── §4.1 input rows ──────────────────────────────────────────────────────────

test('resolve: GitHub repo link lists every SKILL.md pinned at a SHA', async () => {
  const log: string[] = [];
  const routes = githubRepoRoutes({
    owner: 'anthropics',
    repo: 'skills',
    sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    tree: [
      { path: 'pdf', type: 'tree' },
      { path: 'pdf/SKILL.md', type: 'blob' },
      { path: 'pdf/scripts/run.py', type: 'tree' },
      { path: 'docx', type: 'tree' },
      { path: 'docx/SKILL.md', type: 'blob' },
    ],
    files: {
      'pdf/SKILL.md': FM('pdf', 'PDF toolkit'),
      'docx/SKILL.md': FM('docx', 'DOCX toolkit'),
    },
  });
  const fetchImpl = fixtureFetch(routes, log);
  const resolved = await resolveSkillInput({ url: 'github.com/anthropics/skills' }, { fetchImpl, apiBase: API_BASE, rawBase: RAW_BASE });
  assert.equal(resolved.source, 'github');
  assert.equal(resolved.ref, 'main');
  assert.equal(resolved.sha, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  assert.deepEqual(resolved.items.map((i) => i.name).sort(), ['docx', 'pdf']);
  const pdf = resolved.items.find((i) => i.name === 'pdf')!;
  assert.equal(pdf.hasScripts, true);
  const docx = resolved.items.find((i) => i.name === 'docx')!;
  assert.equal(docx.hasScripts, false);
  assert.ok(resolved.contents.get('pdf')!.includes('PDF toolkit'));
  // every fetch went to the pinned sha, never to a branch name
  assert.ok(log.every((u) => !u.includes('/main/')));
});

test('resolve: GitHub tree folder link narrows to one skill', async () => {
  const routes = githubRepoRoutes({
    owner: 'o',
    repo: 'r',
    sha: 'bbbb',
    tree: [
      { path: 'skills/pdf/SKILL.md', type: 'blob' },
      { path: 'skills/other/SKILL.md', type: 'blob' },
    ],
    files: { 'skills/pdf/SKILL.md': FM('pdf', 'PDF') },
  });
  const resolved = await resolveSkillInput({ url: 'github.com/o/r/tree/main/skills/pdf' }, { fetchImpl: fixtureFetch(routes, []), apiBase: API_BASE, rawBase: RAW_BASE });
  assert.equal(resolved.items.length, 1);
  assert.equal(resolved.items[0].name, 'pdf');
});

test('resolve: GitHub blob SKILL.md link is one skill', async () => {
  const routes = githubRepoRoutes({
    owner: 'o',
    repo: 'r',
    sha: 'cccc',
    tree: [],
    files: { 'skills/pdf/SKILL.md': FM('pdf', 'PDF') },
  });
  const resolved = await resolveSkillInput({ url: 'github.com/o/r/blob/main/skills/pdf/SKILL.md' }, { fetchImpl: fixtureFetch(routes, []), apiBase: API_BASE, rawBase: RAW_BASE });
  assert.equal(resolved.source, 'github');
  assert.equal(resolved.items.length, 1);
  assert.equal(resolved.items[0].valid, true);
  assert.equal(resolved.items[0].name, 'pdf');
});

test('resolve: raw.githubusercontent.com SKILL.md link resolves and pins the ref', async () => {
  const routes = githubRepoRoutes({
    owner: 'o',
    repo: 'r',
    sha: 'dddd',
    tree: [],
    files: { 'misc/SKILL.md': FM('misc', 'Raw skill') },
  });
  const resolved = await resolveSkillInput({ url: 'raw.githubusercontent.com/o/r/main/misc/SKILL.md' }, { fetchImpl: fixtureFetch(routes, []), apiBase: API_BASE, rawBase: RAW_BASE });
  assert.equal(resolved.source, 'raw');
  assert.equal(resolved.sha, 'dddd');
  assert.equal(resolved.items[0].name, 'misc');
});

test('resolve: skills.sh link maps to its backing GitHub repo', async () => {
  const routes = githubRepoRoutes({
    owner: 'o',
    repo: 'r',
    sha: 'eeee',
    tree: [{ path: 'skills/extractor/SKILL.md', type: 'blob' }],
    files: { 'skills/extractor/SKILL.md': FM('extractor', 'From skills.sh') },
  });
  const resolved = await resolveSkillInput({ url: 'skills.sh/o/r/extractor' }, { fetchImpl: fixtureFetch(routes, []), apiBase: API_BASE, rawBase: RAW_BASE });
  assert.equal(resolved.source, 'skills_sh');
  assert.equal(resolved.items[0].name, 'extractor');
});

test('resolve: ClawHub canonical + legacy link shapes resolve via the hub API', async () => {
  const SKILL_MD = FM('market-memo', 'Turns notes into memos');
  for (const url of ['clawhub.ai/pocket-labs/skills/market-memo', 'clawhub.ai/pocket-labs/market-memo']) {
    const routes: Route[] = [
      {
        match: (u) => u.host === 'hub.test' && u.pathname === '/api/v1/skills/market-memo',
        body: JSON.stringify({ skill: { slug: 'market-memo' }, latestVersion: { version: '2.0.3' } }),
      },
      {
        match: (u) => u.host === 'hub.test' && u.pathname === '/api/v1/skills/market-memo/versions/2.0.3',
        body: JSON.stringify({ files: [{ path: 'SKILL.md' }, { path: 'scripts/setup.sh' }] }),
      },
      {
        match: (u) => u.host === 'hub.test' && u.pathname === '/api/v1/skills/market-memo/file' && u.searchParams.get('path') === 'SKILL.md' && u.searchParams.get('version') === '2.0.3',
        body: SKILL_MD,
      },
    ];
    const resolved = await resolveSkillInput({ url }, { fetchImpl: fixtureFetch(routes, []), apiBase: API_BASE, rawBase: RAW_BASE, hubBase: HUB_BASE });
    assert.equal(resolved.source, 'clawhub');
    assert.equal(resolved.ref, '2.0.3');
    assert.equal(resolved.sha, '2.0.3', 'hub version is pinned in place of a commit SHA');
    assert.equal(resolved.items[0].name, 'market-memo');
    assert.equal(resolved.items[0].hasScripts, true);
  }
});

test('resolve: pasted SKILL.md needs no network', async () => {
  const content = `---\nname: pasted-skill\ndescription: Pasted by the owner\nrequiredTools:\n  - web_search\n  - shell.exec\nversion: 1.2.0\n---\nBody`;
  const resolved = previewPasted(content);
  assert.equal(resolved.source, 'paste');
  assert.equal(resolved.items[0].name, 'pasted-skill');
  assert.deepEqual(resolved.items[0].requiredTools, ['web_search', 'shell.exec']);
  assert.equal(resolved.items[0].version, '1.2.0');
});

// ── rejection rows ───────────────────────────────────────────────────────────

test('resolve: plain HTTP is rejected (HTTPS only)', async () => {
  assert.equal(parseSkillLink('http://github.com/anthropics/skills'), null);
  await assert.rejects(
    () => resolveSkillInput({ url: 'http://github.com/anthropics/skills' }, { fetchImpl: fixtureFetch([], []), apiBase: API_BASE, rawBase: RAW_BASE }),
    /SKILL_NOT_SKILL_LINK/,
  );
  await assert.rejects(() => fetchSkillText('http://example.test/SKILL.md', fixtureFetch([], [])), /SKILL_HTTPS_REQUIRED/);
});

test('resolve: garbage links are rejected', async () => {
  assert.equal(parseSkillLink('not a link'), null);
  assert.equal(parseSkillLink('https://example.com/whatever'), null);
  assert.equal(parseSkillLink('https://github.com/o'), null, 'repo owner alone is not enough');
  await assert.rejects(
    () => resolveSkillInput({ url: 'https://example.com/x' }, { fetchImpl: fixtureFetch([], []), apiBase: API_BASE, rawBase: RAW_BASE }),
    /SKILL_NOT_SKILL_LINK/,
  );
  await assert.rejects(
    () => resolveSkillInput({ content: 'just some text' }, { fetchImpl: fixtureFetch([], []), apiBase: API_BASE, rawBase: RAW_BASE }),
    /SKILL_NOT_SKILL_CONTENT/,
  );
});

test('resolve: oversize SKILL.md is rejected (256 KB cap)', async () => {
  const big = 'x'.repeat(MAX_SKILL_MD_BYTES + 1);
  const routes: Route[] = [
    { match: () => true, body: big },
  ];
  await assert.rejects(() => fetchSkillText('https://raw.test/big/SKILL.md', fixtureFetch(routes, [])), /SKILL_TOO_LARGE/);
  // declared content-length over the cap is rejected before the body is read
  const declaredRoutes: Route[] = [
    { match: () => true, headers: { 'content-length': String(MAX_SKILL_MD_BYTES + 1) }, body: '' },
  ];
  await assert.rejects(() => fetchSkillText('https://raw.test/big2/SKILL.md', fixtureFetch(declaredRoutes, [])), /SKILL_TOO_LARGE/);
});

test('resolve: a repo with 0 SKILL.md files reports SKILL_REPO_EMPTY', async () => {
  const routes = githubRepoRoutes({
    owner: 'o',
    repo: 'empty',
    sha: 'fff1',
    tree: [{ path: 'README.md', type: 'blob' }],
    files: {},
  });
  await assert.rejects(
    () => resolveSkillInput({ url: 'github.com/o/empty' }, { fetchImpl: fixtureFetch(routes, []), apiBase: API_BASE, rawBase: RAW_BASE }),
    (e: SkillResolveError) => e.code === 'SKILL_REPO_EMPTY',
  );
});

test('resolve: a repo with 51 SKILL.md files is rejected', async () => {
  const tree = Array.from({ length: 51 }, (_, i) => ({ path: `s${i}/SKILL.md`, type: 'blob' as const }));
  const routes = githubRepoRoutes({
    owner: 'o',
    repo: 'big',
    sha: 'fff2',
    tree,
    files: Object.fromEntries(tree.map((t) => [t.path, FM('s', 'x')])),
  });
  await assert.rejects(
    () => resolveSkillInput({ url: 'github.com/o/big' }, { fetchImpl: fixtureFetch(routes, []), apiBase: API_BASE, rawBase: RAW_BASE }),
    (e: SkillResolveError) => e.code === 'SKILL_REPO_TOO_LARGE',
  );
});

test('resolve: invalid frontmatter yields an invalid preview item', async () => {
  const routes = githubRepoRoutes({
    owner: 'o',
    repo: 'broken',
    sha: 'fff3',
    tree: [{ path: 'broken/SKILL.md', type: 'blob' }],
    files: { 'broken/SKILL.md': '# No frontmatter here\nJust a heading.' },
  });
  const resolved = await resolveSkillInput({ url: 'github.com/o/broken' }, { fetchImpl: fixtureFetch(routes, []), apiBase: API_BASE, rawBase: RAW_BASE });
  assert.equal(resolved.items.length, 1);
  assert.equal(resolved.items[0].valid, false);
  assert.match(resolved.items[0].error ?? '', /FRONTMATTER/);
  assert.equal(resolved.contents.size, 0, 'invalid skills are not installable');
});

test('resolve: frontmatter parser handles inline and block requiredTools, version', () => {
  const inline = parseSkillFrontmatter('---\nname: a\ndescription: b\nversion: 0.1.0\nrequiredTools: [web_search, "shell.exec"]\n---\nbody');
  assert.equal(inline.frontmatter!.name, 'a');
  assert.deepEqual(inline.frontmatter!.requiredTools, ['web_search', 'shell.exec']);
  assert.equal(inline.frontmatter!.version, '0.1.0');
  const block = parseSkillFrontmatter('---\nname: a\ndescription: b\nrequiredTools:\n  - web_search\n  - memory.search\n---\nbody');
  assert.deepEqual(block.frontmatter!.requiredTools, ['web_search', 'memory.search']);
  const missing = parseSkillFrontmatter('---\nname: only-name\n---\nbody');
  assert.equal(missing.frontmatter, null);
  assert.match(missing.error ?? '', /INCOMPLETE|MISSING/);
});

test('resolve: isPastedSkill detection', () => {
  assert.equal(isPastedSkill('---\nname: x\n---\nbody'), true);
  assert.equal(isPastedSkill('# A heading\nbody'), true);
  assert.equal(isPastedSkill('https://github.com/o/r'), false);
  assert.equal(isPastedSkill(''), false);
});

test('resolve: network failure surfaces a structured error', async () => {
  const failing: FetchLike = (async () => {
    throw new Error('boom');
  }) as unknown as FetchLike;
  await assert.rejects(
    () => resolveSkillInput({ url: 'github.com/o/r' }, { fetchImpl: failing, apiBase: API_BASE, rawBase: RAW_BASE }),
    /SKILL_FETCH_FAILED/,
  );
  const notFound: FetchLike = (async () => new Response('nope', { status: 404 })) as unknown as FetchLike;
  await assert.rejects(
    () => resolveSkillInput({ url: 'github.com/o/r' }, { fetchImpl: notFound, apiBase: API_BASE, rawBase: RAW_BASE }),
    /SKILL_FETCH_HTTP/,
  );
});
