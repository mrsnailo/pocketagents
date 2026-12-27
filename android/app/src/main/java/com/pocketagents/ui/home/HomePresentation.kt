package com.pocketagents.ui.home

import com.pocketagents.approvals.ApprovalRequest
import com.pocketagents.supervisor.LifecycleState
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

object HomePresentation {
    /**
     * Conversation order, like a messaging app: pinned first, then the newest message first.
     * Agents with no messages yet go last, by name.
     */
    fun conversationOrder(
        agents: List<com.pocketagents.ui.AgentItem>,
        sessions: List<com.pocketagents.ui.SessionItem>,
        pinned: Set<String>,
    ): List<com.pocketagents.ui.AgentItem> {
        val latest = sessions.filter { it.lastMessage.isNotBlank() }
            .groupBy { it.agentId }
            .mapValues { (_, list) -> list.maxOf { it.lastMessageAt } }
        return agents.sortedWith(
            compareByDescending<com.pocketagents.ui.AgentItem> { it.id in pinned }
                .thenByDescending { latest[it.id] ?: Long.MIN_VALUE }
                .thenBy { it.name.lowercase() },
        )
    }


    private val jsonLike = Regex("""^\s*(\{\s*"|\[\s*[{"\]])""")

    /**
     * Inbox preview text for a stored message. Never shows raw JSON (e.g. a tool
     * result such as `{"error":"CANCELLED"}` from an older runtime): a cancelled
     * turn reads "Stopped", other errors "Couldn't finish", a JSON body with a text
     * field shows that text, anything else "Tool activity".
     */
    fun conversationPreview(raw: String): String {
        val text = raw.trim()
        if (!jsonLike.containsMatchIn(text)) return text
        val parsed = runCatching { org.json.JSONTokener(text).nextValue() }.getOrNull()
        val obj = parsed as? org.json.JSONObject
        val error = obj?.opt("error")?.toString() ?: if (parsed == null && text.contains("\"error\"")) text else null
        return when {
            error != null && error.contains("CANCEL", ignoreCase = true) -> "Stopped"
            error != null -> "Couldn't finish"
            obj != null -> listOf("text", "content", "message", "summary")
                .firstNotNullOfOrNull { key -> obj.optString(key).trim().takeIf { it.isNotEmpty() && !jsonLike.containsMatchIn(it) } }
                ?: "Tool activity"
            else -> "Tool activity"
        }
    }

    private val timeFormatter: DateTimeFormatter = DateTimeFormatter.ofPattern("HH:mm", Locale.US)

    /**
     * Detail line for Node card and Node screen.
     * Asleep: "Next wake at HH:MM for <job>" (or "Next wake at HH:MM", or "No wake scheduled")
     * Waking: "Mounting memory and attaching tools"
     * Working: "<job>, step x of y" (or "<job>" / "Working...")
     * Idle: "Last run at HH:MM" (or "Idle")
     * Going to sleep: "Saving state and releasing memory"
     */
    fun detailLineForState(
        state: LifecycleState,
        nextWakeAt: Long? = null,
        scheduleLabel: String? = null,
        lastRunAt: Long? = null,
        currentStep: Int? = null,
        totalSteps: Int? = null,
        nowMillis: Long = System.currentTimeMillis(),
    ): String = when (state) {
        LifecycleState.ASLEEP -> {
            if (nextWakeAt != null) {
                val timeStr = Instant.ofEpochMilli(nextWakeAt).atZone(ZoneId.systemDefault()).format(timeFormatter)
                if (!scheduleLabel.isNullOrBlank()) {
                    "Next wake at $timeStr for $scheduleLabel"
                } else {
                    "Next wake at $timeStr"
                }
            } else {
                "No wake scheduled"
            }
        }
        LifecycleState.WAKING -> "Mounting memory and attaching tools"
        LifecycleState.ACTIVE, LifecycleState.WAITING_APPROVAL -> {
            val label = scheduleLabel?.takeIf { it.isNotBlank() } ?: "Working"
            if (currentStep != null && totalSteps != null && totalSteps > 0) {
                "$label, step $currentStep of $totalSteps"
            } else {
                label
            }
        }
        LifecycleState.IDLE -> {
            if (lastRunAt != null) {
                val timeStr = Instant.ofEpochMilli(lastRunAt).atZone(ZoneId.systemDefault()).format(timeFormatter)
                "Last run at $timeStr"
            } else {
                "Last run completed"
            }
        }
        LifecycleState.SLEEPING -> "Saving state and releasing memory"
    }

    /**
     * Pick the top ask from pending requests.
     * Order: external (EXT) with expiry first (earliest expiry first), then oldest (lowest approvalId or first in list).
     */
    fun selectTopAsk(requests: List<ApprovalRequest>): ApprovalRequest? {
        if (requests.isEmpty()) return null
        return requests.sortedWith(
            compareBy<ApprovalRequest> { req ->
                val isExt = req.kind.lowercase() in listOf("ext", "external")
                val hasExpiry = req.expiresAt > 0
                if (isExt && hasExpiry) 0 else if (isExt) 1 else if (hasExpiry) 2 else 3
            }.thenBy { req ->
                if (req.expiresAt > 0) req.expiresAt else Long.MAX_VALUE
            }
        ).firstOrNull()
    }

    /**
     * Check if an ask is destructive (requires "Review in Asks").
     */
    fun isDestructive(request: ApprovalRequest): Boolean {
        val kind = request.kind.lowercase()
        val riskTier = listOf("riskTier", "risk_tier", "risk").firstNotNullOfOrNull { key ->
            request.payload.takeIf { it.has(key) }?.optString(key)?.lowercase()?.takeIf { it.isNotBlank() }
        }
        return kind == "destructive" || kind == "del" || riskTier == "destructive" || riskTier == "del"
    }
}
