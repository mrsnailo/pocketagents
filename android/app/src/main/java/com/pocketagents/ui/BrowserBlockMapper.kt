package com.pocketagents.ui

import com.pocketagents.ui.blocks.Block
import org.json.JSONArray
import org.json.JSONObject

/**
 * Browser card blocks (design §3.7/§4.3): live `chat.delta {blockType:'browser'}`
 * payloads and persisted `blocks_json` entries with `type:'browser'` share one
 * shape `{taskId, domain, url, title, status, mode}` and upsert by taskId.
 */
object BrowserBlockMapper {

    fun parse(json: JSONObject): Block.Browser? {
        val taskId = json.optString("taskId").takeIf { it.isNotBlank() } ?: return null
        val url = json.optString("url").takeIf { it.isNotBlank() && it != "null" }
        val domain = json.optString("domain").takeIf { it.isNotBlank() && it != "null" }
            ?: url?.let { runCatching { java.net.URI(it).host }.getOrNull() }
            ?: ""
        val status = when (val raw = json.optString("status")) {
            "waiting", "closed", "needs_you", "owner" -> raw
            else -> "active"
        }
        return Block.Browser(
            id = "browser-$taskId",
            taskId = taskId,
            domain = domain,
            mode = json.optString("mode").takeIf { it.isNotBlank() && it != "null" } ?: "AGENT",
            title = json.optString("title").takeIf { it.isNotBlank() && it != "null" },
            status = status,
            url = url,
            reason = json.optString("reason").takeIf { it.isNotBlank() && it != "null" },
            message = json.optString("message").takeIf { it.isNotBlank() && it != "null" },
            pages = json.optInt("pages", 0),
        )
    }

    fun parseDelta(delta: String): Block.Browser? = try {
        parse(JSONObject(delta))
    } catch (_: Exception) {
        null
    }

    /** Browser entries from a persisted row's blocks_json, in order. */
    fun fromBlocksJson(blocksJson: String?): List<Block.Browser> {
        if (blocksJson.isNullOrBlank()) return emptyList()
        return try {
            val array = JSONArray(blocksJson)
            (0 until array.length()).mapNotNull { index ->
                array.optJSONObject(index)?.takeIf { it.optString("type") == "browser" }?.let(::parse)
            }
        } catch (_: Exception) {
            emptyList()
        }
    }

    /**
     * Replace the card with the same taskId in place, else append. A later event
     * keeps known fields when it omits them (e.g. a close without a title).
     */
    fun upsert(blocks: List<Block>, incoming: Block.Browser): List<Block> {
        val index = blocks.indexOfFirst { it is Block.Browser && it.taskId == incoming.taskId }
        if (index < 0) return blocks + incoming
        val old = blocks[index] as Block.Browser
        val merged = Block.Browser(
            id = old.id,
            taskId = incoming.taskId,
            domain = incoming.domain.ifBlank { old.domain },
            mode = incoming.mode,
            title = incoming.title ?: old.title,
            status = incoming.status,
            url = incoming.url ?: old.url,
            reason = if (incoming.status == "needs_you") incoming.reason ?: old.reason else incoming.reason,
            message = if (incoming.status == "needs_you") incoming.message ?: old.message else incoming.message,
            pages = if (incoming.pages > 0) incoming.pages else old.pages,
        )
        return blocks.toMutableList().apply { this[index] = merged }
    }
}

/** What the chat card shows for a browser task (design §6.3/§6.4.4). */
data class BrowserCardPresentation(
    val title: String,
    /** host + path of the live page, e.g. "news.ycombinator.com/item?id=1". */
    val location: String?,
    val status: String,
    val action: Action?,
) {
    enum class Action(val label: String) { WATCH("Watch"), TAKE_OVER("Take over"), OPEN("Open") }

    companion object {
        fun of(block: Block.Browser): BrowserCardPresentation {
            val location = locationOf(block.url) ?: block.domain.takeIf { it.isNotBlank() }
            val title = block.title?.takeIf { it.isNotBlank() } ?: block.domain.ifBlank { "Browser" }
            val domain = block.domain.ifBlank { locationOf(block.url)?.substringBefore('/') ?: "the web" }
            return when (block.status) {
                "waiting" -> BrowserCardPresentation(title, location, "Waiting for your approval", null)
                "needs_you" -> BrowserCardPresentation(
                    title, location,
                    com.pocketagents.browser.TakeoverCopy.reasonWord(block.reason)?.let { "Needs you: $it" } ?: "Needs you",
                    Action.TAKE_OVER,
                )
                "owner" -> BrowserCardPresentation(title, location, "You're in control", Action.OPEN)
                "closed" -> BrowserCardPresentation(
                    title, location,
                    if (block.pages > 0) "Visited $domain · ${if (block.pages == 1) "1 page" else "${block.pages} pages"}" else "Visited $domain",
                    null,
                )
                else -> BrowserCardPresentation(title, location, "Agent is browsing", Action.WATCH)
            }
        }

        fun locationOf(url: String?): String? {
            if (url.isNullOrBlank()) return null
            return try {
                val uri = java.net.URI(url)
                val host = uri.host?.removePrefix("www.") ?: return null
                val tail = uri.rawPath.orEmpty() + (uri.rawQuery?.let { "?$it" } ?: "")
                if (tail.isBlank() || tail == "/") host else host + tail
            } catch (_: Exception) {
                null
            }
        }
    }
}
