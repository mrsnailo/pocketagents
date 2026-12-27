package com.pocketagents.browser

import android.content.Context
import android.util.Log
import android.webkit.WebView
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import java.util.concurrent.ConcurrentHashMap

/**
 * Manages WebView multi-profile (Spaces) for browser automation.
 *
 * - If `WebViewFeature.MULTI_PROFILE` is supported (WebView 124+): creates isolated profiles
 *   named `owner`, `agent-<agentId>`, `ephemeral-<taskId>` via `ProfileStore`.
 * - If unsupported: only `owner` space works; `agent`/`ephemeral` return `SPACE_UNSUPPORTED`.
 * - Ephemeral (incognito) profiles are deleted when the task closes, and any left behind by a
 *   killed `:browser` process are purged when the process starts again.
 */
class SpaceManager(
    private val context: Context?,
    /** Override for multi-profile support detection; defaults to real WebViewFeature check. */
    private val multiProfileSupported: Boolean = WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE),
    /** Profile deletion; overridable so the retry/cleanup rules are JVM-testable. */
    private val deleteProfile: (String) -> Boolean = { name -> ProfileStore.getInstance().deleteProfile(name) },
) {

    private val spaceJob = SupervisorJob()
    private val spaceScope = CoroutineScope(spaceJob + Dispatchers.IO)

    // Ephemeral profiles to delete on close: taskId -> profile name (`ephemeral-<key>`).
    private val ephemeralSpaces = ConcurrentHashMap<String, String>()

    /** Whether multi-profile is supported on this device (WebView 124+). */
    val isMultiProfileSupported: Boolean = multiProfileSupported

    /** The user-facing unavailability message for unsupported spaces. */
    companion object {
        private const val TAG = "SpaceManager"
        const val UNSUPPORTED_MESSAGE = "Requires Android System WebView 124 or newer — update it from Play Store."
        const val EPHEMERAL_PREFIX = "ephemeral-"
        /** Attempts to delete a profile a just-destroyed WebView may still hold. */
        const val DELETE_ATTEMPTS = 4
        const val DELETE_RETRY_MS = 500L

        /**
         * Profile name for a Space: `owner`, `agent-<agentId>` (that agent's own persistent
         * session) or `ephemeral-<taskId>` (incognito, deleted on close). Keys are sanitised
         * to a profile-safe character set.
         */
        fun profileName(space: String, key: String?): String {
            val safe = (key ?: "unknown").replace(Regex("[^A-Za-z0-9._-]"), "_").take(64).ifBlank { "unknown" }
            return when (space) {
                "owner" -> "owner"
                "agent" -> "agent-$safe"
                "ephemeral" -> "$EPHEMERAL_PREFIX$safe"
                else -> throw IllegalArgumentException("Unknown space: $space")
            }
        }
    }

    /**
     * Gets or creates the profile for the given space type and identifier.
     * This is a suspend function that awaits profile creation.
     *
     * @param space One of "owner", "agent", "ephemeral"
     * @param key For "agent": agentId; for "ephemeral": taskId; ignored for "owner"
     * @return The profile name to use with WebViewCompat.setProfile, or null if unsupported
     */
    suspend fun getOrCreateProfile(space: String, key: String? = null): String? = spaceScope.coroutineContext.let { ctx ->
        if (!isMultiProfileSupported) {
            if (space == "owner") return@let "owner"
            return@let null
        }
        val profileName = profileName(space, key)
        // ProfileStore is a WebView API and must be called on the UI thread.
        withContext(Dispatchers.Main) {
            try {
                val profileStore = ProfileStore.getInstance()
                profileStore.getOrCreateProfile(profileName)
                Log.d(TAG, "Created/retrieved profile: $profileName")
            } catch (e: Exception) {
                Log.w(TAG, "Failed to get/create profile $profileName", e)
                throw e
            }
        }
        profileName
    }

    /**
     * Applies the profile to a WebView before the first load.
     * This is a suspend function that ensures profile exists before applying.
     *
     * @param webView The WebView to configure
     * @param space One of "owner", "agent", "ephemeral"
     * @param key For "agent": agentId; for "ephemeral": taskId; ignored for "owner"
     * @return true if profile was applied, false if unsupported (SPACE_UNSUPPORTED for non-owner)
     */
    suspend fun applyProfile(webView: WebView, space: String, key: String? = null): Boolean {
        val profileName = getOrCreateProfile(space, key)
        if (profileName == null) {
            return false
        }
        return try {
            WebViewCompat.setProfile(webView, profileName)
            Log.d(TAG, "Applied profile $profileName to WebView")
            true
        } catch (e: Exception) {
            Log.w(TAG, "Failed to apply profile $profileName", e)
            false
        }
    }

    /**
     * Synchronous [applyProfile] for a pop-up tab, which must get its profile inside
     * `onCreateWindow` before the opener hands it the new window. Main thread only.
     */
    fun applyProfileNow(webView: WebView, space: String, key: String? = null): Boolean {
        if (!isMultiProfileSupported) return space == "owner"
        return try {
            val name = profileName(space, key)
            ProfileStore.getInstance().getOrCreateProfile(name)
            WebViewCompat.setProfile(webView, name)
            true
        } catch (e: Exception) {
            Log.w(TAG, "Failed to apply profile for $space", e)
            false
        }
    }

    /**
     * Marks a task's space as ephemeral for later cleanup.
     */
    fun markEphemeral(taskId: String, spaceKey: String) {
        ephemeralSpaces[taskId] = profileName("ephemeral", spaceKey)
    }

    /** Profile name registered for an ephemeral task, if any (tests, settings). */
    fun ephemeralProfileFor(taskId: String): String? = ephemeralSpaces[taskId]

    /**
     * Deletes the ephemeral profile of a closed task (its WebViews must already be destroyed).
     * [spaceKey] covers a task that was never marked (defaults to the task id, as the runtime sets it).
     */
    suspend fun deleteEphemeralProfile(taskId: String, spaceKey: String? = null) {
        val name = ephemeralSpaces.remove(taskId) ?: profileName("ephemeral", spaceKey ?: taskId)
        if (!isMultiProfileSupported) return
        deleteWithRetry(name)
    }

    /**
     * A destroyed WebView can hold its profile for a moment, and ProfileStore refuses to
     * delete a profile in use; retry briefly. Returns true once the profile is gone.
     */
    internal suspend fun deleteWithRetry(name: String): Boolean {
        repeat(DELETE_ATTEMPTS) { attempt ->
            try {
                withContext(Dispatchers.Main) { deleteProfile(name) }
                log { Log.d(TAG, "Deleted ephemeral profile: $name") }
                return true
            } catch (e: IllegalStateException) {
                // Still in use (or already gone on some WebView versions): wait and retry.
                if (attempt < DELETE_ATTEMPTS - 1) delay(DELETE_RETRY_MS)
            } catch (e: Exception) {
                log { Log.w(TAG, "Failed to delete ephemeral profile $name", e) }
                return false
            }
        }
        log { Log.w(TAG, "Ephemeral profile $name still in use; it is purged on the next :browser start") }
        return false
    }

    /** Logging must never break profile cleanup (and android.util.Log is a stub in JVM tests). */
    private inline fun log(block: () -> Unit) {
        try { block() } catch (_: RuntimeException) { }
    }

    /** Cleans up a specific ephemeral task's profile (Settings). */
    suspend fun cleanupEphemeral(taskId: String) {
        if (!isMultiProfileSupported) return
        val name = ephemeralSpaces.remove(taskId) ?: return
        deleteWithRetry(name)
    }

    /** Cleans up all ephemeral profiles (e.g., on process shutdown). */
    suspend fun cleanupAll() {
        if (!isMultiProfileSupported) return
        val names = ephemeralSpaces.values.toList()
        ephemeralSpaces.clear()
        for (name in names) deleteWithRetry(name)
    }

    /**
     * Delete every `ephemeral-*` profile. Call once when `:browser` starts, before any
     * task WebView exists: a killed process never ran its close-time deletion, and an
     * incognito profile must not outlive its task. Main thread only.
     */
    fun purgeStaleEphemeral(): Int {
        if (!isMultiProfileSupported) return 0
        return try {
            val stale = ProfileStore.getInstance().allProfileNames.filter { it.startsWith(EPHEMERAL_PREFIX) }
            stale.count { name -> runCatching { deleteProfile(name) }.getOrDefault(false) }
        } catch (e: Exception) {
            Log.w(TAG, "Stale ephemeral profile purge failed", e)
            0
        }
    }

    /** Cleans up coroutine scope on explicit shutdown. */
    suspend fun shutdown() {
        spaceJob.cancel()
        cleanupAll()
    }

    /** Returns the user-facing unavailability message for unsupported spaces. */
    fun getUnsupportedMessage(): String = UNSUPPORTED_MESSAGE
}
