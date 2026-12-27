/**
 * Runtime wiring for G2/G2.5: clone jobs, git project state, session worktrees and the
 * GitHub repo picker, exposed to the bridge as one frame extension. Kept out of
 * index.ts so the entry point only composes.
 */
import { relative, resolve, sep, isAbsolute } from 'node:path';
import { realpathSync } from 'node:fs';
import type { ProjectManager } from '../projects/manager.js';
import { CloneJobManager, DEFAULT_CLONE_MAX_BYTES } from './clone.js';
import { GithubClient } from './github.js';
import { GitRemoteOps } from './remote.js';
import type { GitRunner } from './runner.js';
import { GitProjectsService } from './service.js';
import { GitStateStore } from './state.js';
import { SessionWorktreeManager } from './worktrees.js';

/** Config key: clone size guard in bytes (default 1 GiB). */
export const CLONE_MAX_BYTES_CONFIG_KEY = 'git.clone.maxBytes';
const MAINTENANCE_INTERVAL_MS = 6 * 60 * 60 * 1000;

type Log = (event: { level: 'info' | 'warn' | 'error'; msg: string; [key: string]: unknown }) => void;

export interface GitProjectsSetupOptions {
  runner: GitRunner;
  projects: ProjectManager;
  config: { getConfig(key: string): string | null };
  /** Access token for `git:<host>` from the signed-in account (G1), if any. */
  accessToken: (accountRef: string) => Promise<string | undefined>;
  activeProjectId: () => string;
  log: Log;
}

export interface GitProjectsSetup {
  store: GitStateStore;
  clones: CloneJobManager;
  worktrees: SessionWorktreeManager;
  service: GitProjectsService;
  github: GithubClient;
  remote: GitRemoteOps;
  setBroadcast(fn: (type: string, payload: unknown) => void): void;
  /** Root for a tool call: the session's worktree when it has (or now needs) one. */
  toolRoot(input: { sessionId?: string; agentId?: string; fallbackProjectId: string; mutating: boolean }): Promise<string>;
  /** `account_ref` of the project owning `path` (main checkout or session worktree). */
  accountRefForPath(path: string): string | undefined;
  /** Prune/park/remove worktrees now and every 6 h. */
  startMaintenance(): void;
}

function readMaxBytes(config: GitProjectsSetupOptions['config']): number {
  try {
    const raw = config.getConfig(CLONE_MAX_BYTES_CONFIG_KEY);
    if (!raw) return DEFAULT_CLONE_MAX_BYTES;
    const parsed = JSON.parse(raw) as unknown;
    const value = typeof parsed === 'number' ? parsed : (parsed as { config?: unknown; value?: unknown })?.config ?? (parsed as { value?: unknown })?.value;
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : DEFAULT_CLONE_MAX_BYTES;
  } catch {
    return DEFAULT_CLONE_MAX_BYTES;
  }
}

export function setupGitProjects(opts: GitProjectsSetupOptions): GitProjectsSetup {
  const { runner, projects, log } = opts;
  let broadcast: (type: string, payload: unknown) => void = () => {};
  const store = new GitStateStore((id) => projects.openProjectDb(id));
  const clones = new CloneJobManager({
    runner,
    projects,
    store,
    emit: (type, payload) => broadcast(type, payload),
    maxBytes: () => readMaxBytes(opts.config),
    onLog: log,
  });
  const sessionTitle = (projectId: string, sessionId: string): string | undefined => {
    try {
      return projects.openProjectDb(projectId).query<{ title: string | null }>('SELECT title FROM sessions WHERE id = ?', sessionId)[0]?.title ?? undefined;
    } catch {
      return undefined;
    }
  };
  const worktrees = new SessionWorktreeManager({ runner, projects, store, sessionTitle, onLog: log });
  const github = new GithubClient({ token: (ref) => opts.accessToken(ref) });
  const remote = new GitRemoteOps({ runner });
  const service = new GitProjectsService({ runner, projects, store, clones, worktrees, github, remote, sessionTitle, activeProjectId: opts.activeProjectId });

  const rootReal = (): string => {
    const root = resolve(projects.workspacesRoot());
    try {
      return realpathSync(root);
    } catch {
      return root;
    }
  };

  return {
    store,
    clones,
    worktrees,
    service,
    github,
    remote,
    setBroadcast(fn) {
      broadcast = fn;
    },
    async toolRoot(input) {
      const projectId = (input.sessionId && service.projectOfSession(input.sessionId)) || input.fallbackProjectId;
      return await worktrees.resolveRoot({ projectId, sessionId: input.sessionId, agentId: input.agentId, mutating: input.mutating });
    },
    accountRefForPath(path) {
      for (const root of new Set([resolve(projects.workspacesRoot()), rootReal()])) {
        const rel = relative(root, resolve(path));
        if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
        const projectId = rel.split(sep)[0];
        if (!projects.getProject(projectId)) return undefined;
        try {
          return store.getMeta(projectId)?.accountRef ?? undefined;
        } catch {
          return undefined;
        }
      }
      return undefined;
    },
    startMaintenance() {
      const run = () => {
        worktrees.cleanup()
          .then((report) => {
            if (report.parked.length || report.removed.length) {
              log({ level: 'info', msg: 'git.worktrees.cleanup', parked: report.parked.length, removed: report.removed.length, keptDirty: report.keptDirty.length });
            }
          })
          .catch((e) => log({ level: 'warn', msg: 'git.worktrees.cleanup_failed', error: e instanceof Error ? e.message.slice(0, 200) : String(e) }));
      };
      run();
      setInterval(run, MAINTENANCE_INTERVAL_MS).unref?.();
    },
  };
}
