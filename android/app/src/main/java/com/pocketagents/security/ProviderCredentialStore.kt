package com.pocketagents.security

import android.content.Context

/** Native custody for provider credentials. All methods perform I/O and must run off main. */
interface ProviderCredentialStore {
    fun save(provider: String, key: String)
    fun loadAll(): Map<String, String>
    fun remove(provider: String) {}
}

/** Strict bounded envelope, independent of Android for plain JVM validation tests. */
internal object ProviderCredentialEnvelope {
    val providers: Set<String> = setOf("opencode", "kilo", "gemini", "nvidia", "groq", "openrouter")
    const val MAX_KEY_BYTES = 4096
    const val IV_BYTES = 12
    const val TAG_BYTES = 16
    const val MAX_ENVELOPE_BYTES = 4 + IV_BYTES + MAX_KEY_BYTES + TAG_BYTES
    private val magic = byteArrayOf(0x50, 0x41, 0x4b, 0x31) // PAK1

    fun requireProvider(provider: String) {
        require(provider in providers) { "UNSUPPORTED_PROVIDER" }
    }

    fun encode(iv: ByteArray, ciphertext: ByteArray): ByteArray {
        require(iv.size == IV_BYTES) { "INVALID_CREDENTIAL_ENVELOPE" }
        require(ciphertext.size in (TAG_BYTES + 1)..(MAX_KEY_BYTES + TAG_BYTES)) { "INVALID_CREDENTIAL_ENVELOPE" }
        return magic + iv + ciphertext
    }

    fun decode(bytes: ByteArray): Pair<ByteArray, ByteArray> {
        require(bytes.size in (magic.size + IV_BYTES + TAG_BYTES + 1)..MAX_ENVELOPE_BYTES) { "INVALID_CREDENTIAL_ENVELOPE" }
        require(bytes.copyOfRange(0, magic.size).contentEquals(magic)) { "INVALID_CREDENTIAL_ENVELOPE" }
        return bytes.copyOfRange(magic.size, magic.size + IV_BYTES) to bytes.copyOfRange(magic.size + IV_BYTES, bytes.size)
    }
}

/**
 * Provider keys in the one secret store ([SecretVault]) under `provider:<id>`. The first
 * call moves keys an older build kept in `files/provider-keys` into the store.
 *
 * Construction is lazy: neither Keystore nor disk is accessed until save/loadAll.
 */
class AndroidProviderCredentialStore internal constructor(
    private val vault: SecretVault,
    private val legacy: LegacyProviderCredentialFiles,
) : ProviderCredentialStore {
    constructor(context: Context) : this(
        AndroidSecretVault(context),
        LegacyProviderCredentialFiles(context.applicationContext),
    )

    override fun save(provider: String, key: String) {
        ProviderCredentialEnvelope.requireProvider(provider)
        require(key.isNotBlank() && key.toByteArray(Charsets.UTF_8).size <= ProviderCredentialEnvelope.MAX_KEY_BYTES) { "INVALID_PROVIDER_CREDENTIAL" }
        migrate()
        vault.put(SecretVaultFormat.PROVIDER + provider, key)
    }

    override fun loadAll(): Map<String, String> {
        migrate()
        return vault.loadAll(SecretVaultFormat.PROVIDER)
            .mapKeys { it.key.removePrefix(SecretVaultFormat.PROVIDER) }
            .filterKeys { it in ProviderCredentialEnvelope.providers }
    }

    override fun remove(provider: String) {
        ProviderCredentialEnvelope.requireProvider(provider)
        migrate()
        vault.remove(SecretVaultFormat.PROVIDER + provider)
    }

    private fun migrate() = LegacySecretMigration.run(vault, legacy::exists, {
        legacy.loadAll().mapKeys { SecretVaultFormat.PROVIDER + it.key }
    }, legacy::destroy)

    companion object {
        fun create(context: Context): ProviderCredentialStore = AndroidProviderCredentialStore(context)
    }
}
