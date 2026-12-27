package com.pocketagents.ui

import org.json.JSONObject
import java.util.Locale

/**
 * Maps runtime tool-turn frames/blocks onto the chat chip model
 * (design-system §4.10, layout-v2 §5). The runtime sends the tool activity as a
 * `chat.delta` with `blockType = "tool_call"` whose `delta` is a JSON payload;
 * persisted history carries `tool_result` block records on tool rows. Neither
 * form may reach the UI as raw prose.
 */
object ToolBlockMapper {

    /** `web_search` → `WEB.SEARCH` (prototype tool chip label). */
    fun prettyToolName(raw: String): String {
        val bare = raw.substringAfterLast('.')
        return bare.replace('_', ' ').trim().uppercase(Locale.ROOT).replace(' ', '.')
    }

    /** Seconds with one decimal once past a second; milliseconds below that. */
    fun formatDuration(durationMs: Long?): String? {
        if (durationMs == null || durationMs < 0) return null
        if (durationMs < 1000) return "${durationMs}ms"
        return String.format(Locale.ROOT, "%.1fs", durationMs / 1000.0)
    }

    /** Parse a live `chat.delta` tool-activity payload, or null when malformed. */
    fun parseToolDelta(delta: String): ToolCall? {
        val json = try {
            JSONObject(delta)
        } catch (_: Exception) {
            return null
        }
        val name = json.optString("name")
        if (name.isBlank()) return null
        val callId = json.optString("callId").takeIf { it.isNotBlank() }
        val status = when (json.optString("status")) {
            "running" -> ToolStatus.RUNNING
            "error" -> ToolStatus.ERROR
            else -> ToolStatus.DONE
        }
        val arguments = json.opt("arguments")
        val argumentsText = when (arguments) {
            is JSONObject -> arguments.toString(2)
            null, JSONObject.NULL -> null
            else -> arguments.toString()
        }
        return ToolCall(
            name = name,
            status = status,
            duration = formatDuration(if (json.has("durationMs")) json.optLong("durationMs") else null),
            result = json.optString("result").takeIf { it.isNotBlank() },
            callId = callId,
            detail = json.optString("detail").takeIf { it.isNotBlank() },
            argumentsText = argumentsText,
            serverName = json.optString("serverName").takeIf { it.isNotBlank() },
            browser = json.optJSONObject("browser")?.let(::parseBrowserRef),
        )
    }

    private fun parseBrowserRef(json: JSONObject): BrowserRef? {
        val taskId = json.optString("taskId").takeIf { it.isNotBlank() } ?: return null
        return BrowserRef(
            taskId = taskId,
            domain = json.optString("domain"),
            url = json.optString("url").takeIf { it.isNotBlank() && it != "null" },
            title = json.optString("title").takeIf { it.isNotBlank() && it != "null" },
        )
    }

    /** callId → arguments JSON string from an assistant row's `tool_call` blocks. */
    fun toolCallArguments(blocksJson: String?): Map<String, String> = blocksOf(blocksJson)
        .filter { it.optString("type") == "tool_call" }
        .mapNotNull { block ->
            val id = block.optString("callId").takeIf { it.isNotBlank() } ?: return@mapNotNull null
            val args = when (val raw = block.opt("arguments")) {
                is JSONObject -> raw.toString()
                null, JSONObject.NULL -> return@mapNotNull null
                else -> raw.toString()
            }
            id to args
        }
        .toMap()

    /** Merge a live tool event into an existing chip list by callId. */
    fun mergeToolCall(existing: List<ToolCall>, event: ToolCall): List<ToolCall> {
        val id = event.callId
        if (id == null) return existing + event
        val index = existing.indexOfFirst { it.callId == id }
        if (index < 0) return existing + event
        return existing.toMutableList().apply { this[index] = event }
    }

    /** True when an assistant row's blocks hold tool-call transcript anatomy. */
    fun hasToolCallBlocks(blocksJson: String?): Boolean = blocksOf(blocksJson).any {
        it.optString("type") == "tool_call"
    }

    /**
     * Build the owner-facing chip for a persisted `tool` row. The row content is
     * the bounded result body; the block record carries name/timing/preview.
     */
    fun chipFromToolRow(blocksJson: String?, content: String?): ToolCall? {
        val block = blocksOf(blocksJson).firstOrNull { it.optString("type") == "tool_result" } ?: return null
        val name = block.optString("toolName")
        if (name.isBlank()) return null
        val ok = block.optBoolean("ok", true)
        return ToolCall(
            name = name,
            status = if (ok) ToolStatus.DONE else ToolStatus.ERROR,
            duration = formatDuration(if (block.has("durationMs")) block.optLong("durationMs") else null),
            result = block.optString("preview").takeIf { it.isNotBlank() },
            callId = block.optString("callId").takeIf { it.isNotBlank() },
            detail = content?.take(2_000)?.takeIf { it.isNotBlank() },
        )
    }

    private fun blocksOf(blocksJson: String?): List<JSONObject> {
        if (blocksJson.isNullOrBlank()) return emptyList()
        return try {
            val array = org.json.JSONArray(blocksJson)
            (0 until array.length()).mapNotNull { array.optJSONObject(it) }
        } catch (_: Exception) {
            emptyList()
        }
    }
}
