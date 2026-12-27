import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitRunner, prepareGitInstallation, type GitIdentity, type GitRunnerOptions } from '../../src/git/index.js';

/**
 * A GitRunner backed by the host's system git (or POCKETAGENTS_GIT_BINARY) with an
 * isolated state dir, so tests never read or write the developer's git config.
 */
export function createTestGitRunner(opts: GitRunnerOptions & { workspacesRoot?: string; identity?: () => GitIdentity } = {}): {
  runner: GitRunner;
  stateDir: string;
  cleanup: () => void;
} {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'pa-git-state-')));
  const installation = prepareGitInstallation({
    stateDir,
    workspacesRoot: opts.workspacesRoot ?? realpathSync(tmpdir()),
    gitBinary: process.env.POCKETAGENTS_GIT_BINARY,
  });
  return {
    runner: new GitRunner(installation, opts),
    stateDir,
    cleanup: () => rmSync(stateDir, { recursive: true, force: true }),
  };
}

/** A fresh repository with one commit, created through the runner. */
export async function createRunnerRepo(runner: GitRunner, prefix = 'pa-git-repo-'): Promise<{ dir: string; cleanup: () => void }> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  await runner.runOk(['init', '--quiet'], { root: dir });
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
