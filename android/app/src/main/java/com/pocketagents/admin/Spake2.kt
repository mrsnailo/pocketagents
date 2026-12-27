package com.pocketagents.admin

import org.bouncycastle.crypto.ec.CustomNamedCurves
import org.bouncycastle.math.ec.ECPoint
import java.math.BigInteger
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/**
 * SPAKE2 (RFC 9382), ciphersuite P256-SHA256-HKDF-HMAC, for computer pairing
 * (docs/pa-cli-design.md §3.3). Curve arithmetic is BouncyCastle; this file only wires the
 * RFC transcript and key schedule. The Node twin is cli/src/pake.ts; both are checked
 * against shared/protocol/fixtures/spake2-p256.json.
 *
 * The phone is party B (uses N), `pa` is party A (uses M). The AAD carries the gateway's
 * TLS certificate fingerprint, so a man-in-the-middle presenting another certificate fails
 * key confirmation even if it relays the messages. Pure JVM, safe for unit tests.
 */
class Spake2 private constructor(
    private val isA: Boolean,
    private val idA: ByteArray,
    private val idB: ByteArray,
    private val w: BigInteger,
    private val scalar: BigInteger,
    private val aad: ByteArray,
) {
    class Keys(val ke: ByteArray, val confirmA: ByteArray, val confirmB: ByteArray, val tt: ByteArray, val k: ByteArray)

    /** pA (party A) or pB (party B), uncompressed SEC1. */
    val message: ByteArray = G.multiply(scalar).add(mul(if (isA) M else N, w)).normalize().getEncoded(false)
    private var finished = false

    /** Computes K, TT and the key schedule. Throws [IllegalArgumentException] on an invalid peer element. */
    fun finish(peerMessage: ByteArray): Keys {
        check(!finished) { "SPAKE2 exchange already finished" }
        finished = true
        val peer = decodePeer(peerMessage)
        // Cofactor h = 1 for P-256.
        val kPoint = peer.subtract(mul(if (isA) N else M, w)).multiply(scalar).normalize()
        // K is the identity only when the peer sent exactly w·M (or w·N), i.e. it guessed the code
        // and cheated. Answering that differently would confirm the guess for free, so carry on with
        // random K: the confirmation then just fails and counts as an attempt.
        val k = if (kPoint.isInfinity) ByteArray(65).also { random.nextBytes(it) } else kPoint.getEncoded(false)
        val pA = if (isA) message else peerMessage
        val pB = if (isA) peerMessage else message
        val tt = lenPrefixed(idA) + lenPrefixed(idB) + lenPrefixed(pA) + lenPrefixed(pB) + lenPrefixed(k) + lenPrefixed(fixed32(w))
        val hash = MessageDigest.getInstance("SHA-256").digest(tt)
        val ke = hash.copyOfRange(0, 16)
        val ka = hash.copyOfRange(16, 32)
        val kc = hkdfSha256(ka, "ConfirmationKeys".toByteArray(Charsets.US_ASCII) + aad, 32)
        return Keys(ke, hmac(kc.copyOfRange(0, 16), tt), hmac(kc.copyOfRange(16, 32), tt), tt, k)
    }

    companion object {
        private val CURVE_PARAMS = CustomNamedCurves.getByName("secp256r1")
        private val G: ECPoint = CURVE_PARAMS.g
        val ORDER: BigInteger = CURVE_PARAMS.n

        /** RFC 9382 §6 fixed points for P-256 (nobody knows their discrete logs). */
        private val M: ECPoint = CURVE_PARAMS.curve.decodePoint(hex("02886e2f97ace46e55ba9dd7242579f2993b64e16ef3dcab95afd497333d8fa12f"))
        private val N: ECPoint = CURVE_PARAMS.curve.decodePoint(hex("03d8bbd6c639c62937b04d997f38c3770719c629d7014d49a24b4f98baa1292b49"))

        const val PAIRING_ID_A = "pa-cli"
        const val PAIRING_ID_B = "pocketagents-gateway"
        private const val PASSWORD_LABEL = "PocketAgents pairing v1"

        private val random = SecureRandom()

        fun partyA(w: BigInteger, aad: ByteArray = ByteArray(0), idA: String = PAIRING_ID_A, idB: String = PAIRING_ID_B, scalar: BigInteger = randomScalar()) =
            Spake2(true, idA.toByteArray(Charsets.UTF_8), idB.toByteArray(Charsets.UTF_8), w, scalar, aad)

        fun partyB(w: BigInteger, aad: ByteArray = ByteArray(0), idA: String = PAIRING_ID_A, idB: String = PAIRING_ID_B, scalar: BigInteger = randomScalar()) =
            Spake2(false, idA.toByteArray(Charsets.UTF_8), idB.toByteArray(Charsets.UTF_8), w, scalar, aad)

        /** w for a pairing code: SHA-256(label || 0x00 || code) mod n. */
        fun pairingScalar(code: String): BigInteger {
            val digest = MessageDigest.getInstance("SHA-256").digest(
                PASSWORD_LABEL.toByteArray(Charsets.UTF_8) + byteArrayOf(0) + code.toByteArray(Charsets.UTF_8))
            return BigInteger(1, digest).mod(ORDER)
        }

        /** AAD binding the exchange to the gateway's TLS certificate. */
        fun pairingAad(certFingerprintHex: String): ByteArray =
            "$PASSWORD_LABEL cert-sha256:${certFingerprintHex.lowercase()}".toByteArray(Charsets.UTF_8)

        /** Constant-time MAC comparison. */
        fun confirmationMatches(expected: ByteArray, received: ByteArray): Boolean = MessageDigest.isEqual(expected, received)

        private fun randomScalar(): BigInteger {
            while (true) {
                val candidate = BigInteger(256, random)
                if (candidate.signum() > 0 && candidate < ORDER) return candidate
            }
        }

        private fun mul(point: ECPoint, scalar: BigInteger): ECPoint =
            if (scalar.signum() == 0) point.curve.infinity else point.multiply(scalar)

        /** Uncompressed SEC1 only, on the curve (BouncyCastle validates), never the identity. */
        private fun decodePeer(bytes: ByteArray): ECPoint {
            require(bytes.size == 65 && bytes[0] == 0x04.toByte()) { "SPAKE2 peer element must be an uncompressed P-256 point" }
            val point = try { CURVE_PARAMS.curve.decodePoint(bytes) } catch (e: IllegalArgumentException) {
                throw IllegalArgumentException("SPAKE2 peer element is not on P-256")
            }
            require(!point.isInfinity && point.isValid) { "SPAKE2 peer element is invalid" }
            return point
        }

        private fun lenPrefixed(bytes: ByteArray): ByteArray =
            ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN).putLong(bytes.size.toLong()).array() + bytes

        private fun fixed32(value: BigInteger): ByteArray {
            val raw = value.toByteArray().let { if (it.size > 32) it.copyOfRange(it.size - 32, it.size) else it }
            return ByteArray(32 - raw.size) + raw
        }

        private fun hmac(key: ByteArray, data: ByteArray): ByteArray =
            Mac.getInstance("HmacSHA256").apply { init(SecretKeySpec(key, "HmacSHA256")) }.doFinal(data)

        /** RFC 5869 HKDF-SHA-256 with a nil salt (HashLen zero bytes). */
        private fun hkdfSha256(ikm: ByteArray, info: ByteArray, length: Int): ByteArray {
            val prk = hmac(ByteArray(32), ikm)
            val out = ByteArray(length)
            var t = ByteArray(0)
            var produced = 0
            var counter = 1
            while (produced < length) {
                t = hmac(prk, t + info + byteArrayOf(counter.toByte()))
                val n = minOf(t.size, length - produced)
                System.arraycopy(t, 0, out, produced, n)
                produced += n
                counter++
            }
            return out
        }

        private fun hex(s: String): ByteArray = ByteArray(s.length / 2) { s.substring(it * 2, it * 2 + 2).toInt(16).toByte() }
    }
}
