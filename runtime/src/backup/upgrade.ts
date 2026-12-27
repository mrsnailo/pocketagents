import { BackupError } from './errors.ts';
import { FORMAT_VERSION } from './format.ts';

/**
 * Record upgraders (spec "File format": older formatVersion or schema → run the record
 * upgraders, one step per version, then import).
 *
 * A backup's records are plain JSON keyed by section. Each step rewrites the records of
 * version `from` into version `from + 1`; validation always runs on the final version,
 * so an upgrader never has to be trusted to produce valid data.
 */

/** Raw (unvalidated) records by section; per-project sections are keyed by project id. */
export interface RawData {
  single: Record<string, unknown[]>;
  perProject: Record<string, Record<string, unknown[]>>;
  objects: Record<string, unknown>;
}

export interface Upgrader {
  from: number;
  describe: string;
  apply(data: RawData): RawData;
}

/** Version 1 is the first format, so there is nothing to upgrade yet. */
export const UPGRADERS: Upgrader[] = [];

export function upgradeData(data: RawData, fromVersion: number, upgraders: Upgrader[] = UPGRADERS, toVersion = FORMAT_VERSION): { data: RawData; steps: string[] } {
  const steps: string[] = [];
  let current = data;
  for (let v = fromVersion; v < toVersion; v++) {
    const step = upgraders.find((u) => u.from === v);
    if (!step) throw new BackupError('NO_UPGRADER', `This backup uses format ${fromVersion}, which this app can no longer read.`);
    current = step.apply(current);
    steps.push(step.describe);
  }
  return { data: current, steps };
}
