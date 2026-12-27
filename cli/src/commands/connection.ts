import { existsSync } from 'node:fs';
import { adbDevices, adbForward } from '../adb.ts';
import { GatewayClient, fingerprintPrefix } from '../client.ts';
import type { PhoneEntry } from '../config.ts';
import { DISCOVERY_MS, GATEWAY_PORT, usbUrl, wifiUrl, type Ctx } from '../context.ts';
import type { DiscoveredPhone } from '../discovery.ts';
import { CliError, EXIT, HINT_PAIR, HINT_UNREACHABLE, usage } from '../errors.ts';
import { Spake2, confirmationMatches, pairingAad, pairingScalar } from '../pake.ts';
import { CLI_VERSION, versionMismatch } from '../version.ts';
import { listAgents } from './resolve.ts';

const SCOPES = ['read', 'chat', 'admin:config', 'admin:secrets'];

/**
 * Phone entry name for a connection: `--phone`, else the entry pinned to this certificate, else
 * the first of (transport name, default) that is free or not pinned to another phone, else a new
 * name. Another phone's token and pin are never overwritten implicitly.
 */
function entryNameFor(ctx: Ctx, fingerprint: string | undefined, mode: PhoneEntry['mode']): string {
  const explicit = ctx.args.str('phone');
  if (explicit) return explicit;
  const config = ctx.config.load();
  const pinned = fingerprint ? Object.entries(config.phones).find(([, e]) => e.fingerprint === fingerprint)?.[0] : undefined;
  if (pinned) return pinned;
  const usable = (name: string | undefined) => name !== undefined && (!config.phones[name]?.fingerprint || config.phones[name].fingerprint === fingerprint);
  const choice = [mode, config.default].find(usable);
  if (choice) return choice;
  const base = `phone-${(fingerprint ?? 'new').slice(0, 8)}`;
  for (let i = 1; ; i++) { const name = i === 1 ? base : `${base}-${i}`; if (!config.phones[name]) return name; }
}

/** mDNS lookup with a numbered choice when several phones answer. Exit 4 when none does. */
async function pickDiscovered(ctx: Ctx): Promise<DiscoveredPhone> {
  ctx.out.info('Looking for PocketAgents phones on this Wi-Fi…');
  const phones = await ctx.discover(DISCOVERY_MS);
  if (phones.length === 0) {
    throw new CliError(EXIT.UNREACHABLE, 'no phone answered on this Wi-Fi network',
      'On the phone: Settings › Remote access › turn on "Also over Wi-Fi" (same network as this computer). If your network blocks discovery, use `--host <phone-ip>` (shown on that screen).');
  }
  if (phones.length === 1) return phones[0];
  const list = phones.map((p, i) => `  ${i + 1}. ${p.name} — ${p.host}${p.fpPrefix ? ` · certificate ${fingerprintPrefix(p.fpPrefix)}` : ''}`).join('\n');
  if (!ctx.prompter.interactive) throw usage(`several phones answered:\n${list}`, 'Pick one with `--host <ip>`.');
  ctx.out.line(list);
  const choice = Number(await ctx.prompter.ask(`Which phone (1-${phones.length})? `));
  const phone = phones[choice - 1];
  if (!phone) throw usage('no such phone');
  return phone;
}

/** `pa connect --usb [--port N] [--serial S] | --wifi | --host <ip> [--port N]`: pick the transport and check reachability. */
export async function connect(ctx: Ctx): Promise<void> {
  const host = ctx.args.str('host');
  const wifi = ctx.args.bool('wifi');
  if ([ctx.args.bool('usb'), wifi, host !== undefined].filter(Boolean).length !== 1) {
    throw usage('choose one transport: `pa connect --usb`, `pa connect --wifi` or `pa connect --host <phone-ip>`');
  }
  let url: string;
  let mode: PhoneEntry['mode'];
  let label: string;
  let adbSerial: string | undefined;
  if (ctx.args.bool('usb')) {
    const port = ctx.args.num('port') ?? GATEWAY_PORT;
    const serial = ctx.args.str('serial') ?? ctx.deps.env.ANDROID_SERIAL;
    const device = await adbForward(ctx.deps.adb, port, GATEWAY_PORT, serial);
    url = usbUrl(port);
    mode = 'usb';
    label = `${device} over USB`;
    adbSerial = serial ? device : undefined;
  } else {
    const phone = host ? { name: host, host, port: ctx.args.num('port') ?? GATEWAY_PORT } : await pickDiscovered(ctx);
    url = wifiUrl(phone.host, phone.port);
    mode = 'wifi';
    label = `${phone.name === phone.host ? phone.host : `${phone.name} (${phone.host})`} over Wi-Fi`;
  }
  let probe: GatewayClient;
  try {
    probe = await GatewayClient.connect(url, undefined);
  } catch (error) {
    if (error instanceof CliError && error.exitCode === EXIT.UNREACHABLE) {
      throw new CliError(EXIT.UNREACHABLE, mode === 'usb' ? `USB forward is set, but Remote access is off on the phone (${error.message})` : `cannot reach the phone at ${url} (${error.message})`,
        mode === 'usb' ? 'On the phone: Settings › Remote access › turn it on (or tap Pair a computer).'
          : 'On the phone: Settings › Remote access › turn it on and turn on "Also over Wi-Fi". Phone and computer must be on the same network.');
    }
    throw error;
  }
  const { ready, fingerprint } = probe;
  probe.close();
  const name = entryNameFor(ctx, fingerprint, mode);
  const previous = ctx.config.load().phones[name];
  if (previous?.fingerprint && previous.fingerprint !== fingerprint) {
    ctx.out.warn(`This phone's certificate (${fingerprintPrefix(fingerprint)}) is not the one paired as "${name}" (${fingerprintPrefix(previous.fingerprint)}). Commands will refuse it until you run \`pa pair\`.`);
  }
  ctx.config.update((c) => {
    c.phones[name] = { ...(c.phones[name] ?? {}), url, mode, adbSerial: adbSerial ?? (mode === 'usb' ? c.phones[name]?.adbSerial : undefined) };
    c.default ??= name;
  });
  if (ctx.config.load().default !== name) ctx.out.info(`Saved as phone "${name}"; add --phone ${name} to use it (another phone is the default).`);
  ctx.checkVersion(ready.appVersion);
  const paired = Boolean(ctx.config.load().phones[name]?.token);
  ctx.out.result({ ok: true, phone: name, transport: mode, url, certificate: fingerprint, appVersion: ready.appVersion, pairingOpen: ready.pairingOpen, paired }, () => {
    ctx.out.line(`${ctx.out.ok('✓')} Connected to ${label} (${url})`);
    ctx.out.line(`  PocketAgents ${String(ready.appVersion)} · pa ${CLI_VERSION} · certificate ${fingerprintPrefix(fingerprint)}`);
    if (!paired) ctx.out.line(`  Next: tap Pair a computer on the phone, then run ${ctx.out.bold('pa pair')}`);
  });
}

/** Where `pa pair` should go: `--host`, `--wifi`, the saved phone, else USB if plugged in, else mDNS. */
async function pairTarget(ctx: Ctx): Promise<PhoneEntry> {
  const host = ctx.args.str('host');
  if (host) return { url: wifiUrl(host, ctx.args.num('port') ?? GATEWAY_PORT), mode: 'wifi' };
  if (ctx.args.bool('wifi')) { const p = await pickDiscovered(ctx); return { url: wifiUrl(p.host, p.port), mode: 'wifi' }; }
  if (ctx.args.bool('usb')) return usbTarget(ctx);
  const { entry } = ctx.phone();
  if (entry) return entry;
  const devices = await adbDevices(ctx.deps.adb).catch(() => [] as string[]);
  if (devices.length > 0) return usbTarget(ctx);
  const p = await pickDiscovered(ctx);
  return { url: wifiUrl(p.host, p.port), mode: 'wifi' };
}

async function usbTarget(ctx: Ctx): Promise<PhoneEntry> {
  const serial = ctx.deps.env.ANDROID_SERIAL;
  const device = await adbForward(ctx.deps.adb, GATEWAY_PORT, GATEWAY_PORT, serial);
  return { url: usbUrl(GATEWAY_PORT), mode: 'usb', adbSerial: serial ? device : undefined };
}

function pairingFailure(reason: string, p: Record<string, unknown>): CliError {
  if (reason === 'DENIED') return new CliError(EXIT.DENIED, 'pairing was declined on the phone (or not answered within 2 minutes)');
  if (reason === 'INVALID_CODE') return new CliError(EXIT.VALIDATION, `wrong code (${String(p.attemptsLeft)} attempts left)`,
    'Check the code on the phone (it changes each time you tap Pair a computer) and that the certificate printed above matches the one under the code. If the code is right but the certificate differs, something on this network is intercepting: pair over USB.');
  if (reason === 'LOCKED') return new CliError(EXIT.AUTH, `pairing is locked for ${Math.ceil(Number(p.retryAfterMs ?? 0) / 60_000)} min after too many wrong codes`);
  if (reason === 'PAIRING_NOT_OPEN') return new CliError(EXIT.AUTH, 'no pairing code is active (expired after 2 minutes, or not started)', 'On the phone: Settings › Remote access › Pair a computer.');
  if (reason === 'PAIRING_IN_PROGRESS') return new CliError(EXIT.CONFLICT, 'another pairing is waiting on the phone');
  return new CliError(EXIT.RUNTIME, `pairing failed: ${reason}`);
}

/**
 * `pa pair [--code 123456] [--name NAME] [--scopes a,b] [--usb|--wifi|--host IP]`.
 * SPAKE2 (RFC 9382) with the code as the password and the certificate this TLS connection
 * presented as AAD: the code never crosses the network, and a man-in-the-middle with its own
 * certificate cannot complete it. That certificate is then pinned for every later command.
 */
export async function pair(ctx: Ctx): Promise<void> {
  const scopes = ctx.args.list('scopes') ?? SCOPES;
  const unknown = scopes.filter((s) => !SCOPES.includes(s));
  if (unknown.length) throw usage(`unknown scope ${unknown.join(', ')}`, `Scopes: ${SCOPES.join(', ')}.`);
  let code = ctx.args.str('code');
  if (code !== undefined && !/^\d{6}$/.test(code.replace(/\s+/g, ''))) throw usage('the pairing code has 6 digits');
  if (code === undefined && !ctx.prompter.interactive) throw usage('missing --code', 'Pass the 6-digit code shown on the phone: `pa pair --code 123456`.');
  const computer = ctx.args.str('name') ?? ctx.computerName;
  const target = await pairTarget(ctx);
  const client = await ctx.anonymous(target);
  try {
    const fingerprint = client.fingerprint;
    ctx.out.info(`Phone certificate ${fingerprintPrefix(fingerprint)} — the phone shows the same under the code.`);
    if (client.ready.pairingOpen === false) ctx.out.info('No pairing code is showing yet. On the phone: Settings › Remote access › Pair a computer.');
    if (code === undefined) code = await ctx.prompter.ask('Enter the 6-digit code shown on the phone: ');
    code = code.replace(/\s+/g, '');
    if (!/^\d{6}$/.test(code)) throw usage('the pairing code has 6 digits');

    const party = Spake2.a(pairingScalar(code), { aad: pairingAad(fingerprint) });
    const start = (await client.request('gateway.pake.start', { pA: party.message.toString('base64') }, 'gateway.pake.start')).payload;
    if (start.ok !== true) {
      if (start.reason === undefined) throw new CliError(EXIT.RUNTIME, 'the phone does not support secure pairing', 'Update PocketAgents on the phone.');
      throw pairingFailure(String(start.reason), start);
    }
    let keys: ReturnType<Spake2['finish']>;
    try {
      keys = party.finish(Buffer.from(String(start.pB), 'base64'));
    } catch {
      throw new CliError(EXIT.AUTH, 'the phone sent an invalid pairing message', 'Do not continue on this network; pair over USB instead (`pa pair --usb`).');
    }
    const confirmed = (await client.request('gateway.pake.confirm', { cA: keys.confirmA.toString('base64') }, 'gateway.pake.confirm')).payload;
    if (confirmed.ok !== true) throw pairingFailure(String(confirmed.reason ?? 'FAILED'), confirmed);
    if (!confirmationMatches(keys.confirmB, Buffer.from(String(confirmed.cB ?? ''), 'base64'))) {
      throw new CliError(EXIT.AUTH, 'the phone could not prove it knows the code', 'Do not continue on this network; pair over USB instead (`pa pair --usb`).');
    }

    const reply = await client.request('gateway.pair', { name: computer, scopes }, 'gateway.pair', {
      timeoutMs: 150_000,
      onProgress: (f) => { if (f.type === 'gateway.pair.pending') ctx.out.info('Waiting for you to confirm on the phone…'); },
    });
    const p = reply.payload;
    if (p.ok !== true) throw pairingFailure(String(p.reason ?? 'FAILED'), p);
    const device = p.device as { id: string; name: string; scopes: string[] };
    const name = entryNameFor(ctx, fingerprint, target.mode);
    ctx.config.update((c) => {
      c.phones[name] = { ...(c.phones[name] ?? {}), ...target, fingerprint, token: String(p.token), deviceId: device.id, deviceName: device.name, scopes: device.scopes,
        appVersion: String(client.ready.appVersion ?? ''), pairedAt: Date.now() };
      c.default ??= name;
    });
    if (ctx.config.load().default !== name) ctx.out.info(`Saved as phone "${name}"; add --phone ${name} to use it (another phone is the default).`);
    ctx.checkVersion(client.ready.appVersion);
    ctx.out.result({ ok: true, phone: name, transport: target.mode, certificate: fingerprint, device: { id: device.id, name: device.name, scopes: device.scopes } }, () => {
      ctx.out.line(`${ctx.out.ok('✓')} Paired as ${device.name} over ${target.mode === 'usb' ? 'USB' : 'Wi-Fi'}. Scopes: ${device.scopes.join(', ')}`);
      ctx.out.line(`  Token saved to ${ctx.config.path} (0600); certificate ${fingerprintPrefix(fingerprint)} pinned. Try ${ctx.out.bold('pa status')}.`);
    });
  } finally {
    client.close();
  }
}

interface Health { rssBytes?: number; uptimeSec?: number; isPaused?: boolean }

/** `pa status` and bare `pa`: node, runtime, agents, asks, usage today. */
export async function status(ctx: Ctx, dashboard = false): Promise<void> {
  const { entry } = ctx.phone();
  if (!entry?.token) {
    if (dashboard && !ctx.out.json) {
      ctx.out.line('No phone paired yet.');
      ctx.out.line('  1. On your phone: Settings › Remote access › Pair a computer');
      ctx.out.line(`  2. Over USB: ${ctx.out.bold('pa connect --usb')} then ${ctx.out.bold('pa pair')}`);
      ctx.out.line(`     Same Wi-Fi: turn on "Also over Wi-Fi" there, then ${ctx.out.bold('pa pair --wifi')}`);
      return;
    }
    throw new CliError(EXIT.AUTH, 'this computer is not paired with a phone yet', HINT_PAIR);
  }
  const gw = (await ctx.request('gateway.status', {}, 'gateway.status')).payload;
  const health = (await ctx.request('health.query', {}, 'health.status')).payload as Health;
  const agents = await listAgents(ctx);
  const asks = ((await ctx.request('approvals.list', {}, 'approvals.list')).payload.approvals ?? []) as unknown[];
  const usage = (await ctx.request('usage.query', { range: 'today', groupBy: 'agent' }, 'usage.summary')).payload.summary as { totals?: { costUsd?: number; inputTokens?: number; outputTokens?: number } } | undefined;
  const remote = gw.remote as { expiresAt?: number; mode?: string } | undefined;
  const result = {
    appVersion: gw.appVersion, cliVersion: CLI_VERSION, runtime: health.isPaused ? 'PAUSED' : 'ACTIVE', runtimeRssMb: health.rssBytes ? +(health.rssBytes / 1048576).toFixed(1) : null,
    uptimeSec: health.uptimeSec ?? null, agents: agents.length, asksWaiting: asks.length, costTodayUsd: usage?.totals?.costUsd ?? 0,
    tokensToday: (usage?.totals?.inputTokens ?? 0) + (usage?.totals?.outputTokens ?? 0),
    remote: { mode: remote?.mode ?? 'usb', expiresAt: remote?.expiresAt ?? null }, device: (gw.device as { name?: string })?.name,
    transport: ctx.phone().entry?.mode ?? entry.mode, certificate: ctx.phone().entry?.fingerprint ?? null,
  };
  ctx.out.result(result, () => {
    const until = remote?.expiresAt ? new Date(remote.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—';
    ctx.out.line(`Node: ${result.runtime === 'PAUSED' ? ctx.out.attention('paused') : 'awake'} · ${result.agents} agents · $${result.costTodayUsd.toFixed(2)} today · ${result.asksWaiting} ask${result.asksWaiting === 1 ? '' : 's'} waiting`);
    ctx.out.line(ctx.out.dim(`PocketAgents ${String(result.appVersion)} · pa ${CLI_VERSION} · runtime ${result.runtimeRssMb ?? '?'} MB · via ${result.transport === 'usb' ? 'USB' : 'Wi-Fi'} · remote access until ${until} · this computer: ${result.device ?? '?'}`));
    if (result.asksWaiting > 0) ctx.out.line(`  → ${ctx.out.bold('pa asks')}`);
  });
}

/** `pa doctor`: computer toolchain + phone checks with fix hints. */
export async function doctor(ctx: Ctx): Promise<void> {
  const checks: Array<{ check: string; ok: boolean; detail: string; hint?: string; exit?: number }> = [];
  const add = (check: string, ok: boolean, detail: string, hint?: string, exit?: number) => checks.push({ check, ok, detail, hint, exit });
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  add('node', nodeMajor >= 24, `Node ${process.versions.node}`, 'pa needs Node 24 or newer.');
  let devices: string[] = [];
  try { devices = await adbDevices(ctx.deps.adb); add('adb', true, devices.length ? `devices: ${devices.join(', ')}` : 'no device connected', devices.length ? undefined : 'Connect the phone by USB and allow USB debugging.'); }
  catch { add('adb', false, 'adb not found', 'Install Android platform-tools (needed for USB mode).', EXIT.UNREACHABLE); }
  add('config', ctx.config.permissionsOk(), existsSync(ctx.config.path) ? `${ctx.config.path}` : 'no config yet', `chmod 600 ${ctx.config.path}`);
  const { entry } = ctx.phone();
  add('paired', Boolean(entry?.token), entry?.token ? `as ${entry.deviceName ?? '?'} (${(entry.scopes ?? []).join(', ')})` : 'not paired', HINT_PAIR, EXIT.AUTH);
  if (entry?.token) {
    try {
      const gw = (await ctx.request('gateway.status', {}, 'gateway.status', { timeoutMs: 10_000 })).payload;
      add('gateway', true, `reachable at ${entry.url}`);
      const mismatch = versionMismatch(gw.appVersion);
      add('version', mismatch === null, `phone ${String(gw.appVersion)} · pa ${CLI_VERSION}`, mismatch ?? undefined);
      try {
        const health = (await ctx.request('health.query', {}, 'health.status')).payload as Health;
        add('runtime', !health.isPaused, health.isPaused ? 'paused' : `awake · ${health.rssBytes ? (health.rssBytes / 1048576).toFixed(1) : '?'} MB`, 'Resume the node on the phone (Node tab).', EXIT.RUNTIME);
        const providers = ((await ctx.request('keys.status', {}, 'keys.status')).payload.providers ?? []) as Array<{ provider: string; configured: boolean }>;
        const configured = providers.filter((p) => p.configured).map((p) => p.provider);
        add('providers', true, configured.length ? `keys: ${configured.join(', ')}` : 'no provider keys (keyless providers still work)', configured.length ? undefined : '`pa provider key set <provider> --from-env VAR`');
      } catch (error) {
        add('runtime', false, error instanceof Error ? error.message : String(error), 'Open PocketAgents on the phone.', EXIT.RUNTIME);
      }
    } catch (error) {
      const auth = error instanceof CliError && error.exitCode === EXIT.AUTH;
      add('gateway', false, error instanceof Error ? error.message : String(error), auth ? HINT_PAIR : HINT_UNREACHABLE, auth ? EXIT.AUTH : EXIT.UNREACHABLE);
    }
  }
  ctx.out.result({ ok: checks.every((c) => c.ok), checks }, () => {
    for (const c of checks) {
      ctx.out.line(`${c.ok ? ctx.out.ok('✓') : ctx.out.attention('✗')} ${c.check.padEnd(9)} ${c.detail}`);
      if (!c.ok && c.hint) ctx.out.line(`  ${ctx.out.dim('fix:')} ${c.hint}`);
    }
  });
  const failed = checks.find((c) => !c.ok);
  if (failed) throw new CliError((failed.exit ?? EXIT.RUNTIME) as 3 | 4 | 7, `doctor found a problem: ${failed.check}`);
}

interface Device { id: string; name: string; scopes: string[]; lastSeenAt: number | null; expiresAt: number; current: boolean }

/** `pa devices`: computers paired with this phone. */
export async function devices(ctx: Ctx): Promise<void> {
  const list = ((await ctx.request('gateway.devices', {}, 'gateway.devices')).payload.devices ?? []) as Device[];
  ctx.out.result({ devices: list }, () => ctx.out.table(list.map((d) => ({
    ...d, name: d.current ? `${d.name} (this computer)` : d.name,
    lastSeen: d.lastSeenAt ? new Date(d.lastSeenAt).toLocaleString() : 'never', expires: new Date(d.expiresAt).toLocaleDateString(),
  })), [['id', 'ID'], ['name', 'NAME'], ['scopes', 'SCOPES'], ['lastSeen', 'LAST SEEN'], ['expires', 'EXPIRES']]));
}

/** `pa unpair [device]`: revoke this computer (default) or another one. */
export async function unpair(ctx: Ctx): Promise<void> {
  const ref = ctx.args.positional[0];
  let deviceId: string | undefined;
  if (ref) {
    const list = ((await ctx.request('gateway.devices', {}, 'gateway.devices')).payload.devices ?? []) as Device[];
    const match = list.find((d) => d.id === ref) ?? list.find((d) => d.name.toLowerCase() === ref.toLowerCase());
    if (!match) throw new CliError(EXIT.VALIDATION, `no paired computer "${ref}"`, 'See `pa devices`.');
    deviceId = match.id;
  }
  await ctx.confirm(ref ? `Unpair ${ref}?` : 'Unpair this computer?');
  const reply = (await ctx.request('gateway.unpair', deviceId ? { deviceId } : {}, 'gateway.unpair')).payload;
  if (reply.ok !== true) throw new CliError(EXIT.VALIDATION, `unpair failed: ${String(reply.reason)}`);
  const self = !deviceId || deviceId === ctx.phone().entry?.deviceId;
  if (self) {
    const name = ctx.args.str('phone') ?? ctx.config.load().default ?? 'usb';
    ctx.config.update((c) => { const e = c.phones[name]; if (e) { delete e.token; delete e.deviceId; delete e.scopes; } });
  }
  ctx.out.result({ ok: true, deviceId: reply.deviceId, self }, () => ctx.out.line(`${ctx.out.ok('✓')} Unpaired${self ? ' this computer' : ` ${ref}`}.`));
}
