import test from 'node:test';
import assert from 'node:assert/strict';
import { contextWindowFor, groupContextWindow, UNKNOWN_CONTEXT_WINDOW_TOKENS, WORKING_CONTEXT_CAP_TOKENS } from '../../src/router/context-windows.ts';
import { ModelCatalog, parseModelsResponse } from '../../src/router/models.ts';
import { resolveModelGroup } from '../../src/router/index.ts';
import { parseAgentLoopConfig, DEFAULT_CONTEXT_WINDOW_TOKENS } from '../../src/chat/tool-loop.ts';

test('contextWindowFor: known families, vendor prefixes, the working cap and the unknown default', () => {
  assert.equal(contextWindowFor('llama-3.3-70b-versatile'), 131_072);
  assert.equal(contextWindowFor('meta/llama-3.3-70b-instruct'), 131_072);
  assert.equal(contextWindowFor('nvidia/nemotron-3.5-lightning-30b-a3b'), 128_000);
  assert.equal(contextWindowFor('nemotron-3.5-lightning-free'), 128_000);
  assert.equal(contextWindowFor('deepseek-chat'), 64_000);
  assert.equal(contextWindowFor('gemini-flash-latest'), WORKING_CONTEXT_CAP_TOKENS, 'a million-token window is capped');
  assert.equal(contextWindowFor('openrouter/free'), UNKNOWN_CONTEXT_WINDOW_TOKENS);
  assert.equal(contextWindowFor('some-new-model'), UNKNOWN_CONTEXT_WINDOW_TOKENS);
  assert.equal(UNKNOWN_CONTEXT_WINDOW_TOKENS, DEFAULT_CONTEXT_WINDOW_TOKENS);
});

test('contextWindowFor: the window a provider listed wins over the family table', () => {
  assert.equal(contextWindowFor('deepseek-chat', 128_000), 128_000);
  assert.equal(contextWindowFor('some-new-model', 262_144), WORKING_CONTEXT_CAP_TOKENS);
  assert.equal(contextWindowFor('some-new-model', 16_384), 16_384);
  assert.equal(contextWindowFor('llama-3.3-70b-versatile', 0), 131_072, 'a missing or zero listing is ignored');
  assert.equal(contextWindowFor('llama-3.3-70b-versatile', Number.NaN), 131_072);
});

test('groupContextWindow: plans with the first candidate that can serve the turn', () => {
  const candidates = resolveModelGroup('@fast').candidates;
  // Everything usable: the head of the chain (opencode nemotron) serves.
  assert.equal(groupContextWindow(candidates, () => true), 128_000);
  // Only groq has a key and a closed circuit.
  assert.equal(groupContextWindow(candidates, (c) => c.provider === 'groq'), 131_072);
  // Only the catch-all free router: nothing is known about what it picks.
  assert.equal(groupContextWindow(candidates, (c) => c.provider === 'openrouter'), UNKNOWN_CONTEXT_WINDOW_TOKENS);
  assert.equal(groupContextWindow(candidates, (c) => c.provider === 'openrouter', () => 65_536), 65_536);
  assert.equal(groupContextWindow(candidates, () => false), UNKNOWN_CONTEXT_WINDOW_TOKENS);
});

test('parseAgentLoopConfig: the agent setting wins over the model window', () => {
  assert.equal(parseAgentLoopConfig({}, 131_072).contextWindowTokens, 131_072);
  assert.equal(parseAgentLoopConfig({ loop: { contextWindowTokens: 8_000 } }, 131_072).contextWindowTokens, 8_000);
  assert.equal(parseAgentLoopConfig({}).contextWindowTokens, DEFAULT_CONTEXT_WINDOW_TOKENS);
});

test('model listings keep the context window each provider states', async () => {
  assert.deepEqual(
    parseModelsResponse('openrouter', { data: [
      { id: 'a/one', context_length: 262144 },
      { id: 'a/two', top_provider: { context_length: 32768 } },
      { id: 'a/three' },
      { id: 'a/four', context_length: 'unknown' },
    ] }).map((m) => m.contextWindow),
    [262144, 32768, undefined, undefined],
  );
  assert.equal(parseModelsResponse('groq', { data: [{ id: 'llama-3.3-70b-versatile', context_window: 131072 }] })[0].contextWindow, 131072);
  assert.equal(parseModelsResponse('gemini', { data: [{ id: 'models/gemini-flash-latest', inputTokenLimit: 1048576 }] })[0].contextWindow, 1048576);

  let now = 0;
  const catalog = new ModelCatalog({
    now: () => now,
    ttlMs: 1000,
    fetch: (async () => new Response(JSON.stringify({ data: [{ id: 'llama-3.3-70b-versatile', context_window: 131072 }] }))) as typeof fetch,
  });
  assert.equal(catalog.knownContextWindow('groq', 'llama-3.3-70b-versatile'), undefined, 'nothing is known before a listing');
  await catalog.list((provider) => provider === 'groq' ? 'k' : undefined, 'groq');
  now = 60_000;
  assert.equal(catalog.knownContextWindow('groq', 'llama-3.3-70b-versatile'), 131072, 'a stale listing still knows the window');
  assert.equal(catalog.knownContextWindow('groq', 'other'), undefined);
  assert.equal(catalog.knownContextWindow('gemini', 'llama-3.3-70b-versatile'), undefined);
});
