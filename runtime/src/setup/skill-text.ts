/**
 * R6 self-setup: the text of a skill an agent writes, in the Agent Skills format. A skill made
 * by an agent is text only: it has no scripts or files, and nothing in it is run.
 */

/** Agent Skills limits: name, description, body lines. */
export const SKILL_NAME_MAX = 64;
export const SKILL_DESCRIPTION_MAX = 1024;
export const SKILL_BODY_MAX_LINES = 500;
/** Characters of a body, so one ask stays a readable size. */
export const SKILL_BODY_MAX_CHARS = 40_000;

/** Lowercase letters, digits and single hyphens (no leading, trailing or double hyphen). */
const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface SkillDraft {
  name: string;
  description: string;
  body: string;
}

/** Source of a skill an agent made; Settings › Skills shows "Made by <agent>". */
export function agentSkillSource(agentId: string): string {
  return `agent:${agentId}`;
}

/** The agent that made a skill, from its source, or null for any other skill. */
export function skillMaker(source: string | null | undefined): string | null {
  return typeof source === 'string' && source.startsWith('agent:') && source.length > 6 ? source.slice(6) : null;
}

/** Check and normalise a draft; returns the fault in words the model can act on. */
export function checkSkillDraft(args: Record<string, unknown>, opts: { requireDescription?: boolean } = {}): { draft: SkillDraft } | { fault: string } {
  const name = typeof args.name === 'string' ? args.name.trim() : '';
  if (!name) return { fault: 'name is required' };
  if (name.length > SKILL_NAME_MAX) return { fault: `name is longer than ${SKILL_NAME_MAX} characters` };
  if (!NAME.test(name)) return { fault: 'name may contain only lowercase letters, digits and single hyphens (for example "weekly-report")' };
  const description = typeof args.description === 'string' ? args.description.replace(/\s+/g, ' ').trim() : '';
  if (!description && opts.requireDescription !== false) return { fault: 'description is required: say what the skill does and when to use it' };
  if (description.length > SKILL_DESCRIPTION_MAX) return { fault: `description is longer than ${SKILL_DESCRIPTION_MAX} characters` };
  const raw = typeof args.body === 'string' ? args.body.replace(/\r\n?/g, '\n') : '';
  const body = raw.replace(/^﻿/, '').trim();
  if (!body) return { fault: 'body is required: the instructions the skill gives' };
  if (/^---\s*\n/.test(body)) return { fault: 'body must not contain frontmatter; give name and description as their own arguments' };
  const lines = body.split('\n').length;
  if (lines > SKILL_BODY_MAX_LINES) return { fault: `body has ${lines} lines; the limit is ${SKILL_BODY_MAX_LINES}` };
  if (body.length > SKILL_BODY_MAX_CHARS) return { fault: `body is longer than ${SKILL_BODY_MAX_CHARS} characters` };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(body + description)) return { fault: 'text contains control characters' };
  return { draft: { name, description, body } };
}

/** SKILL.md for a draft. The description is a folded block, so any text survives the frontmatter. */
export function skillMarkdown(draft: SkillDraft): string {
  return `---\nname: ${draft.name}\ndescription: >\n  ${draft.description}\n---\n\n${draft.body}\n`;
}

/** Body of a stored SKILL.md (frontmatter removed). */
export function skillBody(content: string): string {
  return content.replace(/^﻿?---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
}
