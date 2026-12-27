import { resolveModelGroup, type ModelGroup } from '../router/model-groups.js';

import type { ModelGroupsConfig } from '../../../shared/validation/model-groups.js';
import { defaultModelGroupsConfig } from '../../../shared/validation/model-groups.js';

// The validator lives at the shared boundary so the `pa` CLI bundles the same code.
export {
  MODEL_GROUPS_CONFIG_KEY,
  MODEL_PROVIDER_IDS,
  defaultModelGroupsConfig,
  validateModelGroupsConfig,
  type ModelGroupId,
  type ModelGroupsConfig,
  type ModelProviderId,
} from '../../../shared/validation/model-groups.js';

export function applyModelGroupOrder(group: ModelGroup, config: ModelGroupsConfig): ModelGroup {
  if (group.id !== '@fast' && group.id !== '@reasoning') return group;
  const order = config.groups[group.id].order;
  return { ...group, candidates: order.map(provider => ({ ...group.candidates.find(candidate => candidate.provider === provider)! })) };
}

export function modelGroupsCatalog(config: ModelGroupsConfig = defaultModelGroupsConfig()) {
  return { groups: (['@fast', '@reasoning'] as const).map(id => {
    const group = resolveModelGroup(id);
    return { id, label: id === '@fast' ? 'Fast' : 'Pro',
      candidates: group.candidates.map(({ provider, model }) => ({ provider, model })),
      order: [...config.groups[id].order],
    };
  }) };
}
