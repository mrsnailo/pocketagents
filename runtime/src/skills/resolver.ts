/**
 * Top-level skill resolution entry: dispatches a link or pasted SKILL.md text
 * to the right directory adapter (settings-skills-mcp-spec §4.1).
 */
import {
  FetchLike,
  ParsedSkillSource,
  ResolvedSkillSource,
  SkillResolveError,
  isPastedSkill,
  parseSkillFrontmatter,
  parseSkillLink,
  previewFromContent,
} from './resolve.ts';
import { GithubAdapterOptions, resolveGithubSource } from './adapters/github.ts';
import { resolveRawSource } from './adapters/raw.ts';
import { resolveSkillsShSource } from './adapters/skillssh.ts';
import { ClawHubAdapterOptions, resolveClawHubSource } from './adapters/clawhub.ts';

export interface SkillResolverOptions extends GithubAdapterOptions, ClawHubAdapterOptions {}

export interface ResolveSkillInput {
  /** A repo/folder/file/hub link. Mutually exclusive with content. */
  url?: string;
  /** Pasted SKILL.md text. */
  content?: string;
}

export async function resolveSkillInput(input: ResolveSkillInput, opts: SkillResolverOptions): Promise<ResolvedSkillSource> {
  const fetchImpl = opts.fetchImpl;
  if (typeof input.content === 'string' && input.content.trim()) {
    if (!isPastedSkill(input.content)) throw new SkillResolveError('SKILL_NOT_SKILL_CONTENT');
    const items = [previewFromContent(input.content, false)];
    const contents = new Map<string, string>();
    if (items[0].valid) contents.set(items[0].name, input.content);
    return { source: 'paste', ref: 'paste', items, contents, input: input.content };
  }
  const parsed: ParsedSkillSource | null = input.url ? parseSkillLink(input.url) : null;
  if (!parsed) throw new SkillResolveError('SKILL_NOT_SKILL_LINK');
  let resolved: ResolvedSkillSource;
  switch (parsed.kind) {
    case 'github':
      resolved = await resolveGithubSource(parsed, { fetchImpl, apiBase: opts.apiBase, rawBase: opts.rawBase });
      break;
    case 'raw':
      resolved = await resolveRawSource(parsed, { fetchImpl, apiBase: opts.apiBase, rawBase: opts.rawBase });
      break;
    case 'skills_sh':
      resolved = await resolveSkillsShSource(parsed, { fetchImpl, apiBase: opts.apiBase, rawBase: opts.rawBase });
      break;
    case 'clawhub':
      resolved = await resolveClawHubSource(parsed, { fetchImpl, hubBase: opts.hubBase });
      break;
    default:
      throw new SkillResolveError('SKILL_NOT_SKILL_LINK');
  }
  return { ...resolved, input: parsed.input };
}

/** Parse a pasted SKILL.md for preview without any network access. */
export function previewPasted(content: string): ResolvedSkillSource {
  if (!isPastedSkill(content)) throw new SkillResolveError('SKILL_NOT_SKILL_CONTENT');
  const items = [previewFromContent(content, false)];
  const contents = new Map<string, string>();
  if (items[0].valid) contents.set(items[0].name, content);
  return { source: 'paste', ref: 'paste', items, contents, input: content };
}

export { parseSkillFrontmatter, parseSkillLink };
export type { FetchLike };
