import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { GitRunner } from './runner.js';

/**
 * Initialise an empty repository in `dir` (created when missing). A directory that
 * already has `.git` is left untouched. Default branch and the absence of templates
 * come from the hardened global config.
 */
export async function initRepository(runner: GitRunner, dir: string): Promise<{ created: boolean }> {
  mkdirSync(dir, { recursive: true });
  if (existsSync(join(dir, '.git'))) return { created: false };
  await runner.runOk(['init', '--quiet'], { root: dir });
  return { created: true };
}

/**
 * Stages every file in `dir` and commits it on the current branch (project import).
 * With nothing to commit on a repository that has no HEAD yet, makes the empty initial
 * commit instead, so session worktrees always have a branch to start from.
 */
export async function commitAll(runner: GitRunner, dir: string, message: string): Promise<string> {
  await runner.runOk(['add', '--all'], { root: dir });
  const staged = await runner.run(['diff', '--cached', '--quiet'], { root: dir });
  if (staged.code === 0) await createInitialCommit(runner, dir);
  else await runner.runOk(['commit', '--quiet', '-m', message], { root: dir });
  return (await runner.runOk(['rev-parse', 'HEAD'], { root: dir })).stdout.trim();
}

/**
 * Empty first commit ("New empty repo" with a first commit), so the repository has a
 * default branch that session worktrees can branch from. No-op when HEAD exists.
 */
export async function createInitialCommit(runner: GitRunner, dir: string): Promise<{ created: boolean }> {
  const head = await runner.run(['rev-parse', '--verify', '--quiet', 'HEAD'], { root: dir });
  if (head.code === 0) return { created: false };
  await runner.runOk(['commit', '--quiet', '--allow-empty', '-m', 'Initial commit'], { root: dir });
  return { created: true };
}
