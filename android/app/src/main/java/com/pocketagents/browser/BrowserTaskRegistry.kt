package com.pocketagents.browser

import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap

/** Pure-Kotlin task registry for supervisor-side scope enforcement. */
class BrowserTaskRegistry(
    private val now: () -> Long = { System.currentTimeMillis() },
) {
    private val tasks = ConcurrentHashMap<String, BrowserTaskScope>()

    private fun jsonArrayToStringList(array: JSONArray?): List<String> {
        if (array == null) return emptyList()
        val list = mutableListOf<String>()
        for (i in 0 until array.length()) {
            val s = array.optString(i)
            if (s.isNotBlank()) list.add(s)
        }
        return list
    }

    private fun jsonArrayToStringSet(array: JSONArray?): Set<String> {
        if (array == null) return emptySet()
        val set = mutableSetOf<String>()
        for (i in 0 until array.length()) {
            val s = array.optString(i)
            if (s.isNotBlank()) set.add(s)
        }
        return set
    }

    enum class BrowserMode { AGENT, HUMAN, PAUSED, CLOSED }

    data class BrowserTaskScope(
        val taskId: String,
        val domains: List<String>,
        val expiresAt: Long,
        val approvalId: String,
        var active: Boolean,
        val httpHosts: Set<String>,
        var lastUrl: String? = null,
        var mode: BrowserMode = BrowserMode.AGENT,
    )

    fun apply(frame: JSONObject) {
        val taskId = frame.optString("taskId", "")
        val op = frame.optString("op", "")
        when (op) {
            "open" -> {
                val scope = BrowserTaskScope(
                    taskId = taskId,
                    domains = jsonArrayToStringList(frame.optJSONArray("domains")),
                    expiresAt = frame.optLong("expiresAt", 0),
                    approvalId = frame.optString("approvalId", ""),
                    active = frame.optString("status", "") == "active",
                    httpHosts = jsonArrayToStringSet(frame.optJSONArray("httpHosts")),
                    mode = BrowserMode.valueOf(frame.optString("mode", "AGENT")),
                )
                tasks[taskId] = scope
            }
            "update" -> {
                tasks[taskId]?.let { existing ->
                    val newDomains = jsonArrayToStringList(frame.optJSONArray("domains"))
                    val newExpiresAt = frame.optLong("expiresAt", existing.expiresAt)
                    val newActive = frame.optString("status", "") == "active"
                    val newHttpHosts = jsonArrayToStringSet(frame.optJSONArray("httpHosts"))
                    val newMode = BrowserMode.valueOf(frame.optString("mode", existing.mode.name))
                    tasks[taskId] = existing.copy(
                        domains = newDomains,
                        expiresAt = newExpiresAt,
                        active = newActive,
                        httpHosts = newHttpHosts,
                        mode = newMode,
                    )
                }
            }
            "close" -> {
                tasks.remove(taskId)
            }
        }
    }

    fun applyMode(frame: JSONObject) {
        val taskId = frame.optString("taskId", "")
        val modeStr = frame.optString("mode", "")
        val reason = frame.optString("reason", "")
        val note = frame.optString("note", "")
        val at = frame.optLong("at", now())

        tasks[taskId]?.let { task ->
            val newMode = try {
                BrowserMode.valueOf(modeStr)
            } catch (e: IllegalArgumentException) {
                return
            }
            // Validate transition
            if (isValidTransition(task.mode, newMode, reason)) {
                tasks[taskId] = task.copy(mode = newMode)
            }
        }
    }

    private fun isValidTransition(from: BrowserMode, to: BrowserMode, reason: String): Boolean {
        return when (from) {
            BrowserMode.AGENT -> when {
                to == BrowserMode.HUMAN && reason == "owner" -> true
                to == BrowserMode.PAUSED && (reason == "auth_wall" || reason == "agent_request") -> true
                to == BrowserMode.CLOSED && (reason == "task_expiry" || reason == "owner_stop" || reason == "browser_close" || reason == "stop") -> true
                else -> false
            }
            BrowserMode.PAUSED -> when {
                to == BrowserMode.HUMAN && reason == "owner" -> true
                to == BrowserMode.CLOSED && (reason == "timeout" || reason == "owner_stop" || reason == "stop") -> true
                to == BrowserMode.AGENT && reason == "hand_back" -> true
                else -> false
            }
            BrowserMode.HUMAN -> when {
                to == BrowserMode.AGENT && reason == "hand_back" -> true
                to == BrowserMode.CLOSED && (reason == "timeout" || reason == "owner_stop" || reason == "idle" || reason == "stop") -> true
                else -> false
            }
            BrowserMode.CLOSED -> false
        }
    }

    /**
     * Checks if an action is allowed for the current task.
     * Returns null if allowed, otherwise the error code string.
     */
    fun check(action: BrowserAction, currentUrl: String?): String? {
        val taskId = action.taskId ?: return "TASK_NOT_FOUND"
        val task = tasks[taskId] ?: return "TASK_NOT_FOUND"
        if (!task.active) return "TASK_CLOSED"
        if (task.expiresAt > 0 && now() > task.expiresAt) return "TASK_EXPIRED"

        // Mode checks: HUMAN and PAUSED block agent actions
        if (task.mode != BrowserMode.AGENT) {
            return "TAKEOVER_ACTIVE"
        }

        // Side-effecting actions require the task's approvalId
        val isSideEffecting = action.action in setOf("open", "navigate", "act", "tab")
        if (isSideEffecting && action.approvalId != task.approvalId) {
            return "APPROVAL_REQUIRED"
        }

        // open/navigate/new-tab URL host must be in task domains
        val url = action.url
        if (url != null && (action.action == "open" || action.action == "navigate" || action.action == "tab")) {
            val host = extractHost(url)
            if (host != null && !hostMatchesDomains(host, task.domains)) {
                return "OUT_OF_SCOPE"
            }
        }

        // act while currentUrl host not in domains
        if (action.action == "act") {
            val host = currentUrl?.let { extractHost(it) }
            if (host != null && !hostMatchesDomains(host, task.domains)) {
                return "OUT_OF_SCOPE"
            }
        }

        return null
    }

    fun getTask(taskId: String): BrowserTaskScope? = tasks[taskId]

    fun getAllTasks(): List<BrowserTaskScope> = tasks.values.toList()

    fun updateLastUrl(taskId: String, url: String?) {
        tasks[taskId]?.let { tasks[taskId] = it.copy(lastUrl = url) }
    }

    private fun extractHost(url: String): String? {
        return try {
            java.net.URI(url.trim()).host?.lowercase()
        } catch (_: Exception) {
            null
        }
    }

    private fun hostMatchesDomains(host: String, domains: List<String>): Boolean {
        val h = host.lowercase()
        for (d in domains) {
            val domain = d.lowercase()
            if (h == domain || h.endsWith("." + domain)) return true
        }
        return false
    }

    private fun JSONArray.toList(): List<String> {
        val list = mutableListOf<String>()
        for (i in 0 until length()) {
            val s = optString(i)
            if (s.isNotBlank()) list.add(s)
        }
        return list
    }

    private fun JSONArray.toSet(): Set<String> {
        val set = mutableSetOf<String>()
        for (i in 0 until length()) {
            val s = optString(i)
            if (s.isNotBlank()) set.add(s)
        }
        return set
    }
}