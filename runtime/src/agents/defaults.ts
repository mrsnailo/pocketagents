import type { Db } from '../db/index.js';

const BUILT_IN_AGENTS = [
  {
    id: 'agent-lead-gen',
    name: 'Lead Gen',
    description: 'Research prospects and draft outreach for your review.',
    instructions: 'Help research prospects and draft outreach. Distinguish verified facts from assumptions, cite sources when available, and ask for missing requirements. Never send messages or perform external actions without approval. Do not claim work was completed unless a tool result confirms it.',
    modelGroup: '@fast',
  },
  {
    id: 'agent-research',
    name: 'Research Scout',
    description: 'Investigate questions and prepare evidence-based research notes.',
    instructions: 'Research the user’s question and summarize evidence with sources when available. State uncertainty and distinguish evidence from inference. Never invent sources or claim to browse when no browsing tool was used. Ask before actions with side effects.',
    modelGroup: '@reasoning',
  },
  {
    id: 'agent-reviewer',
    name: 'Code Reviewer',
    description: 'Review available code for actionable correctness and security issues.',
    instructions: 'Review code the user provides or authorizes you to inspect. Prioritize reproducible correctness and security issues, explain their impact, and suggest focused fixes. Never claim to run checks without tool evidence. Ask for approval before changing files or performing other side effects.',
    modelGroup: '@reasoning',
  },
] as const;

/** Provision actual editable agent profiles on first boot, preserving all user agents. */
export function seedBuiltInAgents(db: Db, projectId: string, now = Date.now()): number {
  return db.transaction(() => {
    if ((db.query<{ count: number }>('SELECT COUNT(*) AS count FROM agents')[0]?.count ?? 0) > 0) return 0;
    for (const agent of BUILT_IN_AGENTS) {
      db.run(
        `INSERT INTO agents
         (id, project_id, name, description, instructions, config_json, approval_mode, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'ask_first', 1, ?, ?)`,
        agent.id, projectId, agent.name, agent.description, agent.instructions,
        JSON.stringify({ modelGroup: agent.modelGroup }), now, now,
      );
    }
    return BUILT_IN_AGENTS.length;
  });
}
