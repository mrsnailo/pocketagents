import pkg from '../package.json' with { type: 'json' };

export const CLI_VERSION: string = pkg.version;

/** Major.minor must match the phone's app version (design §4.6). */
export function versionMismatch(appVersion: unknown): string | null {
  if (typeof appVersion !== 'string' || !/^\d+\.\d+/.test(appVersion)) return null;
  const mm = (v: string) => v.split('.').slice(0, 2).join('.');
  if (mm(appVersion) === mm(CLI_VERSION)) return null;
  return `pa ${CLI_VERSION} talks to PocketAgents ${appVersion}; versions differ. Update with: npm i -g @pocketagents/cli@${mm(appVersion)}`;
}
