/**
 * Wiring for G1 (credentials, helper broker, accounts service) so the runtime entry
 * point only needs a few lines.
 */
import { dirname } from 'node:path';
import type { BridgeFrameExtension } from '../bridge/extensions.js';
import { GitAccountsService, type GitAccountsServiceOptions } from './accounts.js';
import { GitCredentialBroker, installCredentialHelper } from './credential-helper.js';
import type { GitConfigStore } from './credentials.js';
import type { GitInstallation } from './env.js';
import { GitHubAuthClient, type FetchLike } from './github-auth.js';
import { describeGitFailure, hostFromAccountRef, type GitIdentity, type GitRunner } from './runner.js';

export interface GitAccountsSetupOptions {
  runner: GitRunner;
  installation: GitInstallation;
  config: GitConfigStore;
  log?: GitAccountsServiceOptions['log'];
  fetchImpl?: FetchLike;
  env?: NodeJS.ProcessEnv;
}

export interface GitAccountsSetup {
  service: GitAccountsService;
  broker: GitCredentialBroker;
  /** Register with `bridge.registerFrameExtension`. */
  extension: BridgeFrameExtension;
  /** Late-bind the bridge broadcast (the bridge is created after the runner). */
  setBroadcast(fn: (type: string, payload: unknown) => void): void;
  /**
   * Resolve which account host a git root belongs to (the project's `account_ref`).
   * Until set, commits use the default GitHub account.
   */
  setProjectAccountResolver(fn: (root: string) => string | undefined): void;
  /** Commit identity for a git root: project account → default GitHub → null. */
  identityFor(root?: string): GitIdentity | null;
  /** Current access token for an account ref (refreshing first), for GitHub API calls. */
  accessToken(accountRef: string): Promise<string | undefined>;
}

export function setupGitAccounts(opts: GitAccountsSetupOptions): GitAccountsSetup {
  const env = opts.env ?? process.env;
  let broadcast: (type: string, payload: unknown) => void = () => {};
  let projectAccount: ((root: string) => string | undefined) | undefined;
  let registered: string[] = [];

  const service: GitAccountsService = new GitAccountsService({
    config: opts.config,
    github: new GitHubAuthClient({ fetchImpl: opts.fetchImpl }),
    broadcast: (type, payload) => broadcast(type, payload),
    log: opts.log,
    onSecretsChanged: (literals) => {
      for (const s of registered) opts.runner.removeSecret(s);
      for (const s of literals) opts.runner.addSecret(s);
      registered = literals;
    },
    validateRemote: async (url, credential, signal) => {
      const host = new URL(url).host;
      const result = await opts.runner.run(['ls-remote', '--heads', '--', url], {
        root: opts.installation.homeDir,
        accountRef: `git:${host}`,
        credential,
        timeoutMs: 30_000,
        maxOutputBytes: 64 * 1024,
        signal,
      });
      return result.code === 0 ? { ok: true } : { ok: false, error: describeGitFailure('ls-remote', result).replace(/^GIT_[A-Z_]+: (git ls-remote exited \d+: )?/, '') };
    },
  });

  const scriptPath = installCredentialHelper(dirname(opts.installation.homeDir));
  const broker = new GitCredentialBroker({
    scriptPath,
    // On Android process.execPath is the libnode_bin.so launcher in nativeLibraryDir.
    nodePath: env.POCKETAGENTS_NODE_BINARY || process.execPath,
    ldLibraryPath: env.LD_LIBRARY_PATH || undefined,
    resolve: (host) => service.credentialFor(host),
    log: opts.log,
  });
  opts.runner.setCredentialBroker(broker);

  return {
    service,
    broker,
    extension: {
      handleFrame: (conn, type, payload) => (type.startsWith('git.accounts.') || type.startsWith('git.github.') || type.startsWith('git.credentials.')
        ? service.handleFrame(conn, type, payload)
        : false),
      setSecret: (name, value) => service.setSecret(name, value),
    },
    setBroadcast(fn) {
      broadcast = fn;
    },
    setProjectAccountResolver(fn) {
      projectAccount = fn;
    },
    identityFor(root) {
      let host: string | undefined;
      if (root && projectAccount) {
        try {
          const ref = projectAccount(root);
          host = ref ? hostFromAccountRef(ref) ?? ref : undefined;
        } catch {
          host = undefined;
        }
      }
      return service.identityFor(host);
    },
    async accessToken(accountRef) {
      const host = hostFromAccountRef(accountRef);
      if (!host) return undefined;
      return (await service.credentialFor(host))?.password;
    },
  };
}
