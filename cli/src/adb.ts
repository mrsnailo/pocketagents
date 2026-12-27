import { execFile } from 'node:child_process';
import { CliError, EXIT } from './errors.ts';

export interface AdbResult { code: number; stdout: string; stderr: string }
export type AdbRunner = (args: string[]) => Promise<AdbResult>;

export const realAdb: AdbRunner = (args) => new Promise((resolve) => {
  execFile('adb', args, { timeout: 15_000 }, (error, stdout, stderr) => {
    const code = error ? (typeof (error as NodeJS.ErrnoException).code === 'number' ? Number((error as NodeJS.ErrnoException).code) : 127) : 0;
    resolve({ code, stdout: String(stdout), stderr: String(stderr || (error && (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'adb not found' : '')) });
  });
});

/** Online devices from `adb devices`. */
export async function adbDevices(adb: AdbRunner): Promise<string[]> {
  const r = await adb(['devices']);
  if (r.code !== 0) throw new CliError(EXIT.UNREACHABLE, 'adb is not available', 'Install Android platform-tools and make sure `adb` is on PATH.');
  return r.stdout.split('\n').slice(1).map((l) => l.trim().split(/\s+/)).filter((p) => p.length >= 2 && p[1] === 'device').map((p) => p[0]);
}

/** `adb [-s serial] forward tcp:<local> tcp:<remote>`; picks the only device when no serial is given. */
export async function adbForward(adb: AdbRunner, localPort: number, remotePort: number, serial?: string): Promise<string> {
  const devices = await adbDevices(adb);
  if (devices.length === 0) throw new CliError(EXIT.UNREACHABLE, 'no phone connected over USB', 'Connect the phone, enable USB debugging and accept the prompt on the phone.');
  const target = serial ?? (devices.length === 1 ? devices[0] : undefined);
  if (!target) throw new CliError(EXIT.USAGE, `several devices are connected: ${devices.join(', ')}`, 'Pick one with `pa connect --usb --serial <id>` or ANDROID_SERIAL.');
  if (!devices.includes(target)) throw new CliError(EXIT.UNREACHABLE, `device ${target} is not connected`);
  const r = await adb(['-s', target, 'forward', `tcp:${localPort}`, `tcp:${remotePort}`]);
  if (r.code !== 0) throw new CliError(EXIT.UNREACHABLE, `adb forward failed: ${r.stderr.trim() || r.code}`);
  return target;
}
