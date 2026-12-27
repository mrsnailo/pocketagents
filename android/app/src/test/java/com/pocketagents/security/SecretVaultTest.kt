package com.pocketagents.security

import com.pocketagents.ui.FakeTransport
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.Executor

/** In-memory vault: tests the rules around the store, not AndroidKeystore itself. */
private class FakeVault : SecretVault {
    val entries = sortedMapOf<String, String>()
    var failWrites = false
    override fun put(name: String, value: String) {
        SecretVaultFormat.requireName(name)
        check(!failWrites) { "KEYSTORE_FAILED" }
        entries[name] = value
    }
    override fun get(name: String): String? = entries[SecretVaultFormat.requireName(name)]
    override fun remove(name: String) { entries.remove(SecretVaultFormat.requireName(name)) }
    override fun loadAll(prefix: String): Map<String, String> = entries.filterKeys { it.startsWith(prefix) }
    override fun <T> transaction(block: (SecretVault) -> T): T = block(this)
}

class SecretVaultTest {
    private val direct = Executor { it.run() }

    @Test fun namesAreLimitedToTheThreeFamilies() {
        for (name in listOf("provider:gemini", "git:github.com", "git:git.example.com:8443", "rt:mcp_3f2a-1_oauth", "rt:brave_api_key", "rt:mail:me@example.com")) {
            assertTrue(name, SecretVaultFormat.isName(name))
            assertEquals(name, SecretVaultFormat.nameFromFileStem(SecretVaultFormat.fileStem(name)))
        }
        for (name in listOf("", "gemini", "rt:", "other:x", "rt:a/b", "rt:../x", "rt:a b", "rt:" + "a".repeat(151), "provider:gemini\n")) {
            assertFalse(name, SecretVaultFormat.isName(name))
            assertThrows(IllegalArgumentException::class.java) { SecretVaultFormat.fileStem(name) }
        }
    }

    @Test fun fileStemsCannotLeaveTheDirectory() {
        val stem = SecretVaultFormat.fileStem("rt:mcp_../../x_token".replace("/", ":"))
        assertTrue(stem.matches(Regex("^[A-Za-z0-9_-]+$")))
        for (stem in listOf("..", "not base64!", "cnQ6", "Z2VtaW5p", ".lock")) assertNull(SecretVaultFormat.nameFromFileStem(stem))
    }

    @Test fun envelopeRejectsWrongVersionTruncationAndOversize() {
        val iv = ByteArray(12) { it.toByte() }
        val ciphertext = ByteArray(40) { (it + 7).toByte() }
        val (decodedIv, decodedCiphertext) = SecretVaultFormat.decode(SecretVaultFormat.encode(iv, ciphertext))
        assertArrayEquals(iv, decodedIv)
        assertArrayEquals(ciphertext, decodedCiphertext)
        val wrongVersion = SecretVaultFormat.encode(iv, ciphertext).also { it[3] = 99 }
        for (bytes in listOf(ByteArray(0), ByteArray(32), wrongVersion, ByteArray(SecretVaultFormat.MAX_ENVELOPE_BYTES + 1))) {
            assertThrows(IllegalArgumentException::class.java) { SecretVaultFormat.decode(bytes) }
        }
        assertThrows(IllegalArgumentException::class.java) { SecretVaultFormat.encode(ByteArray(16), ciphertext) }
        assertThrows(IllegalArgumentException::class.java) { SecretVaultFormat.encode(iv, ByteArray(16)) }
    }

    @Test fun migrationMovesOldRecordsThenDestroysThem() {
        val vault = FakeVault()
        vault.entries["provider:groq"] = "newer-fixture"
        var present = true
        var destroyed = 0
        LegacySecretMigration.run(vault, { present }, { mapOf("provider:gemini" to "old-fixture", "provider:groq" to "older-fixture") }, { destroyed++; present = false })
        assertEquals(mapOf("provider:gemini" to "old-fixture", "provider:groq" to "newer-fixture"), vault.entries)
        assertEquals(1, destroyed)
        LegacySecretMigration.run(vault, { present }, { fail("nothing left to read"); emptyMap() }, { destroyed++ })
        assertEquals(1, destroyed)
    }

    @Test fun migrationFailsClosedWhenAnOldRecordOrTheVaultFails() {
        var destroyed = 0
        val vault = FakeVault()
        assertThrows(IllegalStateException::class.java) {
            LegacySecretMigration.run(vault, { true }, { error("LEGACY_KEYSTORE_KEY_MISSING") }, { destroyed++ })
        }
        vault.failWrites = true
        assertThrows(IllegalStateException::class.java) {
            LegacySecretMigration.run(vault, { true }, { mapOf("git:github.com" to "fixture") }, { destroyed++ })
        }
        assertEquals("old files stay until the vault holds everything", 0, destroyed)
        assertTrue(vault.entries.isEmpty())
    }

    @Test fun runtimeSecretsRestoreInOneFrameAndPersistUnderTheRuntimeFamily() {
        val vault = FakeVault()
        vault.entries["rt:brave_api_key"] = "fixture-brave"
        vault.entries["provider:gemini"] = "fixture-provider"
        val sync = RuntimeSecretSync(vault, direct)
        val transport = FakeTransport()

        assertEquals(mapOf("brave_api_key" to "fixture-brave"), sync.loadForRestore())
        sync.sendRestore(transport, sync.loadForRestore())
        sync.attach(transport)
        assertEquals(listOf("secrets.restore", "secrets.attach"), transport.sent.map { it.type })
        val entry = transport.sent[0].payload.getJSONArray("entries").getJSONObject(0)
        assertEquals("brave_api_key", entry.getString("name"))

        assertFalse(sync.handleFrame(transport, "git.credentials.persist", JSONObject()))
        assertTrue(sync.handleFrame(transport, "secrets.persist", JSONObject().put("requestId", "r1").put("op", "save").put("name", "mcp_a_oauth").put("value", "fixture-oauth")))
        assertEquals("fixture-oauth", vault.entries["rt:mcp_a_oauth"])
        assertTrue(transport.sent.last().payload.getBoolean("ok"))
        assertFalse("the reply never carries the value", transport.sent.last().payload.toString().contains("fixture-oauth"))

        sync.handleFrame(transport, "secrets.persist", JSONObject().put("requestId", "r2").put("op", "remove").put("name", "mcp_a_oauth"))
        assertNull(vault.entries["rt:mcp_a_oauth"])
        assertEquals("r2", transport.sent.last().payload.getString("requestId"))
    }

    @Test fun persistRefusesOtherFamiliesAndReportsStoreFailure() {
        val vault = FakeVault()
        val sync = RuntimeSecretSync(vault, direct)
        val transport = FakeTransport()
        for (name in listOf("gemini_api_key", "git:github.com", "../x", "")) {
            sync.handleFrame(transport, "secrets.persist", JSONObject().put("requestId", "r").put("op", "save").put("name", name).put("value", "fixture"))
            assertFalse(name, transport.sent.last().payload.getBoolean("ok"))
        }
        sync.handleFrame(transport, "secrets.persist", JSONObject().put("requestId", "r").put("op", "wipe").put("name", "brave_api_key"))
        assertFalse(transport.sent.last().payload.getBoolean("ok"))
        vault.failWrites = true
        sync.handleFrame(transport, "secrets.persist", JSONObject().put("requestId", "r").put("op", "save").put("name", "brave_api_key").put("value", "fixture"))
        assertFalse(transport.sent.last().payload.getBoolean("ok"))
        assertEquals("Secure storage failed. Try again.", transport.sent.last().payload.getString("error"))
        assertTrue(vault.entries.isEmpty())
    }

    @Test fun providerAndGitStoresKeepTheirRulesOnTopOfTheVault() {
        assertTrue(RuntimeSecretSync.isRuntimeSecretName("tavily_api_key"))
        assertFalse(RuntimeSecretSync.isRuntimeSecretName("openrouter_api_key"))
        assertEquals("github.com", GitCredentialNames.hostOf("git:github.com"))
        assertTrue(SecretVaultFormat.isName("git:github.com"))
        assertTrue(ProviderCredentialEnvelope.providers.all { SecretVaultFormat.isName(SecretVaultFormat.PROVIDER + it) })
    }
}
