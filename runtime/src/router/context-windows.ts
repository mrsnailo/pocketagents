/**
 * Context window per model, so compaction starts where the model actually runs out of room
 * instead of at one conservative guess for every model.
 *
 * Sources, in order: the agent's own `loop.contextWindowTokens`, the window the provider's
 * `/models` listing reported, the family table below, then the conservative default.
 */
import type { ModelCandidate } from './model-groups.ts';

/** Used when nothing is known about a model. */
export const UNKNOWN_CONTEXT_WINDOW_TOKENS = 32_000;
/**
 * Upper bound on the window a turn works with. A model that accepts a million tokens still
 * answers slowly and expensively when every request carries them, on a phone most of all.
 */
export const WORKING_CONTEXT_CAP_TOKENS = 200_000;

/**
 * Published windows by model family, matched against the model id without its vendor prefix.
 * First match wins. Values are the smallest window of the family's current models, so an entry
 * can be too low but should not be too high; a wrong entry costs an early compaction, while a
 * missing one costs the 32k default.
 */
const FAMILY_WINDOWS: ReadonlyArray<readonly [RegExp, number]> = [
  [/^gemini-/, 1_000_000],
  [/^claude-/, 200_000],
  [/^(gpt-4\.1|gpt-5)/, 400_000],
  [/^(gpt-4o|gpt-4-turbo|o1|o3|o4)/, 128_000],
  [/^gpt-oss/, 131_072],
  [/^(meta-)?llama-?(3\.[1-3]|4)/, 131_072],
  [/^nemotron/, 128_000],
  [/^deepseek/, 64_000],
  [/^(qwen3|qwen-3)/, 131_072],
  [/^(kimi|moonshot)/, 128_000],
  [/^glm-(4\.[5-9]|[5-9])/, 128_000],
  [/^grok-/, 128_000],
  [/^mistral-(large|medium|small)/, 128_000],
];

function clampWindow(tokens: number): number {
  return Math.min(Math.floor(tokens), WORKING_CONTEXT_CAP_TOKENS);
}

/**
 * Window to plan a turn with for one model. `listed` is the window the provider's own model
 * listing reported, when the listing has been fetched.
 */
export function contextWindowFor(model: string, listed?: number): number {
  if (typeof listed === 'number' && Number.isFinite(listed) && listed >= 1_000) return clampWindow(listed);
  // "nvidia/nemotron-3.5…", "meta/llama-3.3…", "models/gemini-…": the family is the last segment.
  const family = model.toLowerCase().split('/').pop() ?? '';
  for (const [pattern, tokens] of FAMILY_WINDOWS) {
    if (pattern.test(family)) return clampWindow(tokens);
  }
  return UNKNOWN_CONTEXT_WINDOW_TOKENS;
}

/**
 * Window for a turn served by `candidates`: that of the first candidate that can take the request
 * (`usable`: a key is saved or none is needed, and its circuit is closed), because that candidate
 * serves the turn unless it fails. A later, smaller model reached by failover refuses an oversized
 * request and the next candidate is tried.
 */
export function groupContextWindow(
  candidates: readonly ModelCandidate[],
  usable: (candidate: ModelCandidate) => boolean,
  listed: (candidate: ModelCandidate) => number | undefined = () => undefined,
): number {
  const serving = candidates.find(usable);
  return serving ? contextWindowFor(serving.model, listed(serving)) : UNKNOWN_CONTEXT_WINDOW_TOKENS;
}
