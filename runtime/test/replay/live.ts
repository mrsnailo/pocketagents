/**
 * Live replay (R2, not in CI): sends the prompts of the replay cases that have a `live` check to
 * real models, several trials each, and prints the pass rate per model and case.
 *
 *   cd runtime
 *   npx tsx test/replay/live.ts --model opencode/<free-model> --model openrouter/<model> --trials 3 [--case <id>]
 *
 * Bridge logs go to stdout and results to stderr: append `>/dev/null` to see results only.
 * Keys come from the environment (`OPENROUTER_API_KEY`, `GROQ_API_KEY`, …) and are never
 * printed; `opencode` and `kilo` free models need none. Tools are the replay harness's local
 * fakes, so nothing outside the model call leaves the machine. The suggested set from the
 * roadmap is one strong, one cheap and one free model, three to five trials each.
 */
import { Router } from '../../src/router/index.ts';
import type { ModelGroup, ModelGroupStreamOptions } from '../../src/router/model-groups.ts';
import type { ChatMessage, StreamEvent } from '../../src/router/client.ts';
import { startReplay } from './harness.ts';
import { REPLAY_CASES } from './cases.ts';

class LiveRouter extends Router {
  constructor(private readonly provider: string, private readonly model: string) { super(); }
  override streamWithFallback(_group: ModelGroup | string, messages: ChatMessage[], options: ModelGroupStreamOptions = {}): AsyncGenerator<StreamEvent> {
    const free = this.provider === 'opencode' || this.provider === 'kilo';
    return super.streamWithFallback({ id: 'live', name: 'Live', candidates: [{ provider: this.provider, model: this.model, ...(free ? { isFree: true } : {}) }] }, messages, options);
  }
}

function arg(name: string): string[] {
  const out: string[] = [];
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) if (argv[i] === `--${name}` && argv[i + 1]) out.push(argv[++i]);
  return out;
}

async function main(): Promise<void> {
  const models = arg('model');
  const trials = Math.max(1, Math.min(10, Number(arg('trials')[0] ?? 3)));
  const only = new Set(arg('case'));
  if (models.length === 0) {
    console.error('usage: npx tsx test/replay/live.ts --model <provider>/<model> [--model …] [--trials 3] [--case id]');
    process.exit(1);
  }
  const cases = REPLAY_CASES.filter((c) => c.live && (only.size === 0 || only.has(c.id)));
  const results: Array<{ model: string; case: string; passed: number; trials: number; reasons: string[] }> = [];
  for (const spec of models) {
    const slash = spec.indexOf('/');
    if (slash <= 0) throw new Error(`--model must be provider/model, got ${spec}`);
    const provider = spec.slice(0, slash);
    const model = spec.slice(slash + 1);
    for (const c of cases) {
      const row = { model: spec, case: c.id, passed: 0, trials, reasons: [] as string[] };
      for (let t = 0; t < trials; t++) {
        const env = await startReplay(new LiveRouter(provider, model), { agentConfig: c.agentConfig });
        try {
          const outcome = await env.send(c.prompt);
          const failure = outcome.done.payload.status === 'failed'
            ? `turn failed: ${String(outcome.done.payload.error?.code ?? 'error')} ${String(outcome.done.payload.error?.message ?? '').slice(0, 160)}`
            : c.live!(outcome, env);
          if (failure === null) row.passed++;
          else row.reasons.push(failure);
        } catch (error) {
          row.reasons.push(error instanceof Error ? error.message.slice(0, 120) : 'error');
        } finally {
          env.cleanup();
        }
      }
      results.push(row);
      console.error(`${spec}  ${c.id}  ${row.passed}/${trials}${row.reasons.length ? `  (${[...new Set(row.reasons)].join('; ')})` : ''}`);
    }
  }
  const total = results.reduce((n, r) => n + r.passed, 0);
  const all = results.reduce((n, r) => n + r.trials, 0);
  console.error(`\npassed ${total}/${all}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
