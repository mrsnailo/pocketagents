import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { p256 } from '@noble/curves/nist';
import { Spake2, confirmationMatches, pairingAad, pairingScalar } from '../src/pake.ts';

const FIXTURE = fileURLToPath(new URL('../../shared/protocol/fixtures/spake2-p256.json', import.meta.url));
const fixture = JSON.parse(readFileSync(FIXTURE, 'utf8')) as {
  rfc9382: Array<Record<string, string>>;
  pocketagents: Array<Record<string, string>>;
};
const big = (hex: string) => BigInt(`0x${hex}`);

test('SPAKE2 reproduces every RFC 9382 Appendix B vector on both sides', () => {
  assert.equal(fixture.rfc9382.length, 4);
  for (const v of fixture.rfc9382) {
    const opts = { idA: v.A, idB: v.B };
    const a = Spake2.a(big(v.w), { ...opts, scalar: big(v.x) });
    const b = Spake2.b(big(v.w), { ...opts, scalar: big(v.y) });
    assert.equal(a.message.toString('hex'), v.pA, `pA A='${v.A}' B='${v.B}'`);
    assert.equal(b.message.toString('hex'), v.pB, `pB A='${v.A}' B='${v.B}'`);
    const ka = a.finish(b.message);
    const kb = b.finish(a.message);
    for (const keys of [ka, kb]) {
      assert.equal(keys.k.toString('hex'), v.K);
      assert.equal(keys.tt.toString('hex'), v.TT);
      assert.equal(keys.ke.toString('hex'), v.Ke);
      assert.equal(keys.confirmA.toString('hex'), v.cA);
      assert.equal(keys.confirmB.toString('hex'), v.cB);
    }
  }
});

test('SPAKE2 pairing profile matches the fixture the Kotlin side also checks', () => {
  assert.ok(fixture.pocketagents.length >= 1);
  for (const v of fixture.pocketagents) {
    const w = pairingScalar(v.code);
    assert.equal(w.toString(16).padStart(64, '0'), v.w);
    const aad = pairingAad(v.fingerprint);
    const a = Spake2.a(w, { aad, scalar: big(v.x) });
    const b = Spake2.b(w, { aad, scalar: big(v.y) });
    assert.equal(a.message.toString('hex'), v.pA);
    assert.equal(b.message.toString('hex'), v.pB);
    const ka = a.finish(b.message);
    assert.equal(ka.ke.toString('hex'), v.Ke);
    assert.equal(ka.confirmA.toString('hex'), v.cA);
    assert.equal(ka.confirmB.toString('hex'), v.cB);
  }
});

test('SPAKE2: same code and certificate → both sides confirm', () => {
  const w = pairingScalar('482913');
  const aad = pairingAad('ab'.repeat(32));
  const a = Spake2.a(w, { aad });
  const b = Spake2.b(w, { aad });
  const ka = a.finish(b.message);
  const kb = b.finish(a.message);
  assert.ok(confirmationMatches(kb.confirmA, ka.confirmA));
  assert.ok(confirmationMatches(ka.confirmB, kb.confirmB));
});

test('SPAKE2: wrong code → confirmation fails', () => {
  const aad = pairingAad('ab'.repeat(32));
  const a = Spake2.a(pairingScalar('482913'), { aad });
  const b = Spake2.b(pairingScalar('482914'), { aad });
  const ka = a.finish(b.message);
  const kb = b.finish(a.message);
  assert.ok(!confirmationMatches(kb.confirmA, ka.confirmA));
  assert.ok(!confirmationMatches(ka.confirmB, kb.confirmB));
});

test('SPAKE2: a different TLS certificate (MITM) → confirmation fails even with the right code', () => {
  const w = pairingScalar('482913');
  const a = Spake2.a(w, { aad: pairingAad('ab'.repeat(32)) }); // what the CLI saw
  const b = Spake2.b(w, { aad: pairingAad('cd'.repeat(32)) }); // the phone's real certificate
  const ka = a.finish(b.message);
  const kb = b.finish(a.message);
  assert.ok(!confirmationMatches(kb.confirmA, ka.confirmA));
});

test('SPAKE2 rejects invalid peer elements', () => {
  const w = pairingScalar('000000');
  const bad = [
    Buffer.alloc(65), // not on the curve
    Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 0xff)]),
    Buffer.from(Spake2.b(w).message.subarray(0, 33)), // compressed / truncated
    Buffer.from([0x00]), // identity encoding
  ];
  for (const message of bad) assert.throws(() => Spake2.a(w).finish(message), /SPAKE2|Point|point|invalid|bad/i);
});

test('SPAKE2: an exchange cannot be finished twice', () => {
  const w = pairingScalar('123456');
  const a = Spake2.a(w);
  const b = Spake2.b(w);
  a.finish(b.message);
  assert.throws(() => a.finish(b.message), /already finished/);
});

test('SPAKE2: a peer sending exactly w·N (guessed code) gets no distinguishable outcome', () => {
  const aad = pairingAad('ab'.repeat(32));
  const w = pairingScalar('482913');
  const N = p256.ProjectivePoint.fromHex('03d8bbd6c639c62937b04d997f38c3770719c629d7014d49a24b4f98baa1292b49');
  const cheat = Buffer.from(N.multiply(w).toRawBytes(false));
  const a = Spake2.a(w, { aad });
  const keys = a.finish(cheat); // K would be the identity: must not throw
  const honest = Spake2.b(w, { aad });
  assert.ok(!confirmationMatches(honest.finish(a.message).confirmA, Buffer.alloc(32)));
  assert.equal(keys.confirmA.length, 32);
});
