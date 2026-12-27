package com.pocketagents.admin

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import java.util.UUID

/** One paired computer. The device token itself is never stored, only its SHA-256. */
data class PairedDevice(
    val id: String,
    val name: String,
    val scopes: Set<GatewayScope>,
    val tokenHash: String,
    val createdAt: Long,
    val expiresAt: Long,
    val lastSeenAt: Long?,
    val revoked: Boolean,
) {
    fun isActive(now: Long): Boolean = !revoked && now < expiresAt
}

/** Returned once at pairing; the plaintext [token] goes to the computer and nowhere else. */
data class IssuedDeviceToken(val token: String, val device: PairedDevice)

/**
 * Scoped, revocable, time-limited device tokens for the Admin Gateway
 * (docs/pa-cli-design.md §3.3). Tokens are 256-bit random values; the store keeps only
 * their SHA-256 hash, so a copy of the store cannot be replayed against the gateway.
 * Revocation and expiry take effect on the next frame (the gateway re-validates per frame).
 */
interface AdminTokenStore {
    fun issue(name: String, scopes: Set<GatewayScope>, ttlMs: Long): IssuedDeviceToken

    /** Returns the device for an active token, or null for unknown, revoked or expired tokens. */
    fun validate(token: String): PairedDevice?

    fun touch(deviceId: String)

    /** Revokes a device. Returns false for unknown or already revoked devices. */
    fun revoke(deviceId: String): Boolean

    /** Active (non-revoked, unexpired) devices, newest first. */
    fun listActive(): List<PairedDevice>

    companion object {
        private val random = SecureRandom()

        /** 256-bit URL-safe random token. */
        fun generateToken(): String {
            val bytes = ByteArray(32)
            random.nextBytes(bytes)
            return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
        }

        fun hashToken(token: String): String =
            MessageDigest.getInstance("SHA-256").digest(token.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }

        /** Constant-time comparison of two hex digests. */
        fun hashesEqual(a: String, b: String): Boolean =
            MessageDigest.isEqual(a.toByteArray(Charsets.US_ASCII), b.toByteArray(Charsets.US_ASCII))

        /** Bounded, printable device label (computer names are attacker-chosen input). */
        fun sanitizeName(raw: String): String {
            val cleaned = raw.filter { !it.isISOControl() }.trim().take(MAX_NAME_CHARS)
            return cleaned.ifBlank { "Unnamed computer" }
        }

        const val MAX_NAME_CHARS = 64
    }
}

/**
 * Store logic shared by the in-memory and file-backed variants; [persist] is called with
 * the full device list after every change, under the store lock.
 */
open class InMemoryAdminTokenStore(
    private val clock: () -> Long = System::currentTimeMillis,
) : AdminTokenStore {
    protected val lock = Any()
    protected val devices = LinkedHashMap<String, PairedDevice>()

    protected open fun persist(all: Collection<PairedDevice>) {}

    override fun issue(name: String, scopes: Set<GatewayScope>, ttlMs: Long): IssuedDeviceToken {
        require(ttlMs > 0) { "INVALID_TTL" }
        val token = AdminTokenStore.generateToken()
        val now = clock()
        val device = PairedDevice(
            id = UUID.randomUUID().toString(),
            name = AdminTokenStore.sanitizeName(name),
            scopes = scopes,
            tokenHash = AdminTokenStore.hashToken(token),
            createdAt = now,
            expiresAt = now + ttlMs,
            lastSeenAt = null,
            revoked = false,
        )
        synchronized(lock) {
            devices[device.id] = device
            persist(devices.values)
        }
        return IssuedDeviceToken(token, device)
    }

    override fun validate(token: String): PairedDevice? {
        if (token.isBlank()) return null
        val hash = AdminTokenStore.hashToken(token)
        val now = clock()
        synchronized(lock) {
            // Compare against every entry so timing does not reveal the match position.
            var match: PairedDevice? = null
            for (device in devices.values) if (AdminTokenStore.hashesEqual(device.tokenHash, hash)) match = device
            return match?.takeIf { it.isActive(now) }
        }
    }

    override fun touch(deviceId: String) {
        synchronized(lock) {
            val device = devices[deviceId] ?: return
            devices[deviceId] = device.copy(lastSeenAt = clock())
            persist(devices.values)
        }
    }

    override fun revoke(deviceId: String): Boolean {
        synchronized(lock) {
            val device = devices[deviceId] ?: return false
            if (device.revoked) return false
            devices[deviceId] = device.copy(revoked = true)
            persist(devices.values)
            return true
        }
    }

    override fun listActive(): List<PairedDevice> {
        val now = clock()
        synchronized(lock) {
            return devices.values.filter { it.isActive(now) }.sortedByDescending { it.createdAt }
        }
    }
}

/**
 * App-private JSON file of paired devices (hashes only, no plaintext tokens), written
 * atomically via temp file + rename. Revoked/expired entries are pruned after 30 days.
 * Plain JVM I/O so it is unit-testable; callers keep it off the main thread.
 */
class FileAdminTokenStore(
    private val file: File,
    private val clock: () -> Long = System::currentTimeMillis,
) : InMemoryAdminTokenStore(clock) {
    init {
        synchronized(lock) { load().forEach { devices[it.id] = it } }
    }

    override fun persist(all: Collection<PairedDevice>) {
        val horizon = clock() - PRUNE_AFTER_MS
        val kept = all.filter { it.isActive(clock()) || maxOf(it.expiresAt, it.lastSeenAt ?: 0, it.createdAt) > horizon }
        file.parentFile?.mkdirs()
        val temp = File(file.parentFile, "${file.name}.tmp")
        temp.writeText(encode(kept))
        if (!temp.renameTo(file)) {
            temp.delete()
            throw IllegalStateException("ADMIN_DEVICE_STORE_WRITE_FAILED")
        }
    }

    private fun load(): List<PairedDevice> {
        if (!file.isFile) return emptyList()
        return try { decode(file.readText()) } catch (_: Exception) { emptyList() }
    }

    companion object {
        private const val PRUNE_AFTER_MS = 30L * 24 * 60 * 60 * 1000

        fun encode(devices: Collection<PairedDevice>): String {
            val array = JSONArray()
            for (d in devices) {
                array.put(JSONObject().apply {
                    put("id", d.id)
                    put("name", d.name)
                    put("scopes", JSONArray(d.scopes.map { it.wire }))
                    put("tokenSha256", d.tokenHash)
                    put("createdAt", d.createdAt)
                    put("expiresAt", d.expiresAt)
                    d.lastSeenAt?.let { put("lastSeenAt", it) }
                    put("revoked", d.revoked)
                })
            }
            return JSONObject().put("version", 1).put("devices", array).toString()
        }

        fun decode(text: String): List<PairedDevice> {
            val array = JSONObject(text).optJSONArray("devices") ?: return emptyList()
            return (0 until array.length()).mapNotNull { i ->
                val o = array.optJSONObject(i) ?: return@mapNotNull null
                val scopes = o.optJSONArray("scopes")?.let { s -> (0 until s.length()).map { s.optString(it) } }.orEmpty()
                val hash = o.optString("tokenSha256")
                if (hash.length != 64) return@mapNotNull null
                PairedDevice(
                    id = o.optString("id").ifBlank { return@mapNotNull null },
                    name = o.optString("name"),
                    scopes = GatewayScope.parseAll(scopes),
                    tokenHash = hash,
                    createdAt = o.optLong("createdAt"),
                    expiresAt = o.optLong("expiresAt"),
                    lastSeenAt = if (o.has("lastSeenAt")) o.optLong("lastSeenAt") else null,
                    revoked = o.optBoolean("revoked", false),
                )
            }
        }
    }
}
