/** Emit one structured event without interpolating arbitrary transport errors. */
export function logEvent(event: { level: 'info' | 'warn' | 'error'; msg: string; [key: string]: unknown }): void {
  process.stdout.write(`${JSON.stringify({ ts: Date.now(), pid: process.pid, ...event })}\n`);
}
