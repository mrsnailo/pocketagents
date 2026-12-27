/**
 * skills.sh adapter: skills.sh is an index over GitHub, so a skills.sh link
 * maps to its backing GitHub repo/path and delegates to the GitHub adapter
 * (settings-skills-mcp-spec §4.1).
 */
import { ParsedSkillSource, SkillResolveError } from '../resolve.ts';
import { GithubAdapterOptions, resolveGithubSource } from './github.ts';

export async function resolveSkillsShSource(parsed: ParsedSkillSource, opts: GithubAdapterOptions) {
  if (!parsed.owner || !parsed.repo) throw new SkillResolveError('SKILL_URL_INVALID');
  // skills.sh/<owner>/<repo>[/<skill>] — the optional segment names one skill
  // directory inside the repo; `skills/` is the common layout on the index.
  const gh: ParsedSkillSource = {
    ...parsed,
    kind: 'github',
    path: parsed.path ? `skills/${parsed.path}` : undefined,
  };
  const resolved = await resolveGithubSource(gh, opts);
  // The caller sees the skills.sh origin, not the backing-repo delegation.
  return { ...resolved, source: 'skills_sh', input: parsed.input };
}
