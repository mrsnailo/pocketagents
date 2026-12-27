package com.pocketagents.browser

import org.json.JSONArray
import org.json.JSONObject
import java.net.URI

/** JSON codecs for `browser.action` / `browser.result` frames and the `:browser` IPC. */
object BrowserFrames {

    fun actionFromJson(json: JSONObject): BrowserAction = BrowserAction(
        actionId = json.optString("actionId", ""),
        action = json.optString("action", ""),
        taskId = json.optNullableString("taskId"),
        url = json.optNullableString("url"),
        ref = json.optNullableString("ref"),
        kind = json.optNullableString("kind"),
        value = json.optNullableString("value"),
        selector = json.optNullableString("selector"),
        snapshotId = json.optNullableString("snapshotId"),
        needsApproval = json.optBoolean("needsApproval", false),
        visible = json.optBoolean("visible", false),
        timeoutMs = json.optLong("timeoutMs", 30_000L).takeIf { it > 0 } ?: 30_000L,
        approvalId = json.optNullableString("approvalId"),
        options = json.optJSONObject("options"),
    )

    fun actionToJson(action: BrowserAction): JSONObject = JSONObject().apply {
        put("actionId", action.actionId)
        put("action", action.action)
        action.taskId?.let { put("taskId", it) }
        action.url?.let { put("url", it) }
        action.ref?.let { put("ref", it) }
        action.kind?.let { put("kind", it) }
        action.value?.let { put("value", it) }
        action.selector?.let { put("selector", it) }
        action.snapshotId?.let { put("snapshotId", it) }
        put("needsApproval", action.needsApproval)
        put("visible", action.visible)
        put("timeoutMs", action.timeoutMs)
        action.approvalId?.let { put("approvalId", it) }
        action.options?.let { put("options", it) }
    }

    fun resultFromJson(json: JSONObject): BrowserResult = BrowserResult(
        actionId = json.optString("actionId", ""),
        ok = json.optBoolean("ok", false),
        resultText = json.optNullableString("resultText"),
        resultJson = json.opt("resultJson")?.takeUnless { it == JSONObject.NULL },
        error = json.optNullableString("error"),
        status = json.optString("status", "error"),
    )

    fun resultToJson(result: BrowserResult): JSONObject = JSONObject().apply {
        put("actionId", result.actionId)
        put("ok", result.ok)
        result.resultText?.let { put("resultText", it) }
        when (val rj = result.resultJson) {
            null -> Unit
            is JSONObject, is JSONArray, is String, is Number, is Boolean -> put("resultJson", rj)
            is Map<*, *> -> put("resultJson", JSONObject(rj))
            else -> put("resultJson", rj.toString())
        }
        result.error?.let { put("error", it) }
        put("status", result.status)
    }

    fun error(actionId: String, code: String, status: String = "error") =
        BrowserResult(actionId, ok = false, error = code, status = status)

    private fun JSONObject.optNullableString(key: String): String? =
        if (has(key) && !isNull(key)) optString(key).takeIf { it.isNotEmpty() } else null
}

fun JSONArray?.toStringList(): List<String> {
    if (this == null) return emptyList()
    val list = mutableListOf<String>()
    for (i in 0 until length()) {
        val s = optString(i)
        if (s.isNotBlank()) list.add(s)
    }
    return list
}

fun JSONArray?.toStringSet(): Set<String> {
    if (this == null) return emptySet()
    val set = mutableSetOf<String>()
    for (i in 0 until length()) {
        val s = optString(i)
        if (s.isNotBlank()) set.add(s)
    }
    return set
}

/**
 * Top-level navigation policy for agent-driven browsing (design §10, owner decision 6):
 * https is allowed; plain http only for hosts the owner opted in; every other scheme
 * (file, content, intent, javascript, data, custom app schemes) is blocked.
 */
object BrowserUrlPolicy {
    sealed class Decision {
        object Allowed : Decision()
        data class Blocked(val code: String) : Decision()
    }

    fun evaluate(url: String?, httpAllowedHosts: Set<String> = emptySet()): Decision {
        if (url.isNullOrBlank()) return Decision.Blocked("URL_REQUIRED")
        if (url == "about:blank") return Decision.Allowed
        val uri = try {
            URI(url.trim())
        } catch (_: Exception) {
            return Decision.Blocked("URL_INVALID")
        }
        val host = uri.host?.lowercase()
        return when (uri.scheme?.lowercase()) {
            "https" -> if (host.isNullOrEmpty()) Decision.Blocked("URL_INVALID") else Decision.Allowed
            "http" -> when {
                host.isNullOrEmpty() -> Decision.Blocked("URL_INVALID")
                host in httpAllowedHosts.map { it.lowercase() } -> Decision.Allowed
                else -> Decision.Blocked("HTTP_BLOCKED")
            }
            else -> Decision.Blocked("SCHEME_BLOCKED")
        }
    }
}