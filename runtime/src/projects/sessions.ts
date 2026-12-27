import type { Db } from '../db/index.ts';
import type { ProjectManager } from './manager.ts';

/**
 * A chat session belongs to exactly one project: its row lives in that
 * project's database. These helpers find a session's owner and remove the
 * empty copies an older resync bug created in other projects.
 */

/** The project (other than `exceptProjectId`) whose database holds `sessionId`, if any. */
export function findSessionProject(
  projectManager: ProjectManager | undefined,
  sessionId: string,
  exceptProjectId?: string,
): { projectId: string; agentId: string } | null {
  if (!projectManager) return null;
  for (const project of projectManager.listProjects()) {
    if (project.id === exceptProjectId) continue;
    const row = projectManager.openProjectDb(project.id)
      .query<{ project_id: string; agent_id: string }>('SELECT project_id, agent_id FROM sessions WHERE id = ?', sessionId)[0];
    if (row) return { projectId: project.id, agentId: row.agent_id };
  }
  return null;
}

/**
 * Delete sessions that hold no messages and started before `olderThan`.
 * A session with any message row (or a git worktree) is never touched. Returns the number removed.
 */
export function pruneEmptySessions(db: Db, olderThan: number): number {
  const empty = db.query<{ id: string }>(
    `SELECT s.id FROM sessions s
     WHERE s.started_at < ? AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.session_id = s.id)
       AND NOT EXISTS (SELECT 1 FROM session_worktrees w WHERE w.session_id = s.id)`,
    olderThan,
  );
  for (const { id } of empty) {
    db.run('DELETE FROM sessions WHERE id = ? AND NOT EXISTS (SELECT 1 FROM messages WHERE session_id = ?)', id, id);
  }
  return empty.length;
}
