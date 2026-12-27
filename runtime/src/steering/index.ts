import { randomUUID } from 'node:crypto';

export interface SteeringInstruction {
  id: string;
  runId: string;
  instruction: string;
  ts: number;
}

export class SteeringManager {
  private activeRuns = new Set<string>();
  private queues = new Map<string, SteeringInstruction[]>();

  /** Mark a run as active so it can accept steering instructions. */
  setActive(runId: string): void {
    this.activeRuns.add(runId);
    if (!this.queues.has(runId)) this.queues.set(runId, []);
  }

  /** Mark a run as inactive; further steering is rejected and its queue cleared. */
  setInactive(runId: string): void {
    this.activeRuns.delete(runId);
    this.queues.delete(runId);
  }

  isActive(runId: string): boolean {
    return this.activeRuns.has(runId);
  }

  /**
   * Run a lifecycle block while marking runId active, automatically cleaning up on exit.
   * Consumers can drain instructions during execution iterations.
   */
  async withActiveRun<T>(runId: string, fn: (drain: () => SteeringInstruction[]) => Promise<T>): Promise<T> {
    this.setActive(runId);
    try {
      return await fn(() => this.drainSteering(runId));
    } finally {
      this.setInactive(runId);
    }
  }

  /**
   * Queue a steering instruction into an ACTIVE run's event loop.
   * Returns { queued: true } on success, or { queued: false, reason } if the run is inactive.
   */
  steer(runId: string, instruction: string): { queued: boolean; reason?: string; instructionId?: string } {
    if (!this.activeRuns.has(runId)) {
      return { queued: false, reason: 'RUN_NOT_ACTIVE' };
    }
    const id = randomUUID();
    const instr: SteeringInstruction = { id, runId, instruction, ts: Date.now() };
    this.queues.get(runId)!.push(instr);
    return { queued: true, instructionId: id };
  }

  /** Drain (consume and clear) queued steering instructions for a run, in order. */
  drainSteering(runId: string): SteeringInstruction[] {
    const q = this.queues.get(runId);
    if (!q) return [];
    const out = [...q];
    q.length = 0;
    return out;
  }

  queuedCount(runId: string): number {
    return this.queues.get(runId)?.length ?? 0;
  }
}
