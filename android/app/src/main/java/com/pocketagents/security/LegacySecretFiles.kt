package com.pocketagents.security

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import java.io.ByteArrayOutputStream
import java.io.File
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Readers for the two stores builds before R3 used (one Keystore key and one file per
 * provider or git host). They exist only to move those records into [SecretVault]:
 * read everything, and once the vault holds it, [destroy] the files and their keys.
 */
internal object LegacySecretMigration {
    /**
     * Move an older store into the vault. Runs under the vault's lock, so the UI and
     * supervisor processes cannot both do it. Fails closed: if any old record cannot be
     * read, or the vault cannot read back what it was given, nothing old is deleted.
     */
    fun run(vault: SecretVault, exists: () -> Boolean, load: () -> Map<String, String>, destroy: () -> Unit) {
        if (!exists()) return
        vault.transaction { v ->
            if (!exists()) return@transaction
            for ((name, value) in load()) {
                // A value already in the vault is newer than the old file.
                if (v.get(name) == null) {
                    v.put(name, value)
                    check(v.get(name) == value) { "SECRET_MIGRATION_VERIFY_FAILED" }
                }
            }
            destroy()
        }
    }
}

internal abstract class LegacyKeystoreFiles(
    private val context: Context,
    private val directoryName: String,
    private val aliasPrefix: String,
) {
    protected val directory: File
        get() = File(context.filesDir, directoryName)

    fun exists(): Boolean = directory.isDirectory

    /** Record ids (provider id or host) that have a ciphertext file. */
    protected abstract fun ids(): Set<String>
    protected abstract fun fileStem(id: String): String
    protected abstract fun aad(id: String): String
    protected abstract fun decode(bytes: ByteArray): Pair<ByteArray, ByteArray>
    protected abstract fun encode(iv: ByteArray, ciphertext: ByteArray): ByteArray
    protected abstract val maxEnvelopeBytes: Int

    protected fun read(id: String): String {
        val bytes = AtomicFile(File(directory, "${fileStem(id)}.enc")).openRead().use { input ->
            val output = ByteArrayOutputStream()
            val buffer = ByteArray(1024)
            while (true) {
                val count = input.read(buffer)
                if (count == -1) break
                require(output.size() + count <= maxEnvelopeBytes) { "INVALID_CREDENTIAL_ENVELOPE" }
                output.write(buffer, 0, count)
            }
            output.toByteArray()
        }
        val (iv, ciphertext) = decode(bytes)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, secretKey(id, create = false), GCMParameterSpec(128, iv))
        cipher.updateAAD(aad(id).toByteArray(Charsets.UTF_8))
        val plaintext = cipher.doFinal(ciphertext)
        try {
            return plaintext.toString(Charsets.UTF_8).also { require(it.isNotBlank()) { "INVALID_CREDENTIAL" } }
        } finally {
            plaintext.fill(0)
        }
    }

    /** Write a record the way an older build did. Only device checks of the move use this. */
    fun writeForTest(id: String, value: String) {
        check(directory.isDirectory || directory.mkdirs())
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, secretKey(id, create = true))
        cipher.updateAAD(aad(id).toByteArray(Charsets.UTF_8))
        File(directory, "${fileStem(id)}.enc").writeBytes(encode(cipher.iv, cipher.doFinal(value.toByteArray(Charsets.UTF_8))))
    }

    /** Remove the old files, their Keystore keys and the directory. */
    fun destroy() {
        val ids = ids() + extraAliasIds()
        directory.deleteRecursively()
        check(!directory.exists()) { "LEGACY_SECRET_FILES_NOT_REMOVED" }
        // Keys go last: nothing left on disk could be decrypted with them.
        runCatching {
            val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
            for (id in ids) if (keyStore.containsAlias(aliasPrefix + id)) keyStore.deleteEntry(aliasPrefix + id)
        }
    }

    protected open fun extraAliasIds(): Set<String> = emptySet()

    private fun secretKey(id: String, create: Boolean): SecretKey {
        val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        val alias = aliasPrefix + id
        if (!keyStore.containsAlias(alias)) {
            check(create) { "LEGACY_KEYSTORE_KEY_MISSING" }
            val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
            generator.init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build())
            generator.generateKey()
        }
        return keyStore.getKey(alias, null) as SecretKey
    }
}

/** `files/provider-keys/<provider>.enc`, key `PocketAgents.ProviderKey.v1.<provider>`, AAD = provider. */
internal class LegacyProviderCredentialFiles(
    context: Context,
    aliasPrefix: String = "PocketAgents.ProviderKey.v1.",
) : LegacyKeystoreFiles(context, "provider-keys", aliasPrefix) {
    override val maxEnvelopeBytes = ProviderCredentialEnvelope.MAX_ENVELOPE_BYTES
    override fun fileStem(id: String) = id
    override fun aad(id: String) = id
    override fun decode(bytes: ByteArray) = ProviderCredentialEnvelope.decode(bytes)
    override fun encode(iv: ByteArray, ciphertext: ByteArray) = ProviderCredentialEnvelope.encode(iv, ciphertext)
    override fun extraAliasIds(): Set<String> = ProviderCredentialEnvelope.providers

    override fun ids(): Set<String> = ProviderCredentialEnvelope.providers.filter {
        File(directory, "$it.enc").exists() || File(directory, "$it.enc.bak").exists()
    }.toSet()

    /** Provider id to key. Fails as a whole if any record cannot decrypt. */
    fun loadAll(): Map<String, String> = ids().associateWith(::read)
}

/** `files/git-credentials/<host>.enc`, key `PocketAgents.GitCredential.v1.<host>`, AAD = `git:<host>`. */
internal class LegacyGitCredentialFiles(
    context: Context,
    aliasPrefix: String = "PocketAgents.GitCredential.v1.",
) : LegacyKeystoreFiles(context, "git-credentials", aliasPrefix) {
    override val maxEnvelopeBytes = GitCredentialNames.MAX_ENVELOPE_BYTES
    override fun fileStem(id: String) = GitCredentialNames.fileStem(id)
    override fun aad(id: String) = GitCredentialNames.PREFIX + id
    override fun decode(bytes: ByteArray) = GitCredentialNames.decode(bytes)
    override fun encode(iv: ByteArray, ciphertext: ByteArray) = GitCredentialNames.encode(iv, ciphertext)

    override fun ids(): Set<String> = directory.listFiles().orEmpty().mapNotNull { f ->
        val stem = when {
            f.name.endsWith(".enc") -> f.name.removeSuffix(".enc")
            f.name.endsWith(".enc.bak") -> f.name.removeSuffix(".enc.bak")
            else -> null
        }
        stem?.let(GitCredentialNames::hostFromFileStem)
    }.toSortedSet()

    /** `git:<host>` to value. Fails as a whole if any record cannot decrypt. */
    fun loadAll(): Map<String, String> = ids().associate { (GitCredentialNames.PREFIX + it) to read(it) }
}
