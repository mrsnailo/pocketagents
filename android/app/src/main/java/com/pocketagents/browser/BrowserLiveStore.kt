package com.pocketagents.browser

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.util.concurrent.ConcurrentHashMap

/** Live-view state for one browser task inside the `:browser` process (design §6.1). */
data class LiveTaskState(
    val taskId: String,
    val url: String? = null,
    val title: String? = null,
    /** AGENT · HUMAN · PAUSED · CLOSED (runtime mode machine names). */
    val mode: String = "AGENT",
    val lastStep: String? = null,
    val agentName: String? = null,
    val takeoverReason: String? = null,
    val takeoverMessage: String? = null,
    val ownerNote: String? = null,
    /** Runtime `browser.mode` reason that closed the task (stop · task_expiry · restart …); null when unknown. */
    val closeReason: String? = null,
    /** The browsing request still waits for the owner's approval (chat card status `waiting`). */
    val pending: Boolean = false,
    /** Approved; the page is being opened but is not attached yet. */
    val starting: Boolean = false,
    /** Main-frame load progress 0–99 while a page loads; null when idle or done. */
    val loadProgress: Int? = null,
    /**
     * Pages (tabs) open for this task. Hook for runtime multi-tab support: the live view
     * shows a page-count control when this is above 1. Nothing sets it yet.
     */
    val tabCount: Int = 1,
) {
    val domain: String?
        get() = url?.let { runCatching { java.net.URI(it).host?.removePrefix("www.") }.getOrNull() }
}

/** Pure transitions for [LiveTaskState]; unknown modes are ignored. */
object LiveTaskReducer {
    private val MODES = setOf("AGENT", "HUMAN", "PAUSED", "CLOSED")

    fun normalizeMode(raw: String?): String? {
        val upper = raw?.trim()?.uppercase() ?: return null
        return when (upper) {
            "YOU", "OWNER" -> "HUMAN"
            in MODES -> upper
            else -> null
        }
    }

    fun applyMode(state: LiveTaskState, rawMode: String?, reason: String? = null, message: String? = null, note: String? = null): LiveTaskState {
        val mode = normalizeMode(rawMode) ?: return state
        if (state.mode == "CLOSED") {
            // Terminal, but a late CLOSED frame may still say why (the page closed first).
            val why = reason?.takeIf { it.isNotBlank() }
            return if (mode == "CLOSED" && state.closeReason == null && why != null) state.copy(closeReason = why) else state
        }
        return when (mode) {
            "CLOSED" -> state.copy(
                mode = mode,
                closeReason = reason?.takeIf { it.isNotBlank() } ?: state.closeReason,
                starting = false,
                loadProgress = null,
            )
            "PAUSED" -> state.copy(
                mode = mode,
                takeoverReason = reason?.takeIf { it.isNotBlank() && it != "agent_request" && it != "auth_wall" } ?: state.takeoverReason,
                takeoverMessage = message?.takeIf { it.isNotBlank() } ?: state.takeoverMessage,
            )
            "AGENT" -> state.copy(mode = mode, takeoverReason = null, takeoverMessage = null, ownerNote = note?.takeIf { it.isNotBlank() })
            else -> state.copy(mode = mode)
        }
    }

    /** A takeover request from the agent: the task is PAUSED with a reason. */
    fun applyTakeover(state: LiveTaskState, reason: String?, message: String?, agentName: String?): LiveTaskState {
        if (state.mode == "CLOSED") return state
        return state.copy(
            mode = if (state.mode == "HUMAN") "HUMAN" else "PAUSED",
            takeoverReason = reason?.takeIf { it.isNotBlank() } ?: state.takeoverReason,
            takeoverMessage = message?.takeIf { it.isNotBlank() } ?: state.takeoverMessage,
            agentName = agentName?.takeIf { it.isNotBlank() } ?: state.agentName,
        )
    }

    fun applyPage(state: LiveTaskState, url: String?, title: String?): LiveTaskState {
        val newUrl = url?.takeIf { it.isNotBlank() }
        return state.copy(
            url = newUrl ?: state.url,
            title = title?.takeIf { it.isNotBlank() } ?: state.title,
            // A real page means the task is past approval and start-up.
            pending = if (newUrl != null) false else state.pending,
            starting = if (newUrl != null) false else state.starting,
        )
    }

    /** `browser.task op:open`: the owner approved and the page is being opened. */
    fun applyApproved(state: LiveTaskState): LiveTaskState =
        if (state.mode == "CLOSED") state else state.copy(pending = false, starting = state.url == null)

    /**
     * `browser.task op:close`. A close while the request was still pending means it was
     * declined or its ask expired; otherwise keep the reason the mode frame gave.
     */
    fun applyClose(state: LiveTaskState): LiveTaskState = when {
        state.mode == "CLOSED" -> state
        state.pending -> state.copy(mode = "CLOSED", closeReason = DECLINED, pending = false, starting = false, loadProgress = null)
        else -> state.copy(mode = "CLOSED", starting = false, loadProgress = null)
    }

    /** WebView load progress; 100 (done) or anything out of range clears the bar. */
    fun applyProgress(state: LiveTaskState, progress: Int): LiveTaskState {
        val next = progress.takeIf { it in 0..99 }
        return if (next == state.loadProgress) state else state.copy(loadProgress = next)
    }

    /** Synthetic close reason for a request that never started. */
    const val DECLINED = "declined"

    /** Chat card status (`needs_you` · `owner` · `active` · `closed`) mapped onto the mode. */
    fun modeForCardStatus(status: String?): String? = when (status) {
        "needs_you" -> "PAUSED"
        "owner" -> "HUMAN"
        "active", "waiting" -> "AGENT"
        "closed" -> "CLOSED"
        else -> null
    }
}

/**
 * Process-wide registry inside `:browser`: the running [WebViewExecutor] (set by
 * [BrowserHostService]) and one observable [LiveTaskState] per task, fed by the
 * WebView clients, `task_mode` messages from the supervisor and the live view's
 * own bridge connection.
 */
object BrowserLiveStore {
    @Volatile var executor: WebViewExecutor? = null

    private val states = ConcurrentHashMap<String, MutableStateFlow<LiveTaskState>>()

    fun flow(taskId: String): StateFlow<LiveTaskState> =
        states.getOrPut(taskId) { MutableStateFlow(LiveTaskState(taskId)) }.asStateFlow()

    fun current(taskId: String): LiveTaskState = flow(taskId).value

    fun update(taskId: String, transform: (LiveTaskState) -> LiveTaskState) {
        val flow = states.getOrPut(taskId) { MutableStateFlow(LiveTaskState(taskId)) }
        while (true) {
            val prev = flow.value
            val next = transform(prev)
            if (flow.compareAndSet(prev, next)) return
        }
    }

    fun remove(taskId: String) {
        states.remove(taskId)
    }
}
