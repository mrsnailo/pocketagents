package com.pocketagents.browser

import android.os.Handler
import android.os.Looper
import org.json.JSONObject

/** Per-action outcome delivered back to the runtime over the bridge. */
typealias ResultCallback = (BrowserResult) -> Unit

/** Injects actions into a WebView and parses results. Platform-specific (WebView-backed). */
interface BrowserExecutor {
    fun execute(action: BrowserAction, callback: ResultCallback)
}

/** Fake executor for unit tests; records actions and lets the test drive results. */
class FakeBrowserExecutor : BrowserExecutor {
    val executed = mutableListOf<BrowserAction>()
    var autoResult: BrowserResult? = null
    override fun execute(action: BrowserAction, callback: ResultCallback) {
        executed.add(action)
        callback(autoResult ?: BrowserResult(action.actionId, true, status = "ok"))
    }
}

enum class TunnelState { IDLE, WAITING_BROWSER, RUNNING }

/**
 * Supervisor-side browser tunnel manager (runs in :main).
 *
 * - Queues browser actions received from the runtime.
 * - Side-effecting actions (navigate/click/fill) require owner approval before dispatch.
 * - When the phone is screen-off/locked/backgrounded during a headless run, the task transitions
 *   to `waiting_browser` and the owner is notified rather than failing silently.
 * - Read-only actions (snapshot, wait, screenshot, in-scope navigate) still run when screen is off.
 * - Results are parsed into clean JSON/text; cookies/auth tokens are never exposed to the runtime.
 */
class BrowserTunnelManager(
    private val executor: BrowserExecutor,
    private val onWaitingBrowser: (actionId: String) -> Unit = {},
    private val onResult: (BrowserResult) -> Unit = {},
    private val dispatch: (() -> Unit) -> Unit = { it() },
    /**
     * Live (screenOff, locked) from the system, read before every scheduling decision.
     * The broadcast flags alone can go stale: the screen can turn off and on again without
     * the keyguard ever showing (inside the lock delay, Smart Lock), so no USER_PRESENT
     * arrives and the device would look locked forever, holding every open/act.
     */
    private val deviceState: (() -> Pair<Boolean, Boolean>)? = null,
    /** Timers for the browser-wait bound; without one the bound is checked on the next state change. */
    private val scheduler: DelayScheduler? = null,
    private val clock: () -> Long = System::currentTimeMillis,
    /** Longest an act/open waits for the phone to be on and unlocked before it answers NEEDS_BROWSER. */
    private val browserWaitMs: Long = BROWSER_WAIT_MS,
) {

    private val queue = ArrayDeque<BrowserAction>()
    private val awaitingApproval = mutableSetOf<String>()
    /** When each queued action became ready to run (approved); its deadline counts from then. */
    private val readyAt = HashMap<String, Long>()
    /** Head actions waiting for the browser, with the time they started waiting. */
    private val waitingSince = HashMap<String, Long>()
    private var state = TunnelState.IDLE
    private var screenOff = false
    private var locked = false
    private var backgrounded = false

    fun isIdle() = state == TunnelState.IDLE && queue.isEmpty()

    /** Called by the runtime bridge when a `browser.action` frame arrives. */
    fun submit(action: BrowserAction): BrowserResult {
        // Side-effecting actions require owner approval before dispatch. The runtime
        // ApprovalManager owns that decision and attaches approvalId when it dispatches
        // an approved action, so such actions are released immediately.
        if (isSideEffecting(action) && action.approvalId == null) {
            awaitingApproval.add(action.actionId)
            queue.addLast(action)
            maybeProcess()
            return BrowserResult(action.actionId, false, error = "APPROVAL_REQUIRED", status = "waiting_approval")
        }
        readyAt[action.actionId] = clock()
        queue.addLast(action)
        maybeProcess()
        return BrowserResult(action.actionId, false, status = "waiting_browser", error = "QUEUED")
    }

    /** Approval decision from the owner; releases any queued side-effecting action. */
    fun approve(actionId: String, approved: Boolean) {
        awaitingApproval.remove(actionId)
        if (!approved) {
            readyAt.remove(actionId)
            waitingSince.remove(actionId)
            val removed = queue.removeIf { it.actionId == actionId }
            if (removed) {
                dispatch {
                    onResult.invoke(BrowserResult(actionId, false, error = "REJECTED", status = "error"))
                }
            }
            if (state == TunnelState.WAITING_BROWSER && queue.none { it.actionId in awaitingApproval }) {
                state = TunnelState.IDLE
            }
            maybeProcess()
            return
        }
        // Approved: release the action and reprocess the queue.
        if (queue.any { it.actionId == actionId }) readyAt[actionId] = clock()
        if (state == TunnelState.WAITING_BROWSER) {
            state = TunnelState.IDLE
        }
        maybeProcess()
    }

    private fun refreshDeviceState() {
        val (off, isLocked) = deviceState?.invoke() ?: return
        screenOff = off
        locked = isLocked
        if (!off && !isLocked && !backgrounded && state == TunnelState.WAITING_BROWSER &&
            queue.firstOrNull()?.actionId !in awaitingApproval) {
            state = TunnelState.IDLE
        }
    }

    private fun maybeProcess() {
        refreshDeviceState()
        if (state != TunnelState.IDLE) return
        val action = queue.firstOrNull() ?: return
        if (action.actionId in awaitingApproval) {
            // Waiting for the owner's approval (the runtime shows that ask); not a device wait.
            state = TunnelState.WAITING_BROWSER
            return
        }
        val now = clock()
        val ready = readyAt[action.actionId] ?: now
        if (needsBrowser(action)) {
            val since = waitingSince[action.actionId]
            if (since == null) {
                waitingSince[action.actionId] = now
                scheduler?.schedule(browserWaitBound(action)) { expireBrowserWait(action.actionId) }
                state = TunnelState.WAITING_BROWSER
                dispatch { onWaitingBrowser.invoke(action.actionId) }
                return
            }
            if (now - since < browserWaitBound(action)) {
                state = TunnelState.WAITING_BROWSER
                return
            }
            expireBrowserWait(action.actionId)
            return
        }
        queue.removeFirst()
        waitingSince.remove(action.actionId)
        readyAt.remove(action.actionId)
        val remaining = action.timeoutMs - (now - ready)
        // The runtime has given up on an action this old; running it now would act behind the agent's
        // back (a fill or a submit landing after the agent was told TIMEOUT).
        if (remaining < MIN_RUN_MS) {
            dispatch { onResult.invoke(notRun(action.actionId, "TIMEOUT", "the browser was busy until the action's deadline, so it did not run")) }
            maybeProcess()
            return
        }
        state = TunnelState.RUNNING
        executor.execute(if (remaining < action.timeoutMs) action.copy(timeoutMs = remaining) else action) { result ->
            state = TunnelState.IDLE
            dispatch { onResult.invoke(result) }
            maybeProcess()
        }
    }

    private fun browserWaitBound(action: BrowserAction): Long = minOf(browserWaitMs, action.timeoutMs / 2)

    /** The phone stayed off/locked: answer NEEDS_BROWSER and drop the action so it never runs late. */
    private fun expireBrowserWait(actionId: String) {
        val head = queue.firstOrNull()
        if (head?.actionId != actionId || waitingSince[actionId] == null) return
        queue.removeFirst()
        waitingSince.remove(actionId)
        readyAt.remove(actionId)
        if (state == TunnelState.WAITING_BROWSER) state = TunnelState.IDLE
        dispatch {
            onResult.invoke(notRun(actionId, "NEEDS_BROWSER", "the phone screen is off or locked, so the action did not run"))
        }
        maybeProcess()
    }

    private fun notRun(actionId: String, code: String, detail: String) = BrowserResult(
        actionId, ok = false, error = code,
        resultJson = JSONObject().put("detail", detail).put("ran", "no"),
        status = "error",
    )

    fun setScreenOff(off: Boolean) {
        screenOff = off
        if (!off && !locked && !backgrounded && state == TunnelState.WAITING_BROWSER) {
            state = TunnelState.IDLE
        }
        maybeProcess()
    }
    fun setLocked(locked: Boolean) {
        this.locked = locked
        if (!screenOff && !locked && !backgrounded && state == TunnelState.WAITING_BROWSER) {
            state = TunnelState.IDLE
        }
        maybeProcess()
    }
    fun setBackgrounded(bg: Boolean) {
        backgrounded = bg
        if (!screenOff && !locked && !bg && state == TunnelState.WAITING_BROWSER) {
            state = TunnelState.IDLE
        }
        maybeProcess()
    }

    private fun isSideEffecting(action: BrowserAction): Boolean {
        return when (action.action) {
            "open", "navigate", "act", "eval" -> true
            "snapshot", "screenshot", "wait", "close" -> action.needsApproval
            else -> true
        }
    }

    private fun needsBrowser(action: BrowserAction): Boolean {
        // When screen-off/locked/backgrounded:
        // - snapshot, wait, screenshot, and in-scope navigate still run (best-effort read-only)
        // - act and open return NEEDS_BROWSER
        if (!screenOff && !locked && !backgrounded) return false
        return when (action.action) {
            "act", "open" -> true
            "navigate" -> {
                // In-scope navigate is allowed; out-of-scope would be caught by policy
                false
            }
            else -> false
        }
    }

    /** Parse a raw WebView JS result string into a clean BrowserResult (no credentials). */
    fun parseResult(actionId: String, raw: String?): BrowserResult {
        if (raw.isNullOrBlank()) {
            return BrowserResult(actionId, false, error = "EMPTY_RESULT", status = "error")
        }
        return try {
            val json = JSONObject(raw)
            val rt = json.opt("resultText")
            val err = json.opt("error")
            BrowserResult(
                actionId = actionId,
                ok = json.optBoolean("ok", true),
                resultText = if (rt != null && rt !is org.json.JSONObject && rt !is org.json.JSONArray) rt.toString().takeIf { it.isNotBlank() } else null,
                resultJson = json.opt("resultJson"),
                error = if (err != null && err !is org.json.JSONObject && err !is org.json.JSONArray) err.toString().takeIf { it.isNotBlank() } else null,
                status = json.optString("status", "ok"),
            )
        } catch (_: Exception) {
            // Treat raw text as resultText
            BrowserResult(actionId, true, resultText = raw, status = "ok")
        }
    }

    companion object {
        /** Must stay well under the runtime's act deadline so NEEDS_BROWSER arrives before its TIMEOUT. */
        const val BROWSER_WAIT_MS = 12_000L
        /** Less than this left of an action's deadline: report it instead of starting it. */
        const val MIN_RUN_MS = 3_000L

        private var eventCallback: ((BrowserEvent) -> Unit)? = null

        fun setEventCallback(callback: (BrowserEvent) -> Unit) {
            eventCallback = callback
        }

        fun emitEvent(event: BrowserEvent) {
            eventCallback?.invoke(event)
        }
    }
}

data class BrowserEvent(
    val taskId: String,
    val type: String,
    val url: String? = null,
    val detail: String? = null,
    val at: Long = System.currentTimeMillis(),
    /** Page title for `type == "page"` (design §6.1). */
    val title: String? = null,
)

fun String?.containsAny(keywords: List<String>): Boolean = keywords.any { this?.contains(it, ignoreCase = true) == true }