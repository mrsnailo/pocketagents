export interface CliProfile {
  id: string;
  binary: string;
  defaultVersion: string;
  capabilities: string[];
  buildArgs: (prompt: string, config?: Record<string, unknown>) => string[];
  parseOutputChunk?: (rawChunk: string) => string;
}

function kiloBuildArgs(prompt: string, config?: Record<string, unknown>): string[] {
  const args: string[] = ['run', prompt, '--no-interactive'];
  if (config && config.autoApply === true) args.push('--auto-apply');
  if (config && typeof config.model === 'string') args.push('--model', config.model);
  return args;
}

function opencodeBuildArgs(prompt: string, config?: Record<string, unknown>): string[] {
  const args: string[] = ['run', prompt, '--yes'];
  if (config && typeof config.model === 'string') args.push('--model', config.model);
  return args;
}

export const KILO_PROFILE: CliProfile = {
  id: 'kilo',
  binary: 'kilo',
  defaultVersion: '1.0.0',
  capabilities: ['code_edit', 'terminal_exec', 'refactor'],
  buildArgs: kiloBuildArgs,
};

export const OPENCODE_PROFILE: CliProfile = {
  id: 'opencode',
  binary: 'opencode',
  defaultVersion: '1.0.0',
  capabilities: ['code_edit', 'terminal_exec'],
  buildArgs: opencodeBuildArgs,
};

export const CLI_PROFILES: ReadonlyMap<string, CliProfile> = new Map([
  [KILO_PROFILE.id, KILO_PROFILE],
  [OPENCODE_PROFILE.id, OPENCODE_PROFILE],
]);

export function getCliProfile(id: string): CliProfile | undefined {
  return CLI_PROFILES.get(id);
}
