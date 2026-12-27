package com.pocketagents.admin

import java.security.SecureRandom

/**
 * Pairing for the Admin Gateway (docs/pa-cli-design.md §3.3; C2 = SPAKE2 over USB or Wi-Fi).
 *
 * 1. Owner taps "Pair a computer": [startPairing] creates a single-use 6-digit code that
 *    expires after [codeTtlMs] and is shown only on the phone screen.
 * 2. `pa pair` runs SPAKE2 (RFC 9382, [Spake2]) with the code as the password over the TLS
 *    socket. The code itself never crosses the network: [beginPake] answers the computer's
 *    pA with pB, then [confirmPake] checks the computer's key confirmation cA. The AAD is the
 *    gateway certificate fingerprint, so a man-in-the-middle with another certificate fails.
 *    The computer proves the code first; the phone's own confirmation cB is released only
 *    after that, so an attacker learns nothing it could test offline.
 * 3. A correct confirmation consumes the code and returns a [Ticket]; the gateway then asks
 *    the owner to confirm on the phone. Only after that does [complete] issue a device token.
 *
 * Every SPAKE2 exchange is one attempt, counted globally (not per connection, so reconnecting
 * does not help) when it starts, whether or not it is ever confirmed: after [maxFailures]
 * attempts without a successful pairing the window closes and is locked for [lockMs].
 * Pure Kotlin, safe for JVM unit tests.
 */
class PairingManager(
    private val tokenStore: AdminTokenStore,
    private val clock: () -> Long = System::currentTimeMillis,
    private val codeTtlMs: Long = 2L * 60 * 1000,
    private val maxFailures: Int = 5,
    private val lockMs: Long = 5L * 60 * 1000,
    private val tokenTtlMs: Long = 30L * 24 * 60 * 60 * 1000,
    private val random: SecureRandom = SecureRandom(),
) {
    data class PairingCode(val code: String, val expiresAt: Long)

    /** Proof that a correct code was presented; redeemed once by [complete]. */
    class Ticket internal constructor(val issuedAt: Long)

    /** One SPAKE2 attempt by one connection, bound to the pairing window it started in. */
    class PakeExchange internal constructor(internal val window: PairingCode, internal val keys: Spake2.Keys) {
        /** cB, sent to the computer only after its cA was accepted. */
        val serverConfirmation: ByteArray get() = keys.confirmB
    }

    sealed class PakeBegin {
        data class Started(val exchange: PakeExchange, val serverMessage: ByteArray) : PakeBegin()
        data class Locked(val retryAfterMs: Long) : PakeBegin()
        data object NotOpen : PakeBegin()
        data object InvalidMessage : PakeBegin()
    }

    sealed class CodeCheck {
        data class Accepted(val ticket: Ticket) : CodeCheck()
        data class Invalid(val attemptsLeft: Int) : CodeCheck()
        data class Locked(val retryAfterMs: Long) : CodeCheck()
        data object NotOpen : CodeCheck()
    }

    private val lock = Any()
    private var active: PairingCode? = null
    private var failures = 0
    private var lockedUntil = 0L
    private val redeemable = mutableSetOf<Ticket>()

    /** Opens a new pairing window, replacing any previous code. Fails while locked. */
    fun startPairing(): PairingCode? = synchronized(lock) {
        val now = clock()
        if (now < lockedUntil) return null
        if (lockedUntil != 0L) { lockedUntil = 0L; failures = 0 }
        val code = (0 until CODE_DIGITS).joinToString("") { random.nextInt(10).toString() }
        PairingCode(code, now + codeTtlMs).also { active = it }
    }

    fun cancelPairing() = synchronized(lock) { active = null }

    /** The code to display, or null when no unexpired pairing window is open. */
    fun activeCode(): PairingCode? = synchronized(lock) {
        active?.takeIf { clock() < it.expiresAt } ?: run { active = null; null }
    }

    fun lockedUntil(): Long = synchronized(lock) { if (clock() < lockedUntil) lockedUntil else 0L }

    /**
     * SPAKE2 step 1: the computer's pA in, the phone's pB out. A well-formed pA starts an
     * attempt (counted now, so exchanges that are never confirmed still use up the budget);
     * a malformed one is refused before any code-dependent work and is not counted.
     */
    fun beginPake(clientMessage: ByteArray, certFingerprintHex: String): PakeBegin {
        val window = synchronized(lock) {
            val now = clock()
            if (now < lockedUntil) return PakeBegin.Locked(lockedUntil - now)
            active?.takeIf { now < it.expiresAt } ?: run { active = null; return PakeBegin.NotOpen }
        }
        val party = Spake2.partyB(Spake2.pairingScalar(window.code), Spake2.pairingAad(certFingerprintHex))
        val keys = try { party.finish(clientMessage) } catch (_: IllegalArgumentException) { return PakeBegin.InvalidMessage }
        synchronized(lock) {
            val now = clock()
            if (now < lockedUntil) return PakeBegin.Locked(lockedUntil - now)
            if (active !== window || now >= window.expiresAt) return PakeBegin.NotOpen
            if (failures >= maxFailures) {
                active = null
                lockedUntil = now + lockMs
                return PakeBegin.Locked(lockMs)
            }
            failures++
        }
        return PakeBegin.Started(PakeExchange(window, keys), party.message)
    }

    /** SPAKE2 step 2: checks the computer's cA (the attempt was counted by [beginPake]). */
    fun confirmPake(exchange: PakeExchange, clientConfirmation: ByteArray): CodeCheck = synchronized(lock) {
        val now = clock()
        if (now < lockedUntil) return CodeCheck.Locked(lockedUntil - now)
        val current = active?.takeIf { now < it.expiresAt } ?: run { active = null; return CodeCheck.NotOpen }
        // A new "Pair a computer" tap replaced the code this exchange was built on.
        if (current !== exchange.window) return CodeCheck.NotOpen
        if (Spake2.confirmationMatches(exchange.keys.confirmA, clientConfirmation)) {
            active = null // single use
            failures = 0
            val ticket = Ticket(now)
            redeemable.add(ticket)
            return CodeCheck.Accepted(ticket)
        }
        if (failures >= maxFailures) {
            active = null
            lockedUntil = now + lockMs
            return CodeCheck.Locked(lockMs)
        }
        CodeCheck.Invalid(maxFailures - failures)
    }

    /**
     * Issues the device token after the owner confirmed on the phone. A ticket is
     * redeemable once; a denied or abandoned pairing calls [discard].
     */
    fun complete(ticket: Ticket, computerName: String, scopes: Set<GatewayScope>): IssuedDeviceToken? {
        synchronized(lock) { if (!redeemable.remove(ticket)) return null }
        if (scopes.isEmpty()) return null
        return tokenStore.issue(computerName, scopes, tokenTtlMs)
    }

    fun discard(ticket: Ticket) = synchronized(lock) { redeemable.remove(ticket); Unit }

    /** Emergency lockout: revokes every paired device. Returns how many were revoked. */
    fun revokeAll(): Int = tokenStore.listActive().count { tokenStore.revoke(it.id) }

    companion object {
        const val CODE_DIGITS = 6
    }
}
