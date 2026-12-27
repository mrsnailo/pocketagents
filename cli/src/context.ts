import { hostname } from 'node:os';
import { Args } from './args.ts';
import { adbDevices, adbForward, type AdbRunner } from './adb.ts';
import { GatewayClient, fingerprintPrefix, isLoopbackHost, type Expect, type Frame, type RequestOptions } from './client.ts';
import { ConfigStore, type PhoneEntry } from './config.ts';
import { discoverPhones, type Discover } from './discovery.ts';
import { CliError, EXIT, HINT_PAIR } from './errors.ts';
import { Output } from './output.ts';
import type { Prompter } from './prompt.ts';
import { versionMismatch } from './version.ts';

export const GLOBAL_FLAGS = ['json', 'phone', 'yes', 'quiet', 'no-color', 'url', 'help'] as const;
export const GATEWAY_PORT = 8790;

export interface Deps {
  argv: string[];
  env: NodeJS.ProcessEnv;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  isTTY: boolean;
  prompter: Prompter;
  adb: AdbRunner;
  readStdin: () => Promise<string>;
  hostname?: () => string;
  /** mDNS discovery; injectable for tests. */
  discover?: Discover;
}

export const DISCOVERY_MS = 3_000;

export const usbUrl = (port: number) => `wss://127.0.0.1:${port}/api/v1`;
export const wifiUrl = (host: string, port = GATEWAY_PORT) => `wss://${host.includes(':') ? `[${host}]` : host}:${port}/api/v1`;

/** C1 stored `ws://` URLs; the gateway is TLS-only since C2. */
export function normalizeEntry(entry: PhoneEntry): PhoneEntry {
  return entry.url.startsWith('ws://') ? { ...entry, url: `wss://${entry.url.slice(5)}` } : entry;
}

/** Everything a command needs: parsed args, output, config and a lazily opened gateway client. */
export class Ctx {
  readonly out: Output;
  readonly config: ConfigStore;
  readonly yes: boolean;
  private client: GatewayClient | null = null;
  private warnedVersion = false;

  constructor(readonly args: Args, readonly deps: Deps, configDir: string) {
    const json = args.bool('json');
    const color = deps.isTTY && !args.bool('no-color') && !deps.env.NO_COLOR;
    this.out = new Output({ stdout: deps.stdout, stderr: deps.stderr, isTTY: deps.isTTY }, json, args.bool('quiet'), color);
    this.config = new ConfigStore(configDir);
    this.yes = args.bool('yes');
  }

  get prompter(): Prompter { return this.deps.prompter; }
  get discover(): Discover { return this.deps.discover ?? discoverPhones; }
  get computerName(): string { return (this.deps.hostname ?? hostname)(); }

  /** The selected phone (`--phone`, else the default), plus an optional `--url` override. */
  phone(): { name: string; entry: PhoneEntry | undefined } {
    const config = this.config.load();
    const name = this.args.str('phone') ?? config.default ?? 'usb';
    const stored = config.phones[name];
    const entry = stored && normalizeEntry(stored);
    const url = this.args.str('url') ?? this.deps.env.PA_GATEWAY_URL;
    if (url) {
      // The token still only goes out over TLS to the pinned certificate (or to loopback over USB).
      let host = '';
      try { host = new URL(url).hostname; } catch { throw new CliError(EXIT.USAGE, `invalid --url ${url}`); }
      return { name, entry: { ...(entry ?? { mode: isLoopbackHost(host) ? 'usb' as const : 'wifi' as const }), url } };
    }
    return { name, entry };
  }

  /** Authenticated client for the selected phone. Exit 3 when not paired, 4 when unreachable. */
  async gateway(): Promise<GatewayClient> {
    if (this.client) return this.client;
    const { name, entry } = this.phone();
    if (!entry?.token) throw new CliError(EXIT.AUTH, 'this computer is not paired with a phone yet', HINT_PAIR);
    this.client = await this.connectPaired(name, entry, entry.token);
    this.checkVersion(this.client.ready.appVersion);
    return this.client;
  }

  /** Unauthenticated client (pairing only). The certificate is checked by SPAKE2, not by a pin. */
  async anonymous(entry: PhoneEntry): Promise<GatewayClient> {
    const notice = (t: string) => this.out.info(t);
    try {
      return await GatewayClient.connect(entry.url, undefined, { onNotice: notice });
    } catch (error) {
      if (!this.usbRetryable(error, entry)) throw error;
      await this.reforward(entry, error);
      return GatewayClient.connect(entry.url, undefined, { onNotice: notice });
    }
  }

  /**
   * Paired connection, trying in order: the saved address (USB re-runs `adb forward` once if
   * the phone was replugged), the phone found again by mDNS with the same certificate (Wi-Fi
   * address changed), then USB if a phone is plugged in. Whatever works is saved. The pinned
   * certificate is required everywhere except the first USB connect after a C1 pairing, which
   * pins it (the cable is the trust anchor there; Wi-Fi never pins silently).
   */
  private async connectPaired(name: string, entry: PhoneEntry, token: string): Promise<GatewayClient> {
    const notice = (t: string) => this.out.info(t);
    if (!entry.fingerprint && entry.mode !== 'usb') {
      throw new CliError(EXIT.AUTH, 'no pinned certificate for this phone', 'Pair again (`pa pair`), or connect once over USB: `pa connect --usb`.');
    }
    const attempt = (url: string) => GatewayClient.connect(url, token, { fingerprint: entry.fingerprint, onNotice: notice });
    let client: GatewayClient;
    let saved: Partial<PhoneEntry> = {};
    try {
      client = await attempt(entry.url);
    } catch (first) {
      if (!(first instanceof CliError) || first.exitCode !== EXIT.UNREACHABLE || this.args.str('url')) throw first;
      const found = await this.reconnectElsewhere(entry, first, attempt);
      client = found.client;
      saved = found.saved;
    }
    if (!entry.fingerprint) {
      saved.fingerprint = client.fingerprint;
      this.out.info(`Pinned the phone's certificate ${fingerprintPrefix(client.fingerprint)} (over USB).`);
    }
    if (Object.keys(saved).length) this.config.update((c) => { if (c.phones[name]) c.phones[name] = { ...normalizeEntry(c.phones[name]), ...saved }; });
    return client;
  }

  private async reconnectElsewhere(entry: PhoneEntry, first: CliError, attempt: (url: string) => Promise<GatewayClient>): Promise<{ client: GatewayClient; saved: Partial<PhoneEntry> }> {
    if (entry.mode === 'usb') {
      try {
        await this.reforward(entry, first);
        return { client: await attempt(entry.url), saved: {} };
      } catch (error) {
        if (!entry.fingerprint || !(error instanceof CliError) || error.exitCode !== EXIT.UNREACHABLE) throw error;
      }
    }
    if (entry.fingerprint) {
      const phone = (await this.discover(DISCOVERY_MS)).find((p) => p.fpPrefix && entry.fingerprint!.startsWith(p.fpPrefix));
      if (phone) {
        const url = wifiUrl(phone.host, phone.port);
        if (url !== entry.url) {
          const client = await attempt(url);
          this.out.info(`Reached the phone over Wi-Fi at ${phone.host}.`);
          return { client, saved: { url, mode: 'wifi' } };
        }
      }
      if (entry.mode === 'wifi') {
        const devices = await adbDevices(this.deps.adb).catch(() => [] as string[]);
        if (devices.length === 1) {
          await adbForward(this.deps.adb, GATEWAY_PORT, GATEWAY_PORT, devices[0]);
          const client = await attempt(usbUrl(GATEWAY_PORT));
          this.out.info('Reached the phone over USB.');
          return { client, saved: { url: usbUrl(GATEWAY_PORT), mode: 'usb' } };
        }
      }
    }
    throw first;
  }

  private usbRetryable(error: unknown, entry: PhoneEntry): error is CliError {
    return error instanceof CliError && error.exitCode === EXIT.UNREACHABLE && entry.mode === 'usb' && !this.args.str('url');
  }

  private async reforward(entry: PhoneEntry, original: CliError): Promise<void> {
    const port = Number(new URL(entry.url).port || GATEWAY_PORT);
    try { await adbForward(this.deps.adb, port, GATEWAY_PORT, entry.adbSerial ?? this.deps.env.ANDROID_SERIAL); } catch { throw original; }
  }

  checkVersion(appVersion: unknown): void {
    const mismatch = versionMismatch(appVersion);
    if (mismatch && !this.warnedVersion && !this.out.quiet) { this.warnedVersion = true; this.out.warn(mismatch); }
  }

  async request(type: string, payload: Record<string, unknown>, expect: Expect, options?: RequestOptions): Promise<Frame> {
    return (await this.gateway()).request(type, payload, expect, options);
  }

  /** Destructive actions need `--yes` or an interactive yes. */
  async confirm(question: string): Promise<void> {
    if (this.yes) return;
    if (!this.prompter.interactive) throw new CliError(EXIT.USAGE, `${question} Re-run with --yes to confirm.`);
    if (!(await this.prompter.confirm(question))) throw new CliError(EXIT.DENIED, 'cancelled');
  }

  close(): void { this.client?.close(); this.client = null; }
}
