package com.pocketagents.security

import android.content.Context

/**
 * Native custody for git credentials (docs/git-integration-design.md §3.3), the same
 * custody as every other secret: the Keystore-backed [SecretVault].
 * Values are opaque JSON blobs produced by the runtime under names `git:<host>`.
 * All methods perform I/O and must run off main.
 */
interface GitCredentialStore {
    fun save(name: String, value: String)
    fun loadAll(): Map<String, String>
    fun remove(name: String)
}

/** Pure name/envelope rules (plain JVM tests). */
internal object GitCredentialNames {
    const val PREFIX = "git:"
    const val MAX_VALUE_BYTES = 8192
    const val IV_BYTES = 12
    const val TAG_BYTES = 16
    const val MAX_ENVELOPE_BYTES = 4 + IV_BYTES + MAX_VALUE_BYTES + TAG_BYTES
    private val magic = byteArrayOf(0x50, 0x41, 0x47, 0x31) // PAG1
    private val hostPattern = Regex("^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::[0-9]{1,5})?$")

    /** Host of a `git:<host>` name, or null when the name is not acceptable. */
    fun hostOf(name: String): String? {
        if (!name.startsWith(PREFIX)) return null
        val host = name.removePrefix(PREFIX)
        return host.takeIf { it.length in 1..259 && hostPattern.matches(it) }
    }

    fun requireName(name: String): String = hostOf(name) ?: throw IllegalArgumentException("INVALID_GIT_CREDENTIAL_NAME")

    /** File stem for a host (`:` is not portable in file names). */
    fun fileStem(host: String): String = host.replace(':', '_')

    fun hostFromFileStem(stem: String): String? {
        val host = stem.replace('_', ':')
        return hostOf(PREFIX + host)
    }

    fun encode(iv: ByteArray, ciphertext: ByteArray): ByteArray {
        require(iv.size == IV_BYTES) { "INVALID_CREDENTIAL_ENVELOPE" }
        require(ciphertext.size in (TAG_BYTES + 1)..(MAX_VALUE_BYTES + TAG_BYTES)) { "INVALID_CREDENTIAL_ENVELOPE" }
        return magic + iv + ciphertext
    }

    fun decode(bytes: ByteArray): Pair<ByteArray, ByteArray> {
        require(bytes.size in (magic.size + IV_BYTES + TAG_BYTES + 1)..MAX_ENVELOPE_BYTES) { "INVALID_CREDENTIAL_ENVELOPE" }
        require(bytes.copyOfRange(0, magic.size).contentEquals(magic)) { "INVALID_CREDENTIAL_ENVELOPE" }
        return bytes.copyOfRange(magic.size, magic.size + IV_BYTES) to bytes.copyOfRange(magic.size + IV_BYTES, bytes.size)
    }
}

/**
 * Git credentials in the one secret store ([SecretVault]); the store name is the runtime's
 * `git:<host>` name. The first call moves credentials an older build kept in
 * `files/git-credentials` into the store.
 */
class AndroidGitCredentialStore internal constructor(
    private val vault: SecretVault,
    private val legacy: LegacyGitCredentialFiles,
) : GitCredentialStore {
    constructor(context: Context) : this(
        AndroidSecretVault(context),
        LegacyGitCredentialFiles(context.applicationContext),
    )

    override fun save(name: String, value: String) {
        GitCredentialNames.requireName(name)
        require(value.isNotBlank() && value.toByteArray(Charsets.UTF_8).size <= GitCredentialNames.MAX_VALUE_BYTES) { "INVALID_GIT_CREDENTIAL" }
        migrate()
        vault.put(name, value)
    }

    override fun loadAll(): Map<String, String> {
        migrate()
        return vault.loadAll(GitCredentialNames.PREFIX).filterKeys { GitCredentialNames.hostOf(it) != null }
    }

    override fun remove(name: String) {
        GitCredentialNames.requireName(name)
        migrate()
        vault.remove(name)
    }

    private fun migrate() = LegacySecretMigration.run(vault, legacy::exists, legacy::loadAll, legacy::destroy)
}
