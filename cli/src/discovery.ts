import makeMdns from 'multicast-dns';

/** A phone advertising Remote access over Wi-Fi (`_pocketagents._tcp`, see RemoteAccessManager). */
export interface DiscoveredPhone {
  name: string;
  host: string;
  port: number;
  /** First 16 hex chars of the certificate fingerprint (TXT `fp`); a hint only, never trusted. */
  fpPrefix: string;
}

export type Discover = (timeoutMs: number) => Promise<DiscoveredPhone[]>;

export const SERVICE = '_pocketagents._tcp.local';

interface Answer { name: string; type: string; data: unknown }

/** Turns mDNS answers (PTR → SRV/TXT → A) into phones. Pure; unit-tested. */
export function parseAnswers(answers: Answer[]): DiscoveredPhone[] {
  const instances = answers.filter((a) => a.type === 'PTR' && a.name === SERVICE).map((a) => String(a.data));
  const phones: DiscoveredPhone[] = [];
  for (const instance of new Set(instances)) {
    const srv = answers.find((a) => a.type === 'SRV' && a.name === instance)?.data as { port?: number; target?: string } | undefined;
    if (!srv?.port || !srv.target) continue;
    const ipv4 = answers.find((a) => a.type === 'A' && a.name === srv.target)?.data;
    if (typeof ipv4 !== 'string') continue;
    const txt = answers.find((a) => a.type === 'TXT' && a.name === instance)?.data;
    const entries = (Array.isArray(txt) ? txt : []).map((b) => Buffer.from(b as Uint8Array).toString('utf8'));
    const fp = entries.find((e) => e.startsWith('fp='))?.slice(3) ?? '';
    phones.push({ name: instance.slice(0, -(SERVICE.length + 1)).replace(/\\(.)/g, '$1'), host: ipv4, port: srv.port, fpPrefix: /^[0-9a-f]{16}$/i.test(fp) ? fp.toLowerCase() : '' });
  }
  return phones;
}

/** Asks the local network for PocketAgents phones; resolves with whatever answered in time. */
export const discoverPhones: Discover = (timeoutMs) => new Promise((resolve) => {
  let mdns: ReturnType<typeof makeMdns>;
  try { mdns = makeMdns(); } catch { resolve([]); return; }
  const answers: Answer[] = [];
  mdns.on('response', (packet: { answers?: Answer[]; additionals?: Answer[] }) => {
    answers.push(...(packet.answers ?? []), ...(packet.additionals ?? []));
  });
  mdns.on('error', () => { /* no multicast on this network: fall back to --host */ });
  const ask = () => mdns.query({ questions: [{ name: SERVICE, type: 'PTR' }] });
  ask();
  const again = setTimeout(ask, Math.min(1000, timeoutMs / 2));
  setTimeout(() => {
    clearTimeout(again);
    mdns.destroy();
    const byHost = new Map<string, DiscoveredPhone>();
    for (const phone of parseAnswers(answers)) byHost.set(`${phone.host}:${phone.port}`, phone);
    resolve([...byHost.values()]);
  }, timeoutMs);
});
