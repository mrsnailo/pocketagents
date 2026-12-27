package com.pocketagents.ui

import org.json.JSONObject

/** A turn the runtime paused (`chat.done {status:'paused', stopReason}`, design §4.3). */
data class PausedTurn(
    val messageId: String?,
    val stopReason: String?,
) {
    val copy: String get() = "Paused — ${reasonCopy(stopReason)}"

    companion object {
        fun reasonCopy(stopReason: String?): String = when (stopReason) {
            "stuck" -> "It was repeating the same step"
            "failing" -> "Several steps failed in a row"
            "budget" -> "It reached this turn's token budget"
            "ceiling" -> "It ran for a very long time"
            else -> "It stopped before finishing"
        }

        /** Null unless the terminal frame reports a paused turn. */
        fun fromDone(payload: JSONObject): PausedTurn? {
            if (payload.optString("status") != "paused") return null
            return PausedTurn(
                messageId = payload.optString("messageId").takeIf { it.isNotBlank() },
                stopReason = payload.optString("stopReason").takeIf { it.isNotBlank() },
            )
        }
    }
}

/** Outbound frames for turn control; pure so payloads are unit-testable. */
object TurnFrames {
    /** Continue a paused turn: `chat.send {agentId, sessionId, content:'', continue:true}`. */
    fun continuePayload(agentId: String, sessionId: String): JSONObject = JSONObject()
        .put("agentId", agentId)
        .put("sessionId", sessionId)
        .put("content", "")
        .put("continue", true)

    /**
     * Abort the running turn. The runtime has no stop frame before B7; this is the
     * frame the Android client sends (`chat.cancel {agentId, sessionId}`).
     */
    /** `chat.done` for a turn the owner stopped (stopReason 'stopped' / CHAT_CANCELLED). */
    fun isCancelledDone(payload: JSONObject): Boolean =
        payload.optString("stopReason") == "stopped" ||
            payload.optJSONObject("error")?.optString("code") == "CHAT_CANCELLED"

    fun cancelPayload(agentId: String, sessionId: String): JSONObject = JSONObject()
        .put("agentId", agentId)
        .put("sessionId", sessionId)
}
