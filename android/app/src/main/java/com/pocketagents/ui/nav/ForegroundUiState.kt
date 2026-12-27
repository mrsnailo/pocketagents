package com.pocketagents.ui.nav

import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * Tracks the UI destination currently visible to the owner in the foreground.
 * Read by SupervisorService to suppress heads-up notifications when the owner is already
 * viewing that agent's chat or the Asks tab.
 */
object ForegroundUiState {
    private val activeDestination = AtomicReference<NavDestination?>(null)
    private val activeSessionId = AtomicReference<String?>(null)
    private val appResumed = AtomicBoolean(false)

    /**
     * R4: the supervisor runs in `:main`, another process, so it cannot read this object. Every
     * change is handed to [publisher] (MainActivity sends it to the supervisor), which decides
     * "Agent replied" and approval notifications from it.
     */
    @Volatile var publisher: ((Presence) -> Unit)? = null
    private val lastPublished = AtomicReference<Presence?>(null)

    /** What the supervisor needs to know about the screen. */
    data class Presence(val resumed: Boolean, val destination: String?, val agentId: String?, val sessionId: String?)

    fun presence(): Presence {
        val dest = activeDestination.get()
        return Presence(
            resumed = appResumed.get(),
            destination = destinationName(dest),
            agentId = (dest as? NavDestination.Chat)?.agentId,
            sessionId = if (dest is NavDestination.Chat) activeSessionId.get() else null,
        )
    }

    private fun publish() {
        val now = presence()
        if (lastPublished.getAndSet(now) == now) return
        try { publisher?.invoke(now) } catch (_: Exception) { /* the supervisor is optional here */ }
    }

    fun destinationName(dest: NavDestination?): String? = when (dest) {
        null -> null
        is NavDestination.Chat -> "chat"
        is NavDestination.Asks -> "asks"
        is NavDestination.Agents -> "home"
        else -> dest::class.simpleName?.lowercase()
    }

    fun onActivityResumed() {
        appResumed.set(true)
        publish()
    }

    fun onActivityPaused() {
        appResumed.set(false)
        publish()
    }

    fun onDestinationChanged(destination: NavDestination?) {
        activeDestination.set(destination)
        publish()
    }

    fun onSessionChanged(sessionId: String?) {
        activeSessionId.set(sessionId)
        publish()
    }

    fun isAppResumed(): Boolean = appResumed.get()

    fun currentDestination(): NavDestination? = activeDestination.get()

    fun currentSessionId(): String? = activeSessionId.get()

    /**
     * Decision function for posting an approval notification:
     * - Returns false (no notification) if the app is in the foreground AND the active screen is either:
     *     1) The Asks tab
     *     2) Chat with the requesting agent AND the same active session (or request has no sessionId)
     * - In all other cases (backgrounded, screen off, viewing another screen or another session), returns true.
     */
    fun shouldNotifyApproval(
        agentId: String?,
        sessionId: String? = null,
        isForeground: Boolean,
        isScreenInteractive: Boolean,
        destination: NavDestination? = activeDestination.get(),
        currentSession: String? = activeSessionId.get()
    ): Boolean {
        if (!isForeground || !isScreenInteractive) return true
        if (destination == null) return true

        // If viewing the Asks tab
        if (destination is NavDestination.Asks) return false

        // If viewing Chat with the agent that requested approval, only suppress if it belongs
        // to the active chat session (or the ask has no session binding)
        if (destination is NavDestination.Chat && agentId != null && destination.agentId == agentId) {
            if (sessionId == null || currentSession == null || sessionId == currentSession) {
                return false
            }
        }

        return true
    }
}
