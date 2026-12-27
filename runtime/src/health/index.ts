import { statSync } from 'node:fs';
import type { Db } from '../db/index.js';

export interface HealthStatus {
  rssBytes: number;
  heapUsedBytes: number;
  heapTotalBytes: number;
  uptimeSec: number;
  dbSizeBytes: number;
  walSizeBytes: number;
  isPaused: boolean;
}

export class HealthManager {
  private dbPath: string;
  private paused = false;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
  }

  isPaused(): boolean {
    return this.paused;
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
  }

  status(): HealthStatus {
    const mem = process.memoryUsage();
    let dbSizeBytes = 0;
    let walSizeBytes = 0;
    try {
      dbSizeBytes = statSync(this.dbPath).size;
    } catch {
      dbSizeBytes = 0;
    }
    try {
      walSizeBytes = statSync(`${this.dbPath}-wal`).size;
    } catch {
      walSizeBytes = 0;
    }
    return {
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      heapTotalBytes: mem.heapTotal,
      uptimeSec: process.uptime(),
      dbSizeBytes,
      walSizeBytes,
      isPaused: this.paused,
    };
  }
}
