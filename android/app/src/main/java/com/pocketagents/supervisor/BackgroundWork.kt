package com.pocketagents.supervisor

import org.json.JSONObject

/** One running turn as the runtime reports it in `turns.activity` (R4). */
data class RunningTurn(val sessionId: String, val agentId: String, val kind: String, val startedAt: Long, val agentName: String? = null)

/**
 * What the supervisor keeps up while an agent works with nobody watching (R4): a partial wake
 * lock and a foreground `:agent` service. Pure state, no Android types, so it is unit-tested.
 *
 * Work is either a running turn (an owner chat that outlives the app, a scheduled run, a resumed
 * orphan) or an alarm that just woke the phone for due schedules: that hold covers the runtime
 * start and ends when the runtime says nothing is due or a run takes over, at the latest after
 * [ALARM_HOLD_MS].
 */
class BackgroundWork {
    private var alarmHoldUntil = 0L
    private var turns: List<RunningTurn> = emptyList()

    /** An alarm fired for due schedules. */
    fun onAlarmWake(now: Long) {
        alarmHoldUntil = now + ALARM_HOLD_MS
    }

    /** The runtime answered `schedule.dispatch_due`. */
    fun onDispatched(count: Int) {
        if (count == 0) alarmHoldUntil = 0L
    }

    /** The runtime's `turns.activity`. */
    fun onActivity(running: List<RunningTurn>) {
        turns = running
        // A run took over from the alarm hold.
        if (running.isNotEmpty()) alarmHoldUntil = 0L
    }

    /** The runtime went to sleep on purpose: nothing of it runs any more. */
    fun onRuntimeStopped() {
        turns = emptyList()
        alarmHoldUntil = 0L
    }

    fun running(): List<RunningTurn> = turns

    fun busy(now: Long): Boolean = turns.isNotEmpty() || now < alarmHoldUntil

    /** Text of the `:agent` foreground notification. */
    fun label(): String {
        val first = turns.firstOrNull() ?: return "Starting a scheduled run"
        val name = first.agentName ?: "An agent"
        val what = when (first.kind) {
            "schedule" -> "$name is running a job"
            else -> "$name is working"
        }
        return if (turns.size > 1) "$what (+${turns.size - 1} more)" else what
    }

    companion object {
        /** Longest the phone is held awake for an alarm before any run started. */
        const val ALARM_HOLD_MS: Long = 3L * 60 * 1000
        /** Safety bound of one wake-lock acquire; renewed while work continues. */
        const val WAKE_LOCK_TIMEOUT_MS: Long = 30L * 60 * 1000

        fun parseActivity(payload: JSONObject): List<RunningTurn> {
            val arr = payload.optJSONArray("turns") ?: return emptyList()
            return (0 until arr.length()).mapNotNull { i ->
                val o = arr.optJSONObject(i) ?: return@mapNotNull null
                val sessionId = o.optString("sessionId").takeIf { it.isNotBlank() } ?: return@mapNotNull null
                RunningTurn(
                    sessionId, o.optString("agentId"), o.optString("kind", "chat"), o.optLong("startedAt", 0L),
                    o.optString("agentName").takeIf { it.isNotBlank() && it != "null" },
                )
            }
        }
    }
}

/**
 * Where the owner is in the app, published by the UI process (it is not the supervisor's
 * process, so `ForegroundUiState` there is not visible here).
 */
data class UiPresence(
    val resumed: Boolean = false,
    /** `chat`, `asks` or another destination name; null when unknown. */
    val destination: String? = null,
    val agentId: String? = null,
    val sessionId: String? = null,
) {
    private fun showsChat(sessionId: String?): Boolean =
        resumed && destination == "chat" && sessionId != null && sessionId == this.sessionId

    /** "Agent replied": not while the owner is reading that chat. */
    fun shouldNotifyReply(sessionId: String?): Boolean = !showsChat(sessionId)

    /** Approvals: not while the owner looks at Asks or at the asking chat. */
    fun shouldNotifyApproval(agentId: String?, sessionId: String?): Boolean {
        if (!resumed) return true
        if (destination == "asks") return false
        if (destination == "chat" && agentId != null && agentId == this.agentId) {
            if (sessionId == null || this.sessionId == null || sessionId == this.sessionId) return false
        }
        return true
    }
}

/** Copy and target of an "Agent replied" notification, or null when none is due. */
data class ReplyNotice(
    val id: Int,
    val title: String,
    val text: String,
    val deepLink: String,
)

object ReplyNotices {
    /**
     * From a `turn.finished` payload. A stopped turn (the owner pressed Stop) and a run that
     * finished silently produce nothing.
     */
    fun from(payload: JSONObject, presence: UiPresence): ReplyNotice? {
        if (!payload.optBoolean("notify", false)) return null
        val status = payload.optString("status")
        if (status == "stopped") return null
        val sessionId = payload.optString("sessionId").takeIf { it.isNotBlank() } ?: return null
        val agentId = payload.optString("agentId").takeIf { it.isNotBlank() } ?: return null
        if (!presence.shouldNotifyReply(sessionId)) return null
        val agentName = payload.optString("agentName").takeIf { it.isNotBlank() && it != "null" } ?: "Your agent"
        val schedule = payload.optString("scheduleTitle").takeIf { it.isNotBlank() && it != "null" }
        val scheduled = payload.optString("kind") == "schedule"
        val title = when {
            status == "failed" && scheduled -> "${schedule ?: agentName}: run failed"
            status == "failed" -> "$agentName couldn't finish"
            status == "paused" -> "$agentName paused"
            scheduled -> schedule ?: "$agentName replied"
            else -> "$agentName replied"
        }
        val preview = payload.optString("preview").takeIf { it.isNotBlank() && it != "null" }
        val text = preview ?: if (status == "paused") "Open the chat to continue." else "Open the chat to read it."
        return ReplyNotice(
            id = notificationId(sessionId),
            title = title,
            text = text,
            deepLink = DeepLinks.chat(payload.optString("projectId"), agentId, sessionId),
        )
    }

    /** One notification per chat: a newer reply replaces the older one. */
    fun notificationId(sessionId: String): Int = 0x2000_0000 or (sessionId.hashCode() and 0x0FFF_FFFF)
}

/** `pocketagents://` links that notifications open (handled by MainActivity). */
object DeepLinks {
    const val SCHEME = "pocketagents"

    fun chat(projectId: String, agentId: String, sessionId: String): String =
        "$SCHEME://chat?project=${enc(projectId)}&agent=${enc(agentId)}&session=${enc(sessionId)}"

    fun asks(approvalId: String): String = "$SCHEME://asks?approval=${enc(approvalId)}"

    fun schedules(): String = "$SCHEME://schedules"

    /** Quick-task widget: a new chat with the last-used agent. */
    fun newTask(): String = "$SCHEME://task"

    private fun enc(v: String): String = java.net.URLEncoder.encode(v, "UTF-8")
}
