package com.pocketagents.browser

/** Why a browsing task is closed, as the owner reads it. */
enum class ClosedKind { FINISHED, STOPPED, EXPIRED, RESTARTED, DECLINED }

/** What the live view shows: a waiting/closed explanation or the live page with its mode. */
sealed interface LiveViewPhase {
    data object WaitingApproval : LiveViewPhase
    data object Starting : LiveViewPhase
    /** The page is attached; [mode] is AGENT, PAUSED or HUMAN. */
    data class Live(val mode: String) : LiveViewPhase
    data class Closed(val kind: ClosedKind) : LiveViewPhase
    /** The task is not closed, but its page no longer exists (process or browser restart). */
    data object PageGone : LiveViewPhase
}

/** Title and explanation for a non-live phase. */
data class LiveEmptyCopy(val title: String, val body: String)

/** Pure state-to-UI mapping for [BrowserLiveScreen] (prototype: "Browser live view"). */
object LiveViewPresentation {

    /** Runtime `browser.mode` close reasons (BrowserModeTrigger) and the live view's own ones. */
    fun closedKind(reason: String?): ClosedKind = when (reason?.trim()?.lowercase()) {
        "stop", "owner_stop" -> ClosedKind.STOPPED
        "task_expiry", "timeout", "idle", "expired" -> ClosedKind.EXPIRED
        "restart", "stale" -> ClosedKind.RESTARTED
        LiveTaskReducer.DECLINED -> ClosedKind.DECLINED
        else -> ClosedKind.FINISHED
    }

    /**
     * [hasPage]: null while the browser service is still binding, true when the task's
     * WebView is attached, false when the browser has no page for the task.
     */
    fun phase(state: LiveTaskState, hasPage: Boolean?): LiveViewPhase = when {
        state.mode == "CLOSED" -> LiveViewPhase.Closed(closedKind(state.closeReason))
        hasPage == true -> LiveViewPhase.Live(state.mode)
        state.pending -> LiveViewPhase.WaitingApproval
        hasPage == null || state.starting -> LiveViewPhase.Starting
        else -> LiveViewPhase.PageGone
    }

    fun agentName(state: LiveTaskState): String = state.agentName?.takeIf { it.isNotBlank() } ?: "The agent"

    fun emptyCopy(phase: LiveViewPhase, state: LiveTaskState): LiveEmptyCopy? {
        val agent = agentName(state)
        val where = state.domain?.let { "browse $it" } ?: "browse the web"
        return when (phase) {
            is LiveViewPhase.Live -> null
            LiveViewPhase.WaitingApproval -> LiveEmptyCopy("Waiting for approval", "$agent asked to $where. Approve it in chat or Asks to start.")
            LiveViewPhase.Starting -> LiveEmptyCopy("Starting browser…", "Opening the page for $agent.")
            LiveViewPhase.PageGone -> LiveEmptyCopy(
                "This page is no longer open",
                "The page behind this task is gone, usually after the app restarted. Ask $agent to try again.",
            )
            is LiveViewPhase.Closed -> when (phase.kind) {
                ClosedKind.FINISHED -> LiveEmptyCopy("Browsing finished", "$agent closed the browser. The results are in chat.")
                ClosedKind.STOPPED -> LiveEmptyCopy("You stopped this task", "$agent was told you stopped it.")
                ClosedKind.EXPIRED -> LiveEmptyCopy(
                    "Browsing time ran out",
                    "The task closed after its time limit, or after a long pause without a hand back.",
                )
                ClosedKind.RESTARTED -> LiveEmptyCopy(
                    "The browser restarted",
                    "This page was lost when the browser restarted. Ask $agent to try again.",
                )
                ClosedKind.DECLINED -> LiveEmptyCopy("Not approved", "This browsing request was declined or expired before it started.")
            }
        }
    }

    /** Mode strip headline and detail for a live page. */
    fun strip(state: LiveTaskState): Pair<String, String?> {
        val agent = agentName(state)
        return when (state.mode) {
            "HUMAN" -> "You're in control" to "$agent waits until you hand back."
            "PAUSED" -> "$agent needs you" to TakeoverCopy.banner(state.agentName, state.takeoverReason, state.takeoverMessage, state.domain)
                .substringAfter(": ", missingDelimiterValue = "").ifBlank { null }
            else -> "$agent is browsing" to (state.lastStep?.takeIf { it.isNotBlank() } ?: "Working on the page…")
        }
    }

    /** Address pill text: the domain when known, else what the browser is doing. */
    fun addressLabel(phase: LiveViewPhase, state: LiveTaskState): String = state.domain ?: when (phase) {
        LiveViewPhase.WaitingApproval -> "Not started"
        LiveViewPhase.Starting -> "Starting…"
        is LiveViewPhase.Live -> "Loading…"
        else -> "No page"
    }

    /** The lock shows only for an https page. */
    fun isSecure(state: LiveTaskState): Boolean = state.url?.startsWith("https://", ignoreCase = true) == true

    /** Loading bar fraction for a live page, or null when there is nothing loading. */
    fun loadFraction(phase: LiveViewPhase, state: LiveTaskState): Float? =
        state.loadProgress?.takeIf { phase is LiveViewPhase.Live && it in 0..99 }?.let { it.coerceAtLeast(5) / 100f }

    /** Page-count control, shown only when the task has more than one page. */
    fun tabsLabel(state: LiveTaskState): String? =
        state.tabCount.takeIf { it > 1 }?.let { "$it pages open" }
}
