import type { SkillManager } from '../skills/index.js';
import type { SkillDetail } from '../skills/index.js';

export type ExportTarget = 'claude-code' | 'codex' | 'cursor';

/**
 * On-phone-only tool references that cannot be satisfied on a desktop agent.
 * Skills referencing these are still exported but carry a warning.
 */
const MOBILE_ONLY_TOOLS = [
  'browser.', 'browser_action', 'webview', 'tunnel', 'evaluatejavascript',
  'toolhost.', 'sandbox', 'node:sqlite', 'approval.',
];

export interface ExportResult {
  target: ExportTarget;
  skillId: string;
  fileName: string;
  content: string;
  warnings: string[];
}

function sanitizeFileName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'skill';
}

function hasMobileOnlyDependency(content: string): boolean {
  const lower = (content ?? '').toLowerCase();
  return MOBILE_ONLY_TOOLS.some((t) => lower.includes(t));
}

export class SkillExporter {
  private skillManager: SkillManager;

  constructor(skillManager: SkillManager) {
    this.skillManager = skillManager;
  }

  export(skillId: string, target: ExportTarget): ExportResult {
    const skill = this.skillManager.getSkill(skillId);
    if (!skill) {
      throw new Error('SKILL_NOT_FOUND');
    }

    const warnings: string[] = [];
    if (hasMobileOnlyDependency(skill.content)) {
      warnings.push(
        `Skill "${skill.name}" references on-phone-only tool(s) (e.g. browser tunnel / toolhost) and may not function on desktop.`,
      );
    }

    const content = this.render(skill, target);
    const fileName = this.fileNameFor(skill, target);

    return { target, skillId: skill.id, fileName, content, warnings };
  }

  private render(skill: SkillDetail, target: ExportTarget): string {
    const header = this.header(skill);
    const body = skill.content?.trim() ?? '';
    const footer = this.footer(target);

    switch (target) {
      case 'claude-code':
        return [
          header,
          '',
          '## Tools',
          'This skill is exported from PocketAgents. Review tool allowlists before installing on desktop.',
          '',
          '## Skill Body',
          '',
          body,
          '',
          footer,
        ].join('\n');
      case 'codex':
        return [
          '# PocketAgents skill export (Codex)',
          '',
          header,
          '',
          'You may invoke this skill as a system instruction. Provide the skill body as context to the model.',
          '',
          '## Skill Body',
          '',
          body,
          '',
          footer,
        ].join('\n');
      case 'cursor':
        return [
          '# PocketAgents Skill: ' + skill.name,
          '',
          header,
          '',
          '## Rules',
          '',
          body,
          '',
          footer,
        ].join('\n');
      default:
        return body;
    }
  }

  private header(skill: SkillDetail): string {
    const lines = [
      `name: ${skill.name}`,
      `description: ${skill.description ?? ''}`,
      `source: ${skill.source ?? ''}`,
      `version: ${skill.version}`,
    ];
    return '---\n' + lines.join('\n') + '\n---';
  }

  private footer(target: ExportTarget): string {
    switch (target) {
      case 'claude-code':
        return '---' + '\n' + 'Exported by PocketAgents `pa skill install --target claude-code`.';
      case 'codex':
        return '---' + '\n' + 'Exported by PocketAgents `pa skill install --target codex`.';
      case 'cursor':
        return '---' + '\n' + 'Exported by PocketAgents `pa skill install --target cursor`.';
    }
  }

  private fileNameFor(skill: SkillDetail, target: ExportTarget): string {
    const base = sanitizeFileName(skill.name);
    switch (target) {
      case 'claude-code':
        return `.claude/skills/${base}.md`;
      case 'codex':
        return `codex-skill-${base}.md`;
      case 'cursor':
        return `.cursor/rules/${base}.md`;
    }
  }
}

export { type SkillDetail };
