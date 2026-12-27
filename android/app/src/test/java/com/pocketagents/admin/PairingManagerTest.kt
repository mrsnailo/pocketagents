package com.pocketagents.admin

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class PairingManagerTest {

    private var now = 5_000_000L
    private lateinit var store: InMemoryAdminTokenStore
    private lateinit var manager: PairingManager

    @Before
    fun setUp() {
        store = InMemoryAdminTokenStore { now }
        manager = PairingManager(store, clock = { now })
    }

    private val fingerprint = "ab".repeat(32)

    /** What `pa pair` does: SPAKE2 party A with [code], then key confirmation. */
    private fun submit(code: String, certSeenByClient: String = fingerprint): PairingManager.CodeCheck {
        val client = Spake2.partyA(Spake2.pairingScalar(code), Spake2.pairingAad(certSeenByClient))
        return when (val begin = manager.beginPake(client.message, fingerprint)) {
            is PairingManager.PakeBegin.Started -> {
                val keys = client.finish(begin.serverMessage)
                manager.confirmPake(begin.exchange, keys.confirmA).also { result ->
                    if (result is PairingManager.CodeCheck.Accepted) {
                        // The phone's confirmation is only meaningful once the code was proven.
                        assertTrue(Spake2.confirmationMatches(keys.confirmB, begin.exchange.serverConfirmation))
                    }
                }
            }
            is PairingManager.PakeBegin.Locked -> PairingManager.CodeCheck.Locked(begin.retryAfterMs)
            PairingManager.PakeBegin.NotOpen -> PairingManager.CodeCheck.NotOpen
            PairingManager.PakeBegin.InvalidMessage -> error("client message rejected")
        }
    }

    private fun accepted(code: String) = submit(code) as PairingManager.CodeCheck.Accepted

    private fun wrong(code: String) = if (code == "000000") "000001" else "000000"

    @Test
    fun `startPairing creates a 6-digit code that expires after 2 minutes`() {
        val code = manager.startPairing()!!
        assertTrue(code.code.matches(Regex("\\d{6}")))
        assertEquals(now + 120_000, code.expiresAt)
        assertEquals(code, manager.activeCode())
        now += 120_001
        assertNull(manager.activeCode())
    }

    @Test
    fun `correct code then owner confirmation issues a scoped device token`() {
        val code = manager.startPairing()!!.code
        val ticket = accepted(code).ticket
        val issued = manager.complete(ticket, "MacBook", setOf(GatewayScope.READ, GatewayScope.CHAT))!!
        val device = store.validate(issued.token)!!
        assertEquals(setOf(GatewayScope.READ, GatewayScope.CHAT), device.scopes)
        assertEquals("MacBook", device.name)
    }

    @Test
    fun `code is single use and a ticket redeems once`() {
        val code = manager.startPairing()!!.code
        val ticket = accepted(code).ticket
        assertEquals(PairingManager.CodeCheck.NotOpen, submit(code))
        assertNotNull(manager.complete(ticket, "A", GatewayScope.ALL))
        assertNull(manager.complete(ticket, "A", GatewayScope.ALL))
    }

    @Test
    fun `denied pairing issues nothing`() {
        val ticket = accepted(manager.startPairing()!!.code).ticket
        manager.discard(ticket)
        assertNull(manager.complete(ticket, "A", GatewayScope.ALL))
        assertTrue(store.listActive().isEmpty())
    }

    @Test
    fun `submitting without an open window is rejected`() {
        assertEquals(PairingManager.CodeCheck.NotOpen, submit("123456"))
    }

    @Test
    fun `expired code cannot complete pairing`() {
        val code = manager.startPairing()!!.code
        now += 120_001
        assertEquals(PairingManager.CodeCheck.NotOpen, submit(code))
    }

    @Test
    fun `five wrong codes lock pairing for five minutes and close the window`() {
        val code = manager.startPairing()!!.code
        for (left in 4 downTo 1) {
            assertEquals(PairingManager.CodeCheck.Invalid(left), submit(wrong(code)))
        }
        val locked = submit(wrong(code)) as PairingManager.CodeCheck.Locked
        assertEquals(300_000, locked.retryAfterMs)
        // Even the right code is refused while locked, and no new window opens.
        assertTrue(submit(code) is PairingManager.CodeCheck.Locked)
        assertNull(manager.startPairing())
        now += 300_001
        val fresh = manager.startPairing()!!.code
        assertTrue(submit(fresh) is PairingManager.CodeCheck.Accepted)
    }

    @Test
    fun `right code through a different certificate (MITM) counts as a wrong attempt`() {
        val code = manager.startPairing()!!.code
        assertEquals(PairingManager.CodeCheck.Invalid(4), submit(code, certSeenByClient = "cd".repeat(32)))
        assertTrue(submit(code) is PairingManager.CodeCheck.Accepted)
    }

    @Test
    fun `an exchange started before a new code was shown cannot confirm`() {
        val old = manager.startPairing()!!.code
        val client = Spake2.partyA(Spake2.pairingScalar(old), Spake2.pairingAad(fingerprint))
        val begin = manager.beginPake(client.message, fingerprint) as PairingManager.PakeBegin.Started
        manager.startPairing()
        assertEquals(PairingManager.CodeCheck.NotOpen, manager.confirmPake(begin.exchange, client.finish(begin.serverMessage).confirmA))
    }

    @Test
    fun `invalid SPAKE2 messages are refused without counting an attempt`() {
        manager.startPairing()
        assertEquals(PairingManager.PakeBegin.InvalidMessage, manager.beginPake(ByteArray(65), fingerprint))
        assertEquals(PairingManager.PakeBegin.InvalidMessage, manager.beginPake(byteArrayOf(4, 1, 2), fingerprint))
        val code = manager.activeCode()!!.code
        assertEquals(PairingManager.CodeCheck.Invalid(4), submit(if (code == "000000") "000001" else "000000"))
    }

    @Test
    fun `a pA equal to w·M (guessed code) is answered like any other and costs an attempt`() {
        val code = manager.startPairing()!!.code
        fun guess(c: String): PairingManager.PakeBegin {
            // x = 0 makes pA = w·M exactly; then K would be the identity for the right code.
            val cheat = Spake2.partyA(Spake2.pairingScalar(c), Spake2.pairingAad(fingerprint), scalar = java.math.BigInteger.ZERO)
            return manager.beginPake(cheat.message, fingerprint)
        }
        val right = guess(code)
        val wrong = guess(if (code == "000000") "000001" else "000000")
        assertTrue(right is PairingManager.PakeBegin.Started)
        assertTrue(wrong is PairingManager.PakeBegin.Started)
        // The cheat cannot produce a valid cA, and both starts were counted.
        assertEquals(PairingManager.CodeCheck.Invalid(3), manager.confirmPake((right as PairingManager.PakeBegin.Started).exchange, ByteArray(32)))
    }

    @Test
    fun `exchanges that are never confirmed still use up the five attempts`() {
        val code = manager.startPairing()!!.code
        repeat(5) {
            val client = Spake2.partyA(Spake2.pairingScalar("123456"), Spake2.pairingAad(fingerprint))
            assertTrue(manager.beginPake(client.message, fingerprint) is PairingManager.PakeBegin.Started)
        }
        val sixth = Spake2.partyA(Spake2.pairingScalar(code), Spake2.pairingAad(fingerprint))
        assertTrue(manager.beginPake(sixth.message, fingerprint) is PairingManager.PakeBegin.Locked)
        assertNull(manager.activeCode())
    }

    @Test
    fun `revokeAll revokes every paired device`() {
        val issued = manager.complete(accepted(manager.startPairing()!!.code).ticket, "A", GatewayScope.ALL)!!
        assertNotNull(store.validate(issued.token))
        assertEquals(1, manager.revokeAll())
        assertNull(store.validate(issued.token))
    }
}
