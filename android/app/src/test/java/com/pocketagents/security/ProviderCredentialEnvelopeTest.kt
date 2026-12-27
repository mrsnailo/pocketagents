package com.pocketagents.security

import org.junit.Assert.*
import org.junit.Test

/** Tests wire bounds/allowlisting only; no claim to emulate AndroidKeystore security. */
class ProviderCredentialEnvelopeTest {
    @Test fun onlyKnownProvidersCanSelectCredentialPaths() {
        assertEquals(setOf("opencode", "kilo", "gemini", "nvidia", "groq", "openrouter"), ProviderCredentialEnvelope.providers)
        ProviderCredentialEnvelope.providers.forEach(ProviderCredentialEnvelope::requireProvider)
        for (provider in listOf("../gemini", "Gemini", "", "gemini_api_key", "/tmp/key")) {
            assertThrows(IllegalArgumentException::class.java) { ProviderCredentialEnvelope.requireProvider(provider) }
        }
    }

    @Test fun envelopeRoundTripsIvAndCiphertextWithoutInterpretingThemAsPlaintext() {
        val iv = ByteArray(12) { it.toByte() }
        val ciphertext = ByteArray(32) { (it + 20).toByte() }
        val encoded = ProviderCredentialEnvelope.encode(iv, ciphertext)
        val (decodedIv, decodedCiphertext) = ProviderCredentialEnvelope.decode(encoded)
        assertArrayEquals(iv, decodedIv)
        assertArrayEquals(ciphertext, decodedCiphertext)
    }

    @Test fun invalidVersionTruncationAndOversizedFilesAreRejected() {
        val valid = ProviderCredentialEnvelope.encode(ByteArray(12), ByteArray(32))
        val wrongVersion = valid.copyOf().also { it[3] = 99 }
        for (bytes in listOf(ByteArray(0), ByteArray(32), wrongVersion, ByteArray(ProviderCredentialEnvelope.MAX_ENVELOPE_BYTES + 1))) {
            assertThrows(IllegalArgumentException::class.java) { ProviderCredentialEnvelope.decode(bytes) }
        }
        assertThrows(IllegalArgumentException::class.java) { ProviderCredentialEnvelope.encode(ByteArray(16), ByteArray(32)) }
        assertThrows(IllegalArgumentException::class.java) { ProviderCredentialEnvelope.encode(ByteArray(12), ByteArray(16)) }
    }
}
