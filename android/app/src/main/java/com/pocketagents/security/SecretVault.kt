package com.pocketagents.security

import android.content.Context
import android.os.Looper
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.RandomAccessFile
import java.security.KeyStore
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * The one secret store (roadmap R3): provider keys, git credentials, MCP tokens, OAuth
 * state, web-search keys and the mail password all live here and nowhere else.
 *
 * Names carry their family: `provider:<id>`, `git:<host>`, `rt:<runtime secret name>`.
 * All methods perform I/O and must run off main.
 */
interface SecretVault {
    fun put(name: String, value: String)
    fun get(name: String): String?
    fun remove(name: String)
    /** Every secret whose name starts with [prefix]. Fails as a whole if one cannot be read. */
    fun loadAll(prefix: String): Map<String, String>
    /** Run several operations under the store's lock (used to move older stores in). */
    fun <T> transaction(block: (SecretVault) -> T): T
}

/** Pure name and envelope rules (plain JVM tests). */
internal object SecretVaultFormat {
    const val PROVIDER = "provider:"
    const val GIT = "git:"
    const val RUNTIME = "rt:"
    const val MAX_VALUE_BYTES = 32 * 1024
    const val IV_BYTES = 12
    const val TAG_BYTES = 16
    const val MAX_ENVELOPE_BYTES = 4 + IV_BYTES + MAX_VALUE_BYTES + TAG_BYTES
    private val magic = byteArrayOf(0x50, 0x41, 0x56, 0x31) // PAV1
    private val namePattern = Regex("^(?:provider|git|rt):[A-Za-z0-9._:@-]{1,150}$")

    fun isName(name: String): Boolean = namePattern.matches(name)

    fun requireName(name: String): String {
        require(isName(name)) { "INVALID_SECRET_NAME" }
        return name
    }

    /** File stem for a name: URL-safe base64, so no name can escape the directory. */
    fun fileStem(name: String): String =
        Base64.getUrlEncoder().withoutPadding().encodeToString(requireName(name).toByteArray(Charsets.UTF_8))

    fun nameFromFileStem(stem: String): String? = runCatching {
        Base64.getUrlDecoder().decode(stem).toString(Charsets.UTF_8)
    }.getOrNull()?.takeIf { isName(it) && fileStem(it) == stem }

    fun encode(iv: ByteArray, ciphertext: ByteArray): ByteArray {
        require(iv.size == IV_BYTES) { "INVALID_SECRET_ENVELOPE" }
        require(ciphertext.size in (TAG_BYTES + 1)..(MAX_VALUE_BYTES + TAG_BYTES)) { "INVALID_SECRET_ENVELOPE" }
        return magic + iv + ciphertext
    }

    fun decode(bytes: ByteArray): Pair<ByteArray, ByteArray> {
        require(bytes.size in (magic.size + IV_BYTES + TAG_BYTES + 1)..MAX_ENVELOPE_BYTES) { "INVALID_SECRET_ENVELOPE" }
        require(bytes.copyOfRange(0, magic.size).contentEquals(magic)) { "INVALID_SECRET_ENVELOPE" }
        return bytes.copyOfRange(magic.size, magic.size + IV_BYTES) to bytes.copyOfRange(magic.size + IV_BYTES, bytes.size)
    }
}

/**
 * `files/vault/<base64url(name)>.enc`: ciphertext only, written atomically, encrypted with
 * one AndroidKeystore AES-256-GCM key (`PocketAgents.Vault.v1`). The AAD is the secret's
 * name, so a file renamed to another secret fails to decrypt. Every read goes to disk:
 * the UI and supervisor processes share the store through a file lock, not a cache.
 *
 * Construction is lazy: neither Keystore nor disk is touched until the first call.
 */
class AndroidSecretVault internal constructor(context: Context, private val keyAlias: String) : SecretVault {
    constructor(context: Context) : this(context, KEY_ALIAS)

    private val applicationContext = context.applicationContext
    private val directory: File
        get() = File(applicationContext.filesDir, "vault")

    override fun put(name: String, value: String) = locked(create = true) { ops.put(name, value) }

    override fun get(name: String): String? =
        if (!directory.isDirectory) { requireBackgroundThread(); SecretVaultFormat.requireName(name); null } else locked(create = false) { ops.get(name) }

    override fun remove(name: String) {
        if (!directory.isDirectory) { requireBackgroundThread(); SecretVaultFormat.requireName(name); return }
        locked(create = false) { ops.remove(name) }
    }

    override fun loadAll(prefix: String): Map<String, String> =
        if (!directory.isDirectory) { requireBackgroundThread(); emptyMap() } else locked(create = false) { ops.loadAll(prefix) }

    override fun <T> transaction(block: (SecretVault) -> T): T = locked(create = true) { block(ops) }

    /** The operations themselves; only ever called with the lock held. */
    private val ops = object : SecretVault {
        override fun put(name: String, value: String) {
            SecretVaultFormat.requireName(name)
            val plaintext = value.toByteArray(Charsets.UTF_8)
            try {
                require(value.isNotBlank() && plaintext.size <= SecretVaultFormat.MAX_VALUE_BYTES) { "INVALID_SECRET_VALUE" }
                val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                cipher.init(Cipher.ENCRYPT_MODE, secretKey(create = true))
                cipher.updateAAD(name.toByteArray(Charsets.UTF_8))
                val encrypted = SecretVaultFormat.encode(cipher.iv, cipher.doFinal(plaintext))
                val atomic = AtomicFile(file(name))
                val output = atomic.startWrite()
                try {
                    output.write(encrypted)
                    atomic.finishWrite(output)
                } catch (failure: Exception) {
                    atomic.failWrite(output)
                    throw failure
                }
            } finally {
                plaintext.fill(0)
            }
        }

        override fun get(name: String): String? {
            SecretVaultFormat.requireName(name)
            val base = file(name)
            if (!base.exists() && !File(base.path + ".bak").exists()) return null
            val bytes = AtomicFile(base).openRead().use { input ->
                val output = ByteArrayOutputStream()
                val buffer = ByteArray(4096)
                while (true) {
                    val count = input.read(buffer)
                    if (count == -1) break
                    require(output.size() + count <= SecretVaultFormat.MAX_ENVELOPE_BYTES) { "INVALID_SECRET_ENVELOPE" }
                    output.write(buffer, 0, count)
                }
                output.toByteArray()
            }
            val (iv, ciphertext) = SecretVaultFormat.decode(bytes)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, secretKey(create = false), GCMParameterSpec(128, iv))
            cipher.updateAAD(name.toByteArray(Charsets.UTF_8))
            val plaintext = cipher.doFinal(ciphertext)
            try {
                val value = plaintext.toString(Charsets.UTF_8)
                require(value.isNotBlank()) { "INVALID_SECRET_VALUE" }
                return value
            } finally {
                plaintext.fill(0)
            }
        }

        override fun remove(name: String) {
            SecretVaultFormat.requireName(name)
            // AtomicFile.delete() removes the ciphertext and any backup or half-written copy.
            AtomicFile(file(name)).delete()
        }

        override fun loadAll(prefix: String): Map<String, String> {
            val names = directory.listFiles().orEmpty().mapNotNull { f ->
                val stem = when {
                    f.name.endsWith(".enc") -> f.name.removeSuffix(".enc")
                    f.name.endsWith(".enc.bak") -> f.name.removeSuffix(".enc.bak")
                    else -> null
                }
                stem?.let(SecretVaultFormat::nameFromFileStem)?.takeIf { it.startsWith(prefix) }
            }.toSortedSet()
            val secrets = linkedMapOf<String, String>()
            // Fail as a whole if any stored record cannot decrypt; never silently omit one.
            for (name in names) secrets[name] = checkNotNull(get(name)) { "SECRET_RECORD_MISSING" }
            return secrets
        }

        override fun <T> transaction(block: (SecretVault) -> T): T = block(this)
    }

    private fun file(name: String) = File(directory, "${SecretVaultFormat.fileStem(name)}.enc")

    private fun secretKey(create: Boolean): SecretKey {
        val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        if (!keyStore.containsAlias(keyAlias)) {
            check(create) { "VAULT_KEYSTORE_KEY_MISSING" }
            val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
            generator.init(KeyGenParameterSpec.Builder(keyAlias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setRandomizedEncryptionRequired(true)
                .setUserAuthenticationRequired(false)
                .build())
            generator.generateKey()
        }
        return keyStore.getKey(keyAlias, null) as SecretKey
    }

    private fun <T> locked(create: Boolean, action: () -> T): T {
        requireBackgroundThread()
        if (create) check(directory.isDirectory || directory.mkdirs()) { "VAULT_DIRECTORY_UNAVAILABLE" }
        check(directory.isDirectory) { "VAULT_DIRECTORY_UNAVAILABLE" }
        // AtomicFile is not a cross-process lock. One lock serializes its recovery protocol,
        // key creation and the move from older stores between the UI and supervisor processes.
        synchronized(processLock) {
            if (lockDepth.get() > 0) return action()
            RandomAccessFile(File(directory, ".lock"), "rw").use { file ->
                file.channel.lock().use {
                    lockDepth.set(1)
                    try {
                        return action()
                    } finally {
                        lockDepth.set(0)
                    }
                }
            }
        }
    }

    private fun requireBackgroundThread() {
        check(Looper.myLooper() != Looper.getMainLooper()) { "SECRET_VAULT_IO_ON_MAIN" }
    }

    companion object {
        const val KEY_ALIAS = "PocketAgents.Vault.v1"
        private val processLock = Any()
        private val lockDepth = ThreadLocal.withInitial { 0 }
    }
}
