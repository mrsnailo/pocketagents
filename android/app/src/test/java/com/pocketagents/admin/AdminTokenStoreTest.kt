package com.pocketagents.admin

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class AdminTokenStoreTest {
    @get:Rule val tmp = TemporaryFolder()

    private var now = 1_000_000L
    private val clock = { now }

    @Test
    fun `issue and validate round-trips`() {
        val store = InMemoryAdminTokenStore(clock)
        val issued = store.issue("MacBook", setOf(GatewayScope.READ), 60_000)
        val device = store.validate(issued.token)!!
        assertEquals(setOf(GatewayScope.READ), device.scopes)
        assertEquals("MacBook", device.name)
        assertTrue(device.isActive(now))
        assertFalse(device.revoked)
    }

    @Test
    fun `unknown token returns null`() {
        val store = InMemoryAdminTokenStore(clock)
        assertNull(store.validate("does-not-exist"))
        assertNull(store.validate(""))
    }

    @Test
    fun `revoked token is invalid`() {
        val store = InMemoryAdminTokenStore(clock)
        val issued = store.issue("MacBook", GatewayScope.ALL, 60_000)
        assertTrue(store.revoke(issued.device.id))
        assertNull(store.validate(issued.token))
        assertFalse(store.revoke(issued.device.id)) // revoking again returns false
    }

    @Test
    fun `unknown device revocation returns false`() {
        assertFalse(InMemoryAdminTokenStore(clock).revoke("unknown"))
    }

    @Test
    fun `expired token is invalid`() {
        val store = InMemoryAdminTokenStore(clock)
        val issued = store.issue("MacBook", GatewayScope.ALL, 60_000)
        now += 60_001
        assertNull(store.validate(issued.token))
        assertTrue(store.listActive().isEmpty())
    }

    @Test
    fun `listActive returns only active non-revoked devices`() {
        val store = InMemoryAdminTokenStore(clock)
        val a = store.issue("A", setOf(GatewayScope.READ), 60_000)
        val b = store.issue("B", GatewayScope.ALL, 60_000)
        store.issue("C", setOf(GatewayScope.READ), 60_000).let { store.revoke(it.device.id) }
        val active = store.listActive()
        assertEquals(setOf(a.device.id, b.device.id), active.map { it.id }.toSet())
        assertFalse(active.any { it.revoked })
    }

    @Test
    fun `generateToken produces unique 256-bit tokens`() {
        val t1 = AdminTokenStore.generateToken()
        val t2 = AdminTokenStore.generateToken()
        assertEquals(43, t1.length) // 32 bytes, base64url without padding
        assertNotEquals(t1, t2)
    }

    @Test
    fun `file store persists only token hashes and survives reload`() {
        val file = File(tmp.root, "admin-devices.json")
        val store = FileAdminTokenStore(file, clock)
        val issued = store.issue("MacBook-Hasan", setOf(GatewayScope.READ, GatewayScope.CHAT), 60_000)
        val text = file.readText()
        assertFalse("plaintext token must never be stored", text.contains(issued.token))
        assertTrue(text.contains(AdminTokenStore.hashToken(issued.token)))

        val reloaded = FileAdminTokenStore(file, clock)
        val device = reloaded.validate(issued.token)!!
        assertEquals("MacBook-Hasan", device.name)
        assertEquals(setOf(GatewayScope.READ, GatewayScope.CHAT), device.scopes)
        assertTrue(reloaded.revoke(device.id))
        assertNull(FileAdminTokenStore(file, clock).validate(issued.token))
    }

    @Test
    fun `device names are bounded and stripped of control characters`() {
        val store = InMemoryAdminTokenStore(clock)
        val issued = store.issue("evil\u001b[2Jname" + "x".repeat(200), GatewayScope.ALL, 60_000)
        assertFalse(issued.device.name.any { it.isISOControl() })
        assertEquals(AdminTokenStore.MAX_NAME_CHARS, issued.device.name.length)
        assertNotNull(store.validate(issued.token))
        assertEquals("Unnamed computer", AdminTokenStore.sanitizeName("  \n "))
    }
}
