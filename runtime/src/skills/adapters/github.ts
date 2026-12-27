/**
 * GitHub skills adapter: resolves repos, tree folders and SKILL.md blob links
 * through the REST API at a pinned commit SHA (settings-skills-mcp-spec §4.1).
 */
import {
  FetchLike,
  MAX_SKILLS_PER_REPO,
  ParsedSkillSource,
  ResolvedSkillSource,
  SkillPreviewItem,
  SkillResolveError,
  fetchSkillText,
  previewFromContent,
} from '../resolve.ts';

export interface GithubAdapterOptions {
  fetchImpl: FetchLike;
  /** Override for tests. Defaults to https://api.github.com */
  apiBase?: string;
  /** Override for tests. Defaults to https://raw.githubusercontent.com */
  rawBase?: string;
}

interface GithubTreeEntry {
  path: string;
  type: 'blob' | 'tree';
  size?: number;
}

async function resolveRefToSha(opts: GithubAdapterOptions, owner: string, repo: string, ref: string): Promise<string> {
  const api = opts.apiBase ?? 'https://api.github.com';
  let res: Response;
  const url = `${api}/repos/${owner}/${repo}/commits/${encodeURIComponent(ref)}`;
  try {
    res = await opts.fetchImpl(url, { signal: AbortSignal.timeout(10_000), headers: { 'user-agent': 'PocketAgents-runtime' } });
  } catch (e) {
    throw new SkillResolveError('SKILL_FETCH_FAILED', e instanceof Error ? e.message : String(e));
  }
  // 403/429 are GitHub's rate limit, not a missing ref: say so instead of "not found".
  if (res.status === 403 || res.status === 429) throw new SkillResolveError('SKILL_FETCH_HTTP', `HTTP ${res.status} for ref ${ref}`);
  if (!res.ok) throw new SkillResolveError('SKILL_REF_NOT_FOUND', `HTTP ${res.status} for ref ${ref}`);
  const body = (await res.json()) as { sha?: string };
  if (!body.sha) throw new SkillResolveError('SKILL_REF_NOT_FOUND');
  return body.sha;
}

async function fetchDefaultBranch(opts: GithubAdapterOptions, owner: string, repo: string): Promise<string> {
  const api = opts.apiBase ?? 'https://api.github.com';
  let res: Response;
  try {
    res = await opts.fetchImpl(`${api}/repos/${owner}/${repo}`, { signal: AbortSignal.timeout(10_000), headers: { 'user-agent': 'PocketAgents-runtime' } });
  } catch (e) {
    throw new SkillResolveError('SKILL_FETCH_FAILED', e instanceof Error ? e.message : String(e));
  }
  if (!res.ok) throw new SkillResolveError('SKILL_FETCH_HTTP', `HTTP ${res.status} for repo ${owner}/${repo}`);
  const body = (await res.json()) as { default_branch?: string };
  return body.default_branch ?? 'main';
}

async function fetchTree(opts: GithubAdapterOptions, owner: string, repo: string, sha: string): Promise<GithubTreeEntry[]> {
  const api = opts.apiBase ?? 'https://api.github.com';
  let res: Response;
  try {
    res = await opts.fetchImpl(`${api}/repos/${owner}/${repo}/git/trees/${sha}?recursive=1`, {
      signal: AbortSignal.timeout(10_000),
      headers: { 'user-agent': 'PocketAgents-runtime' },
    });
  } catch (e) {
    throw new SkillResolveError('SKILL_FETCH_FAILED', e instanceof Error ? e.message : String(e));
  }
  if (!res.ok) throw new SkillResolveError('SKILL_FETCH_HTTP', `HTTP ${res.status} for tree ${sha}`);
  const body = (await res.json()) as { tree?: GithubTreeEntry[]; truncated?: boolean };
  if (!body.tree) throw new SkillResolveError('SKILL_FETCH_HTTP', 'tree missing');
  return body.tree;
}

/** Directory that contains the SKILL.md path, e.g. `skills/pdf` for `skills/pdf/SKILL.md`. */
function skillDirOf(skillPath: string): string {
  const idx = skillPath.lastIndexOf('/SKILL.md');
  return idx <= 0 ? '' : skillPath.slice(0, idx);
}

function collectSkillPaths(tree: GithubTreeEntry[], pathPrefix: string): { skillPaths: string[]; error?: string } {
  const normalized = pathPrefix && !pathPrefix.endsWith('/') ? `${pathPrefix}/` : pathPrefix;
  const skillPaths = tree
    .filter((e) => e.type === 'blob' && (e.path === 'SKILL.md' || e.path.endsWith('/SKILL.md')))
    .filter((e) => !normalized || e.path.startsWith(normalized))
    .map((e) => e.path);
  if (skillPaths.length > MAX_SKILLS_PER_REPO) {
    return { skillPaths: [], error: 'SKILL_REPO_TOO_LARGE' };
  }
  return { skillPaths };
}

function hasScriptsDir(tree: GithubTreeEntry[], skillPath: string): boolean {
  const dir = skillDirOf(skillPath);
  const prefix = dir ? `${dir}/scripts/` : 'scripts/';
  // Git trees list `dir/scripts` itself without a trailing slash, plus its files.
  return tree.some((e) => e.path === prefix.slice(0, -1) || e.path.startsWith(prefix));
}

async function fetchSkillAt(opts: GithubAdapterOptions, owner: string, repo: string, sha: string, path: string): Promise<string> {
  const raw = `${opts.rawBase ?? 'https://raw.githubusercontent.com'}/${owner}/${repo}/${sha}/${path}`;
  return fetchSkillText(raw, opts.fetchImpl);
}

export async function resolveGithubSource(parsed: ParsedSkillSource, opts: GithubAdapterOptions): Promise<ResolvedSkillSource> {
  if (!parsed.owner || !parsed.repo) throw new SkillResolveError('SKILL_URL_INVALID');
  const ref = parsed.ref ?? (await fetchDefaultBranch(opts, parsed.owner, parsed.repo));
  const sha = await resolveRefToSha(opts, parsed.owner, parsed.repo, ref);

  const contents = new Map<string, string>();
  const items: SkillPreviewItem[] = [];

  if (parsed.path?.endsWith('SKILL.md')) {
    // Single skill blob link.
    const content = await fetchSkillAt(opts, parsed.owner, parsed.repo, sha, parsed.path);
    const item = previewFromContent(content, false);
    if (!item.valid) return { source: 'github', ref, sha, items: [item], contents };
    items.push(item);
    contents.set(item.name, content);
    return { source: 'github', ref, sha, items, contents };
  }

  const tree = await fetchTree(opts, parsed.owner, parsed.repo, sha);
  const { skillPaths, error } = collectSkillPaths(tree, parsed.path ?? '');
  if (error) throw new SkillResolveError(error);
  if (skillPaths.length === 0) throw new SkillResolveError('SKILL_REPO_EMPTY');
  for (const p of skillPaths) {
    const content = await fetchSkillAt(opts, parsed.owner, parsed.repo, sha, p);
    items.push(previewFromContent(content, hasScriptsDir(tree, p)));
    const preview = items[items.length - 1];
    if (preview.valid) contents.set(preview.name, content);
  }
  return { source: 'github', ref, sha, items, contents };
}
