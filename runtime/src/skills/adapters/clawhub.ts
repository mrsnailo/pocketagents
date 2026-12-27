/**
 * ClawHub adapter: resolves clawhub.ai/<owner>/skills/<slug> (legacy
 * /<owner>/<slug> accepted) through the public registry API documented at
 * docs.openclaw.ai/clawhub/http-api, verified live on 2026-11-07:
 *   GET /api/v1/skills/{slug}                     → skill metadata + latestVersion
 *   GET /api/v1/skills/{slug}/versions/{version}  → version files list
 *   GET /api/v1/skills/{slug}/file?path=SKILL.md  → exact stored SKILL.md bytes
 * ClawHub has no commit SHAs; the hub version string is pinned instead
 * (stored in skill_versions.source_sha).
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

export interface ClawHubAdapterOptions {
  fetchImpl: FetchLike;
  /** Override for tests. Defaults to https://clawhub.ai */
  hubBase?: string;
}

export async function resolveClawHubSource(parsed: ParsedSkillSource, opts: ClawHubAdapterOptions): Promise<ResolvedSkillSource> {
  if (!parsed.slug) throw new SkillResolveError('SKILL_URL_INVALID');
  const base = opts.hubBase ?? 'https://clawhub.ai';
  const get = async (path: string): Promise<Response> => {
    try {
      return await opts.fetchImpl(`${base}${path}`, {
        signal: AbortSignal.timeout(10_000),
        headers: { 'user-agent': 'PocketAgents-runtime', accept: 'application/json' },
      });
    } catch (e) {
      throw new SkillResolveError('SKILL_FETCH_FAILED', e instanceof Error ? e.message : String(e));
    }
  };
  const metaRes = await get(`/api/v1/skills/${encodeURIComponent(parsed.slug)}`);
  if (!metaRes.ok) throw new SkillResolveError('SKILL_FETCH_HTTP', `HTTP ${metaRes.status} for skill ${parsed.slug}`);
  const meta = (await metaRes.json()) as {
    skill?: { slug?: string; displayName?: string; summary?: string };
    latestVersion?: { version?: string } | null;
  };
  const version = meta.latestVersion?.version ?? '';
  if (!version) throw new SkillResolveError('SKILL_FETCH_HTTP', 'no published version');

  const filesRes = await get(`/api/v1/skills/${encodeURIComponent(parsed.slug)}/versions/${encodeURIComponent(version)}`);
  let hasScripts = false;
  if (filesRes.ok) {
    const filesBody = (await filesRes.json()) as { files?: Array<{ path?: string } | string> };
    const paths = (filesBody.files ?? []).map((f) => (typeof f === 'string' ? f : f.path ?? ''));
    hasScripts = paths.some((p) => p.startsWith('scripts/'));
  }

  const content = await fetchSkillText(
    `${base}/api/v1/skills/${encodeURIComponent(parsed.slug)}/file?path=${encodeURIComponent('SKILL.md')}&version=${encodeURIComponent(version)}`,
    opts.fetchImpl,
  );
  const items: SkillPreviewItem[] = [previewFromContent(content, hasScripts, version)];
  const contents = new Map<string, string>();
  if (items[0].valid) contents.set(items[0].name, content);
  return { source: 'clawhub', ref: version, sha: version, items, contents };
}
