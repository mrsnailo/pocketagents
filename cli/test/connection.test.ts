import test from 'node:test';
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { MockGateway, TOKEN, certFingerprint, harness, type Frame } from './helpers.ts';
import type { AdbRunner } from '../src/adb.ts';
import { parseAnswers, type DiscoveredPhone } from '../src/discovery.ts';
import { Spake2, pairingAad, pairingScalar } from '../src/pake.ts';

/** The genuine phone's half of SPAKE2, bound to the genuine certificate (for the relay test). */
class Spake2Phone {
  private keys?: ReturnType<Spake2['finish']>;
  private readonly party: Spake2;
  constructor(code: string, fingerprint: string) { this.party = Spake2.b(pairingScalar(code), { aad: pairingAad(fingerprint) }); }
  start(pA: string): string { this.keys = this.party.finish(Buffer.from(pA, 'base64')); return this.party.message.toString('base64'); }
  confirm(cA: string): boolean { return this.keys !== undefined && this.keys.confirmA.equals(Buffer.from(cA, 'base64')); }
}

function fakeAdb(calls: string[][], devices = 'emulator-5554\tdevice'): AdbRunner {
  return async (args) => { calls.push(args); return args[0] === 'devices' ? { code: 0, stdout: `List of devices attached\n${devices}\n`, stderr: '' } : { code: 0, stdout: '', stderr: '' }; };
}

test('connect --usb runs adb forward and checks the gateway', async () => {
  const gw = await new MockGateway().start();
  const port = Number(new URL(gw.url).port);
  const h = harness();
  try {
    const calls: string[][] = [];
    // The mock listens on a random port; forward "maps" it by using that port locally.
    const r = await h.pa(['connect', '--usb', '--port', String(port), '--json'], { adb: fakeAdb(calls) });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(calls[1], ['-s', 'emulator-5554', 'forward', `tcp:${port}`, 'tcp:8790']);
    assert.equal(r.json.appVersion, '0.11.0');
    assert.equal(h.config.load().phones.usb.url, `wss://127.0.0.1:${port}/api/v1`);
    assert.equal(r.json.certificate, gw.fingerprint);
  } finally { gw.stop(); h.cleanup(); }
});

test('connect needs exactly one transport; no device is exit 4; several devices need --serial', async () => {
  const h = harness();
  try {
    assert.equal((await h.pa(['connect'])).code, 1);
    assert.equal((await h.pa(['connect', '--usb', '--wifi'])).code, 1);
    assert.equal((await h.pa(['connect', '--usb'], { adb: fakeAdb([], '') })).code, 4);
    const many = await h.pa(['connect', '--usb'], { adb: fakeAdb([], 'a\tdevice\nb\tdevice') });
    assert.equal(many.code, 1);
    assert.match(many.stderr, /--serial/);
  } finally { h.cleanup(); }
});

test('connect reports Remote access off as unreachable with a fix hint', async () => {
  const h = harness();
  try {
    const r = await h.pa(['connect', '--usb', '--port', '1'], { adb: fakeAdb([]) });
    assert.equal(r.code, 4);
    assert.match(r.stderr, /Remote access/);
  } finally { h.cleanup(); }
});

test('pair runs SPAKE2: the code never crosses the socket; token and certificate are saved 0600', async () => {
  const gw = await new MockGateway().start();
  const h = harness(gw, false);
  try {
    const r = await h.pa(['pair', '--code', '482 913']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, /confirm on the phone/);
    assert.match(r.stderr, new RegExp(gw.fingerprint.slice(0, 4).toUpperCase()));
    assert.doesNotMatch(r.stdout + r.stderr, /new-token/);
    assert.doesNotMatch(JSON.stringify(gw.received), /482913|482 913/, 'the code must not be sent');
    assert.deepEqual(gw.received.map((f) => f.type), ['gateway.pake.start', 'gateway.pake.confirm', 'gateway.pair']);
    assert.equal(gw.sent('gateway.pair')[0].payload.name, 'test-mac');
    const entry = h.config.load().phones.usb;
    assert.equal(entry.token, 'new-token');
    assert.equal(entry.fingerprint, gw.fingerprint);
    assert.deepEqual(entry.scopes, ['read', 'chat', 'admin:config', 'admin:secrets']);
    if (process.platform !== 'win32') assert.equal(statSync(h.config.path).mode & 0o777, 0o600);
  } finally { gw.stop(); h.cleanup(); }
});

test('pair maps wrong code, denied, locked and not-open to exit codes 2, 6, 3, 3', async () => {
  const gw = await new MockGateway().start();
  const h = harness(gw, false);
  try {
    const wrong = await h.pa(['pair', '--code', '000000']);
    assert.equal(wrong.code, 2, wrong.stderr);
    assert.match(wrong.stderr, /wrong code \(4 attempts left\)/);
    assert.equal(gw.sent('gateway.pair').length, 0, 'no pair request after a failed confirmation');

    gw.on('gateway.pair', (_p, f) => ({ type: 'gateway.pair', payload: { replyTo: f.id, ok: false, reason: 'DENIED' } }));
    assert.equal((await h.pa(['pair', '--code', '482913'])).code, 6);
    gw.handlers.delete('gateway.pair');

    for (const reason of ['LOCKED', 'PAIRING_NOT_OPEN']) {
      gw.on('gateway.pake.start', (_p, f) => ({ type: 'gateway.pake.start', payload: { replyTo: f.id, ok: false, reason, retryAfterMs: 300000 } }));
      const r = await h.pa(['pair', '--code', '482913']);
      assert.equal(r.code, 3, `${reason}: ${r.stderr}`);
    }
    assert.equal((await h.pa(['pair'])).code, 1, 'non-interactive pair needs --code');
    assert.equal((await h.pa(['pair', '--code', '12'])).code, 1);
    assert.equal(h.config.load().phones.usb.token, undefined);
  } finally { gw.stop(); h.cleanup(); }
});

test('pair through a man-in-the-middle certificate fails even with the right code', async () => {
  // The relay presents its own certificate; the real phone binds SPAKE2 to the genuine one.
  const relay = await new MockGateway('other').start();
  let phone: Spake2Phone | undefined;
  relay.on('gateway.pake.start', (p, f) => {
    phone = new Spake2Phone(relay.pairingCode, certFingerprint('gateway'));
    return { type: 'gateway.pake.start', payload: { replyTo: f.id, ok: true, pB: phone.start(p.pA) } };
  });
  relay.on('gateway.pake.confirm', (p, f) => {
    const ok = phone?.confirm(p.cA) ?? false;
    return { type: 'gateway.pake.confirm', payload: ok ? { replyTo: f.id, ok: true } : { replyTo: f.id, ok: false, reason: 'INVALID_CODE', attemptsLeft: 4 } };
  });
  const h = harness(relay, false);
  try {
    const r = await h.pa(['pair', '--code', relay.pairingCode]);
    assert.equal(r.code, 2, r.stderr);
    assert.equal(relay.sent('gateway.pair').length, 0);
    assert.equal(h.config.load().phones.usb.token, undefined);
  } finally { relay.stop(); h.cleanup(); }
});

test('pair refuses a phone that cannot prove it knows the code', async () => {
  const gw = await new MockGateway().start();
  gw.on('gateway.pake.confirm', (_p, f) => ({ type: 'gateway.pake.confirm', payload: { replyTo: f.id, ok: true, cB: Buffer.alloc(32).toString('base64') } }));
  const h = harness(gw, false);
  try {
    const r = await h.pa(['pair', '--code', '482913']);
    assert.equal(r.code, 3, r.stderr);
    assert.equal(gw.sent('gateway.pair').length, 0);
  } finally { gw.stop(); h.cleanup(); }
});

test('pair prompts for the code when interactive', async () => {
  const gw = await new MockGateway().start();
  gw.pairingCode = '111111';
  const h = harness(gw, false);
  try {
    const r = await h.pa(['pair', '--scopes', 'read'], { prompter: { interactive: true, ask: async () => '111111' } });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual((gw.sent('gateway.pair')[0] as Frame).payload.scopes, ['read']);
  } finally { gw.stop(); h.cleanup(); }
});

test('a pinned phone presenting another certificate gets no token (exit 3)', async () => {
  const impostor = await new MockGateway('other').start();
  const h = harness(impostor);
  try {
    h.config.update((c) => { c.phones.usb.fingerprint = certFingerprint('gateway'); });
    const r = await h.pa(['agent', 'list']);
    assert.equal(r.code, 3, r.stderr);
    assert.match(r.stderr, /different certificate/);
    assert.deepEqual(impostor.tokensSeen, [], 'the token must not be sent before the certificate is checked');
  } finally { impostor.stop(); h.cleanup(); }
});

test('a Wi-Fi phone without a pinned certificate never gets the token', async () => {
  const gw = await new MockGateway().start();
  const h = harness(gw);
  try {
    h.config.update((c) => { c.phones.usb = { ...c.phones.usb, url: gw.url.replace('127.0.0.1', 'localhost'), mode: 'wifi', fingerprint: undefined }; });
    const r = await h.pa(['agent', 'list']);
    assert.equal(r.code, 3, r.stderr);
    assert.deepEqual(gw.tokensSeen, []);
  } finally { gw.stop(); h.cleanup(); }
});

test('a C1 USB pairing (ws://, no pin) upgrades to TLS and pins over USB', async () => {
  const gw = await new MockGateway().start();
  const h = harness(gw);
  try {
    h.config.update((c) => { c.phones.usb = { ...c.phones.usb, url: gw.url.replace('wss://', 'ws://'), fingerprint: undefined }; });
    const r = await h.pa(['agent', 'list']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, /Pinned the phone's certificate/);
    const entry = h.config.load().phones.usb;
    assert.equal(entry.fingerprint, gw.fingerprint);
    assert.equal(entry.url, gw.url);
  } finally { gw.stop(); h.cleanup(); }
});

test('connect --wifi finds the phone by mDNS; several phones need --host', async () => {
  const gw = await new MockGateway().start();
  const h = harness();
  const found: DiscoveredPhone = { name: 'PocketAgents Pixel 8', host: '127.0.0.1', port: 0, fpPrefix: '' };
  try {
    found.port = gw.port;
    const r = await h.pa(['connect', '--wifi', '--json'], { discover: async () => [found] });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.transport, 'wifi');
    assert.equal(h.config.load().phones.wifi.url, gw.url);
    const none = await h.pa(['connect', '--wifi']);
    assert.equal(none.code, 4);
    assert.match(none.stderr, /--host/);
    const many = await h.pa(['connect', '--wifi'], { discover: async () => [found, { ...found, host: '127.0.0.2' }] });
    assert.equal(many.code, 1);
  } finally { gw.stop(); h.cleanup(); }
});

test('a computer paired over USB reuses its token and pin over Wi-Fi', async () => {
  const gw = await new MockGateway().start();
  const h = harness(gw);
  try {
    const c = await h.pa(['connect', '--host', 'localhost', '--port', String(gw.port), '--json']);
    assert.equal(c.code, 0, c.stderr);
    assert.equal(c.json.phone, 'usb', 'same certificate → same phone entry');
    const entry = h.config.load().phones.usb;
    assert.equal(entry.mode, 'wifi');
    assert.equal(entry.token, TOKEN);
    const r = await h.pa(['status', '--json']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.transport, 'wifi');
  } finally { gw.stop(); h.cleanup(); }
});

test('a Wi-Fi phone whose address changed is found again by its certificate', async () => {
  const gw = await new MockGateway().start();
  const h = harness(gw);
  try {
    h.config.update((c) => { c.phones.usb = { ...c.phones.usb, url: 'wss://127.0.0.1:1/api/v1', mode: 'wifi' }; });
    const discover = async () => [
      { name: 'someone else', host: '127.0.0.1', port: 2, fpPrefix: certFingerprint('other').slice(0, 16) },
      { name: 'mine', host: 'localhost', port: gw.port, fpPrefix: gw.fingerprint.slice(0, 16) },
    ];
    const r = await h.pa(['agent', 'list'], { discover });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(h.config.load().phones.usb.url, `wss://localhost:${gw.port}/api/v1`);
  } finally { gw.stop(); h.cleanup(); }
});

test('mDNS answers parse into phones; TXT fingerprint is only a hint', () => {
  const answers = [
    { name: '_pocketagents._tcp.local', type: 'PTR', data: 'PocketAgents Pixel 8._pocketagents._tcp.local' },
    { name: 'PocketAgents Pixel 8._pocketagents._tcp.local', type: 'SRV', data: { port: 8790, target: 'Android-3.local' } },
    { name: 'PocketAgents Pixel 8._pocketagents._tcp.local', type: 'TXT', data: [Buffer.from('v=1'), Buffer.from('fp=0123456789ABCDEF')] },
    { name: 'Android-3.local', type: 'A', data: '192.168.1.23' },
    { name: '_pocketagents._tcp.local', type: 'PTR', data: 'Broken._pocketagents._tcp.local' },
  ];
  assert.deepEqual(parseAnswers(answers), [{ name: 'PocketAgents Pixel 8', host: '192.168.1.23', port: 8790, fpPrefix: '0123456789abcdef' }]);
});

test('status summarises node, agents, asks and usage', async () => {
  const gw = await new MockGateway().start();
  const h = harness(gw);
  try {
    const r = await h.pa(['status']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Node: awake · 2 agents · \$0\.01 today · 0 asks waiting/);
    const j = await h.pa(['status', '--json']);
    assert.equal(j.json.agents, 2);
    assert.equal(j.json.appVersion, '0.11.0');
  } finally { gw.stop(); h.cleanup(); }
});

test('bare pa without pairing shows first-run steps; status exits 3', async () => {
  const h = harness();
  try {
    const r = await h.pa([]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /No phone paired yet/);
    assert.equal((await h.pa(['status'])).code, 3);
  } finally { h.cleanup(); }
});

test('a revoked token exits 3 with the pairing hint', async () => {
  const gw = await new MockGateway().start();
  const h = harness(gw);
  try {
    gw.validTokens.delete(TOKEN);
    const r = await h.pa(['agent', 'list']);
    assert.equal(r.code, 3);
    assert.match(r.stderr, /pa pair/);
  } finally { gw.stop(); h.cleanup(); }
});

test('unreachable phone exits 4', async () => {
  const gw = await new MockGateway().start();
  const h = harness(gw);
  gw.stop();
  try {
    const r = await h.pa(['agent', 'list', '--url', 'wss://127.0.0.1:1/api/v1']);
    assert.equal(r.code, 4);
    assert.match(r.stderr, /Remote access/);
  } finally { h.cleanup(); }
});

test('version mismatch warns with the update command', async () => {
  const gw = await new MockGateway().start();
  gw.appVersion = '0.12.1';
  const h = harness(gw);
  try {
    const r = await h.pa(['agent', 'list']);
    assert.equal(r.code, 0);
    assert.match(r.stderr, /npm i -g @pocketagents\/cli@0\.12/);
  } finally { gw.stop(); h.cleanup(); }
});

test('doctor reports checks and fails with the first problem exit code', async () => {
  const gw = await new MockGateway().start();
  const h = harness(gw);
  try {
    const ok = await h.pa(['doctor', '--json'], { adb: fakeAdb([]) });
    assert.equal(ok.code, 0, ok.stdout);
    assert.ok(ok.json.checks.some((c: { check: string }) => c.check === 'runtime'));
    const noPair = harness(gw, false);
    const bad = await noPair.pa(['doctor'], { adb: fakeAdb([]) });
    assert.equal(bad.code, 3);
    assert.match(bad.stdout, /✗ paired/);
    noPair.cleanup();
  } finally { gw.stop(); h.cleanup(); }
});

test('devices lists computers; unpair revokes this computer and forgets the token', async () => {
  const gw = await new MockGateway().start();
  const h = harness(gw);
  try {
    const list = await h.pa(['devices']);
    assert.match(list.stdout, /test-mac \(this computer\)/);
    assert.equal((await h.pa(['unpair'])).code, 1, 'needs --yes when not interactive');
    const other = await h.pa(['unpair', 'old-laptop', '--yes']);
    assert.equal(other.code, 0);
    assert.equal(gw.sent('gateway.unpair')[0].payload.deviceId, 'dev-2');
    assert.equal(h.config.load().phones.usb.token, TOKEN, 'unpairing another computer keeps ours');
    const self = await h.pa(['unpair', '-y']);
    assert.equal(self.code, 0);
    assert.equal(h.config.load().phones.usb.token, undefined);
  } finally { gw.stop(); h.cleanup(); }
});
