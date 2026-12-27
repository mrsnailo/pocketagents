/**
 * Version-1 `model_groups` document: the one validator shared by Settings (via the
 * runtime bridge), the on-phone runtime, the runtime host CLI and the `pa` CLI
 * (docs/model-group-configuration.md). Pure: no runtime, router or Node imports.
 */
export const MODEL_GROUPS_CONFIG_KEY = 'model_groups';
export const MODEL_PROVIDER_IDS = ['opencode', 'kilo', 'gemini', 'nvidia', 'groq', 'openrouter'] as const;
export type ModelProviderId = typeof MODEL_PROVIDER_IDS[number];
export type ModelGroupId = '@fast' | '@reasoning';
export interface ModelGroupsConfig {
  version: 1;
  groups: Record<ModelGroupId, { order: ModelProviderId[] }>;
}

export function defaultModelGroupsConfig(): ModelGroupsConfig {
  return { version: 1, groups: {
    '@fast': { order: [...MODEL_PROVIDER_IDS] },
    '@reasoning': { order: [...MODEL_PROVIDER_IDS] },
  } };
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  return Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key));
}
function invalid(detail: string): never {
  throw new Error(`INVALID_MODEL_GROUPS_CONFIG: ${detail}`);
}

/** Shared by Settings, CLI, config-file import, writes, rollback, and routing. */
export function validateModelGroupsConfig(input: unknown): ModelGroupsConfig {
  if (!record(input) || !exactKeys(input, ['version', 'groups']) || input.version !== 1) {
    invalid('expected version 1 and groups only');
  }
  if (!record(input.groups) || !exactKeys(input.groups, ['@fast', '@reasoning'])) {
    invalid('both @fast and @reasoning are required');
  }
  const result = defaultModelGroupsConfig();
  for (const id of ['@fast', '@reasoning'] as const) {
    const group = input.groups[id];
    if (!record(group) || !exactKeys(group, ['order']) || !Array.isArray(group.order)) invalid(`${id} requires order only`);
    const order = group.order;
    if (order.length !== MODEL_PROVIDER_IDS.length || new Set(order).size !== MODEL_PROVIDER_IDS.length ||
        !order.every(item => typeof item === 'string' && (MODEL_PROVIDER_IDS as readonly string[]).includes(item))) {
      invalid(`${id} order must contain each supported provider exactly once`);
    }
    result.groups[id].order = [...order] as ModelProviderId[];
  }
  return result;
}
