/**
 * raw.githubusercontent.com skills adapter: one SKILL.md file, ref resolved
 * and pinned to a commit SHA (settings-skills-mcp-spec §4.1).
 */
import {
  FetchLike,
  ParsedSkillSource,
  ResolvedSkillSource,
  SkillPreviewItem,
  SkillResolveError,
  fetchSkillText,
  previewFromContent,
} from '../resolve.ts';

export interface RawAdapterOptions {
  fetchImpl: FetchLike;
  apiBase?: string;
  /** Override for tests. Defaults to https://raw.githubusercontent.com */
  rawBase?: string;
}

export async function resolveRawSource(parsed: ParsedSkillSource, opts: RawAdapterOptions): Promise<ResolvedSkillSource> {
  if (!parsed.owner || !parsed.repo || !parsed.ref || !parsed.path) throw new SkillResolveError('SKILL_URL_INVALID');
  const api = opts.apiBase ?? 'https://api.github.com';
  let sha: string;
  try {
    const res = await opts.fetchImpl(`${api}/repos/${parsed.owner}/${parsed.repo}/commits/${encodeURIComponent(parsed.ref)}`, {
      signal: AbortSignal.timeout(10_000),
      headers: { 'user-agent': 'PocketAgents-runtime' },
    });
    if (!res.ok) throw new SkillResolveError('SKILL_REF_NOT_FOUND', `HTTP ${res.status} for ref ${parsed.ref}`);
    const body = (await res.json()) as { sha?: string };
    if (!body.sha) throw new SkillResolveError('SKILL_REF_NOT_FOUND');
    sha = body.sha;
  } catch (e) {
    if (e instanceof SkillResolveError) throw e;
    throw new SkillResolveError('SKILL_FETCH_FAILED', e instanceof Error ? e.message : String(e));
  }
  const url = `${opts.rawBase ?? 'https://raw.githubusercontent.com'}/${parsed.owner}/${parsed.repo}/${sha}/${parsed.path}`;
  const content = await fetchSkillText(url, opts.fetchImpl);
  const items: SkillPreviewItem[] = [previewFromContent(content, false)];
  const contents = new Map<string, string>();
  if (items[0].valid) contents.set(items[0].name, content);
  return { source: 'raw', ref: parsed.ref, sha, items, contents };
}
