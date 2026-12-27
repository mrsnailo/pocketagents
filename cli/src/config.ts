import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** One phone this computer knows. The device token is the only secret and never printed. */
export interface PhoneEntry {
  /** `wss://127.0.0.1:<port>/api/v1` (USB, through adb forward) or `wss://<wifi-ip>:8790/api/v1`. */
  url: string;
  mode: 'usb' | 'wifi';
  /** Pinned SHA-256 hex of the phone's TLS certificate (set by pairing; for C1 pairings, by the first USB connect). */
  fingerprint?: string;
  token?: string;
  deviceId?: string;
  deviceName?: string;
  scopes?: string[];
  appVersion?: string;
  pairedAt?: number;
  adbSerial?: string;
}

export interface ConfigFile {
  version: 1;
  default?: string;
  phones: Record<string, PhoneEntry>;
}

export function configDir(env: NodeJS.ProcessEnv): string {
  if (env.POCKETAGENTS_CONFIG_DIR) return env.POCKETAGENTS_CONFIG_DIR;
  const base = env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(base, 'pocketagents');
}

/**
 * `~/.config/pocketagents/phones.json`, directory 0700 and file 0600, written atomically.
 * (An OS keychain backend can replace this later; the file layout stays the fallback.)
 */
export class ConfigStore {
  readonly path: string;
  constructor(readonly dir: string) {
    this.path = join(dir, 'phones.json');
  }

  load(): ConfigFile {
    if (!existsSync(this.path)) return { version: 1, phones: {} };
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<ConfigFile>;
      return { version: 1, default: parsed.default, phones: parsed.phones ?? {} };
    } catch {
      return { version: 1, phones: {} };
    }
  }

  save(config: ConfigFile): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    chmodSync(this.dir, 0o700);
    const temp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, this.path);
  }

  update(mutate: (config: ConfigFile) => void): ConfigFile {
    const config = this.load();
    mutate(config);
    this.save(config);
    return config;
  }

  /** File mode check for `pa doctor` (POSIX only). */
  permissionsOk(): boolean {
    if (!existsSync(this.path) || process.platform === 'win32') return true;
    return (statSync(this.path).mode & 0o077) === 0;
  }
}
