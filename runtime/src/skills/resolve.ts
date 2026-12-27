/**
 * Skills resolve: turn a link or pasted SKILL.md text into preview items
 * (settings-skills-mcp-spec §4.1/§6). HTTPS only, 10 s timeout, 256 KB per
 * SKILL.md, 50 skills per repo. Every network call goes through an injectable
 * `fetch` so tests run offline.
 */
export const MAX_SKILL_MD_BYTES = 256 * 1024;
export const MAX_SKILLS_PER_REPO = 50;
export const SKILL_FETCH_TIMEOUT_MS = 10_000;

export type SkillSourceKind = 'github' | 'raw' | 'skills_sh' | 'clawhub' | 'paste';

export interface ParsedSkillSource {
  kind: SkillSourceKind;
  /** Raw input as given (for audit + re-resolve). */
  input: string;
  owner?: string;
  repo?: string;
  /** Branch/tag/commit from the URL, when present. */
  ref?: string;
  /** Path within the repo, when present. */
  path?: string;
  /** ClawHub slug. */
  slug?: string;
}

export interface SkillFrontmatter {
  name: string;
  description: string;
  version?: string;
  requiredTools: string[];
}

export interface SkillPreviewItem {
  name: string;
  description: string;
  version?: string;
  requiredTools: string[];
  /** A scripts/ folder exists beside SKILL.md. It is never uploaded or run. */
  hasScripts: boolean;
  valid: boolean;
  error?: string;
  /** Filled by the caller against the installed skill set. */
  installed?: boolean;
}

export interface ResolvedSkillSource {
  source: SkillSourceKind;
  /** Branch/tag/version the source resolved from (pre-pin). */
  ref: string;
  /** Pinned commit SHA, or the hub version string when the source has no commits. */
  sha?: string;
  items: SkillPreviewItem[];
  /** SKILL.md contents keyed by skill name, ready for install. */
  contents: Map<string, string>;
  /** The original link/content, stored so skills.checkUpdate can re-resolve. */
  input?: string;
}

export class SkillResolveError extends Error {
  readonly code: string;
  constructor(code: string, message?: string) {
    super(message ? `${code}: ${message}` : code);
    this.code = code;
  }
}

export type FetchLike = typeof fetch;

/**
 * Fetch a text resource over HTTPS with the shared caps. Rejects plain HTTP,
 * oversize bodies and non-2xx responses.
 */
export async function fetchSkillText(
  url: string,
  fetchImpl: FetchLike,
  opts: { maxBytes?: number; headers?: Record<string, string> } = {},
): Promise<string> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new SkillResolveError('SKILL_URL_INVALID');
  }
  if (parsed.protocol !== 'https:') {
    throw new SkillResolveError('SKILL_HTTPS_REQUIRED');
  }
  const maxBytes = opts.maxBytes ?? MAX_SKILL_MD_BYTES;
  let res: Response;
  try {
    res = await fetchImpl(parsed, {
      signal: AbortSignal.timeout(SKILL_FETCH_TIMEOUT_MS),
      redirect: 'follow',
      headers: { 'user-agent': 'PocketAgents-runtime', ...opts.headers },
    });
  } catch (e) {
    if (e instanceof SkillResolveError) throw e;
    const msg = e instanceof Error ? e.message : String(e);
    throw new SkillResolveError(msg.includes('TimeoutError') || msg.includes('aborted') ? 'SKILL_FETCH_TIMEOUT' : 'SKILL_FETCH_FAILED', msg);
  }
  if (!res.ok) {
    throw new SkillResolveError('SKILL_FETCH_HTTP', `HTTP ${res.status} for ${parsed.host}${parsed.pathname}`);
  }
  const declared = res.headers.get('content-length');
  if (declared !== null && Number(declared) > maxBytes) {
    throw new SkillResolveError('SKILL_TOO_LARGE');
  }
  const buf = await res.arrayBuffer();
  if (buf.byteLength > maxBytes) {
    throw new SkillResolveError('SKILL_TOO_LARGE');
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(buf);
}

/**
 * Parse SKILL.md frontmatter. Valid SKILL.md requires a `---` fenced YAML
 * block with at least name and description.
 */
export function parseSkillFrontmatter(content: string): { frontmatter: SkillFrontmatter | null; error?: string } {
  if (Buffer.byteLength(content, 'utf8') > MAX_SKILL_MD_BYTES) {
    return { frontmatter: null, error: 'SKILL_TOO_LARGE' };
  }
  const m = content.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/);
  if (!m) {
    return { frontmatter: null, error: 'SKILL_FRONTMATTER_MISSING' };
  }
  const block = m[1];
  const read = (key: string): string | undefined => readFrontmatterScalar(block, key);
  const name = read('name');
  const description = read('description');
  const version = read('version');
  const requiredTools: string[] = [];
  const inline = block.match(/^requiredTools:[ \t]*\[(.*)]\s*$/m);
  if (inline) {
    for (const part of inline[1].split(',')) {
      const t = part.trim().replace(/^['"]|['"]$/g, '');
      if (t) requiredTools.push(t);
    }
  } else {
    const listMatch = block.match(/^requiredTools:[ \t]*\r?\n((?:[ \t]+-[ \t]*.*\r?\n?)*)/m);
    if (listMatch) {
      for (const lm of listMatch[1].matchAll(/^[ \t]*-[ \t]*(.*)$/gm)) {
        const t = lm[1].trim().replace(/^['"]|['"]$/g, '');
        if (t) requiredTools.push(t);
      }
    }
  }
  if (!name || !description) {
    return { frontmatter: null, error: 'SKILL_FRONTMATTER_INCOMPLETE' };
  }
  return { frontmatter: { name, description, version: version || undefined, requiredTools } };
}

const HOST_PATTERNS: { host: string; kind: SkillSourceKind }[] = [
  { host: 'github.com', kind: 'github' },
  { host: 'www.github.com', kind: 'github' },
  { host: 'raw.githubusercontent.com', kind: 'raw' },
  { host: 'skills.sh', kind: 'skills_sh' },
  { host: 'www.skills.sh', kind: 'skills_sh' },
  { host: 'clawhub.ai', kind: 'clawhub' },
  { host: 'www.clawhub.ai', kind: 'clawhub' },
];

/**
 * Classify a user-supplied link. Accepts bare `host/path` inputs (the UI
 * normalizes to https). Returns null for garbage or explicitly non-HTTPS URLs.
 */
export function parseSkillLink(raw: string): ParsedSkillSource | null {
  const input = raw.trim();
  if (!input) return null;
  if (input.startsWith('http://')) return null; // HTTPS only, fail closed
  // GitHub shorthand: owner/repo[/path][@ref]. The owner has no dot, so a bare
  // host such as `skills.sh/o/r` never matches here.
  const short = input.match(/^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]+)((?:\/[A-Za-z0-9._-]+)*)(?:@([A-Za-z0-9._/-]+))?$/);
  if (short) {
    const [, owner, repo, rawPath, ref] = short;
    const path = rawPath ? rawPath.slice(1) : undefined;
    if (path && path.split('/').some((seg) => seg === '..' || seg === '.')) return null;
    return { kind: 'github', input, owner, repo, ...(ref ? { ref } : {}), ...(path ? { path } : {}) };
  }
  const withScheme = /^https:\/\//.test(input) ? input : `https://${input}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  const segs = url.pathname.split('/').filter((s) => s.length > 0);
  const kind = HOST_PATTERNS.find((p) => p.host === url.host)?.kind;
  if (!kind) return null;

  if (kind === 'github') {
    if (segs.length < 2) return null;
    const [owner, repo, verb, ref, ...rest] = segs;
    if (verb === 'tree' && ref && rest.length > 0) {
      return { kind, input, owner, repo, ref, path: rest.join('/') };
    }
    if (verb === 'blob' && ref && rest.length > 0) {
      const path = rest.join('/');
      if (!path.endsWith('SKILL.md')) return null;
      return { kind, input, owner, repo, ref, path };
    }
    if (verb === undefined) {
      return { kind, input, owner, repo };
    }
    return null;
  }
  if (kind === 'raw') {
    if (segs.length < 4) return null;
    const [owner, repo, ref, ...rest] = segs;
    const path = rest.join('/');
    if (!path.endsWith('SKILL.md')) return null;
    return { kind, input, owner, repo, ref, path };
  }
  if (kind === 'skills_sh') {
    if (segs.length < 2) return null;
    const [owner, repo, skill] = segs;
    return { kind, input, owner, repo, path: skill };
  }
  if (kind === 'clawhub') {
    // canonical: clawhub.ai/<owner>/skills/<slug>; legacy: clawhub.ai/<owner>/<slug>
    if (segs.length === 3 && segs[1] === 'skills') {
      return { kind, input, owner: segs[0], slug: segs[2] };
    }
    if (segs.length === 2) {
      return { kind, input, owner: segs[0], slug: segs[1] };
    }
    return null;
  }
  return null;
}

/** True when raw text looks like a pasted SKILL.md rather than a link. */
export function isPastedSkill(raw: string): boolean {
  const t = raw.trim();
  return t.startsWith('---\n') || t.startsWith('---\r\n') || /^# \S/.test(t);
}

export function previewFromContent(content: string, hasScripts: boolean, version?: string): SkillPreviewItem {
  const parsed = parseSkillFrontmatter(content);
  if (!parsed.frontmatter) {
    return {
      name: '',
      description: '',
      version,
      requiredTools: [],
      hasScripts,
      valid: false,
      error: parsed.error ?? 'SKILL_FRONTMATTER_MISSING',
    };
  }
  return {
    name: parsed.frontmatter.name,
    description: parsed.frontmatter.description,
    version: parsed.frontmatter.version ?? version,
    requiredTools: parsed.frontmatter.requiredTools,
    hasScripts,
    valid: true,
  };
}

/**
 * Reads a top-level scalar from a SKILL.md frontmatter block, including YAML block
 * scalars (`key: >`, `key: |`, with chomping indicators) and plain values that wrap
 * onto indented continuation lines. Folded (`>`) and plain values join with spaces;
 * literal (`|`) keeps newlines.
 */
export function readFrontmatterScalar(block: string, key: string): string | undefined {
  const lines = block.split(/\r?\n/);
  const start = lines.findIndex((l) => new RegExp(`^${key}:(\\s|$)`).test(l));
  if (start < 0) return undefined;
  const head = lines[start].slice(key.length + 1).trim();
  const continuation: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') { continuation.push(''); continue; }
    if (!/^[ \t]/.test(line)) break;
    continuation.push(line.trim());
  }
  while (continuation.length && continuation[continuation.length - 1] === '') continuation.pop();
  const unquote = (v: string) => v.replace(/^['"]|['"]$/g, '');
  const block_ = head.match(/^([>|])[+-]?\d*$/);
  if (block_) {
    return block_[1] === '|'
      ? continuation.join('\n').trim()
      : continuation.join(' ').replace(/\s+/g, ' ').trim();
  }
  if (!continuation.length) return unquote(head);
  return unquote([head, ...continuation].join(' ').replace(/\s+/g, ' ').trim());
}
