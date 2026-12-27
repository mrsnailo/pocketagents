import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { p256 } from '@noble/curves/nist';
import { bytesToNumberBE, numberToBytesBE } from '@noble/curves/abstract/utils';

/**
 * SPAKE2 (RFC 9382), ciphersuite P256-SHA256-HKDF-HMAC, for `pa pair`
 * (docs/pa-cli-design.md §3.3). Curve arithmetic is @noble/curves; this file only wires
 * the RFC transcript and key schedule. The Kotlin twin is android/.../admin/Spake2.kt and
 * both are checked against the same vectors in shared/protocol/fixtures/spake2-p256.json.
 *
 * The CLI is party A (uses M), the phone is party B (uses N). The gateway's TLS certificate
 * fingerprint is the AAD, so a man-in-the-middle with a different certificate fails key
 * confirmation even when it relays the code-derived messages.
 */

type Point = InstanceType<typeof p256.ProjectivePoint>;

const Point = p256.ProjectivePoint;
const ORDER = p256.CURVE.n;
/** RFC 9382 §6 fixed points for P-256 (nobody knows their discrete logs). */
const M = Point.fromHex('02886e2f97ace46e55ba9dd7242579f2993b64e16ef3dcab95afd497333d8fa12f');
const N = Point.fromHex('03d8bbd6c639c62937b04d997f38c3770719c629d7014d49a24b4f98baa1292b49');

export const PAIRING_ID_A = 'pa-cli';
export const PAIRING_ID_B = 'pocketagents-gateway';
const PASSWORD_LABEL = 'PocketAgents pairing v1';

export interface Spake2Keys {
  /** Shared secret Ke (unused by pairing today; TLS already protects the channel). */
  ke: Buffer;
  /** cA = MAC(KcA, TT), sent by A. */
  confirmA: Buffer;
  /** cB = MAC(KcB, TT), sent by B. */
  confirmB: Buffer;
}

/** w for a pairing code: SHA-256(label || 0x00 || code) mod n. */
export function pairingScalar(code: string): bigint {
  const digest = createHash('sha256').update(Buffer.concat([Buffer.from(PASSWORD_LABEL), Buffer.from([0]), Buffer.from(code, 'utf8')])).digest();
  return bytesToNumberBE(digest) % ORDER;
}

/** AAD binding the exchange to the gateway's TLS certificate. */
export function pairingAad(certFingerprintHex: string): Buffer {
  return Buffer.from(`${PASSWORD_LABEL} cert-sha256:${certFingerprintHex.toLowerCase()}`, 'utf8');
}

function lenPrefixed(bytes: Uint8Array): Buffer {
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(bytes.length));
  return Buffer.concat([len, bytes]);
}

function mul(point: Point, scalar: bigint): Point {
  return scalar === 0n ? Point.ZERO : point.multiply(scalar);
}

/** Decodes a peer element: uncompressed SEC1, on the curve, not the identity. */
function decodePeer(bytes: Uint8Array): Point {
  if (bytes.length !== 65 || bytes[0] !== 0x04) throw new Error('SPAKE2: peer element must be an uncompressed P-256 point');
  const point = Point.fromHex(bytes); // validates the curve equation
  if (point.equals(Point.ZERO)) throw new Error('SPAKE2: peer element is the identity');
  return point;
}

function randomScalar(): bigint {
  return bytesToNumberBE(p256.utils.randomPrivateKey()); // uniform in [1, n)
}

/** One side of a SPAKE2 exchange. A fresh instance per attempt; never reuse the scalar. */
export class Spake2 {
  readonly message: Buffer;
  private finished = false;

  private constructor(
    private readonly isA: boolean,
    private readonly idA: Buffer,
    private readonly idB: Buffer,
    private readonly w: bigint,
    private readonly scalar: bigint,
    private readonly aad: Buffer,
  ) {
    const blind = mul(isA ? M : N, w);
    this.message = Buffer.from(Point.BASE.multiply(scalar).add(blind).toRawBytes(false));
  }

  static a(w: bigint, opts: { idA?: string; idB?: string; aad?: Uint8Array; scalar?: bigint } = {}): Spake2 {
    return new Spake2(true, Buffer.from(opts.idA ?? PAIRING_ID_A), Buffer.from(opts.idB ?? PAIRING_ID_B), w, opts.scalar ?? randomScalar(), Buffer.from(opts.aad ?? []));
  }

  static b(w: bigint, opts: { idA?: string; idB?: string; aad?: Uint8Array; scalar?: bigint } = {}): Spake2 {
    return new Spake2(false, Buffer.from(opts.idA ?? PAIRING_ID_A), Buffer.from(opts.idB ?? PAIRING_ID_B), w, opts.scalar ?? randomScalar(), Buffer.from(opts.aad ?? []));
  }

  /** Computes K, TT and the key schedule (RFC 9382 §3.3, §4). Throws on an invalid peer element. */
  finish(peerMessage: Uint8Array): Spake2Keys & { tt: Buffer; k: Buffer } {
    if (this.finished) throw new Error('SPAKE2: exchange already finished');
    this.finished = true;
    const peer = decodePeer(peerMessage);
    // Cofactor h = 1 for P-256.
    const kPoint = peer.subtract(mul(this.isA ? N : M, this.w)).multiply(this.scalar);
    // K is the identity only when the peer sent exactly w·N (or w·M): it guessed the code and
    // cheated. Answering that differently would confirm the guess, so use random K and let the
    // confirmation fail.
    const k = kPoint.equals(Point.ZERO) ? randomBytes(65) : Buffer.from(kPoint.toRawBytes(false));
    const pA = this.isA ? this.message : Buffer.from(peerMessage);
    const pB = this.isA ? Buffer.from(peerMessage) : this.message;
    const tt = Buffer.concat([
      lenPrefixed(this.idA), lenPrefixed(this.idB), lenPrefixed(pA), lenPrefixed(pB), lenPrefixed(k),
      lenPrefixed(numberToBytesBE(this.w, 32)),
    ]);
    const hash = createHash('sha256').update(tt).digest();
    const ke = hash.subarray(0, 16);
    const ka = hash.subarray(16, 32);
    const kc = Buffer.from(hkdfSync('sha256', ka, Buffer.alloc(0), Buffer.concat([Buffer.from('ConfirmationKeys'), this.aad]), 32));
    const confirmA = createHmac('sha256', kc.subarray(0, 16)).update(tt).digest();
    const confirmB = createHmac('sha256', kc.subarray(16, 32)).update(tt).digest();
    return { ke: Buffer.from(ke), confirmA, confirmB, tt, k };
  }
}

/** Constant-time comparison of two confirmation MACs. */
export function confirmationMatches(expected: Uint8Array, received: Uint8Array): boolean {
  return expected.length === received.length && timingSafeEqual(expected, received);
}
