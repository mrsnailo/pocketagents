package com.pocketagents.ui

import com.pocketagents.R
import org.json.JSONObject
import java.net.URI
import java.util.Locale

/** Browser task identity carried on a browser tool delta (design §3.7). */
data class BrowserRef(
    val taskId: String,
    val domain: String,
    val url: String? = null,
    val title: String? = null,
)

/**
 * One mapper from a tool call to the owner-facing activity sentence (design §4.3,
 * prototype `act`). Running calls read in the present ("Reading …"), finished
 * calls in the past ("Read …"). Arguments arrive as a JSON string; every field is
 * optional, so each lookup is defensive and falls back to a plain sentence.
 */
object ActivitySentences {

    fun isBrowserTool(name: String): Boolean = bare(name).startsWith("browser_")

    fun iconFor(call: ToolCall): Int {
        val tool = bare(call.name)
        return when {
            tool.startsWith("browser_") -> R.drawable.ms_language
            tool == "web_search" -> R.drawable.ms_travel_explore
            tool == "git_push" -> R.drawable.ms_arrow_upward
            tool == "git_pull" || tool == "git_fetch" -> R.drawable.ms_arrow_downward
            tool == "git_merge_session" || tool.startsWith("github_pr") -> R.drawable.ms_merge
            tool.startsWith("git_") -> R.drawable.ms_code
            tool.contains("memory") -> R.drawable.ms_neurology
            tool.startsWith("calendar_") -> R.drawable.ms_calendar_month
            tool.startsWith("mail_") -> R.drawable.ms_mail
            else -> R.drawable.ms_extension
        }
    }

    fun sentence(call: ToolCall): String =
        if (call.status == ToolStatus.ERROR) failed(phrase(call, running = true)) else phrase(call, call.status == ToolStatus.RUNNING)

    /** "Opening news.ycombinator.com" → "Couldn't open news.ycombinator.com". */
    internal fun failed(present: String): String {
        val first = present.substringBefore(' ')
        val rest = present.substringAfter(' ', "")
        val base = FAILED_VERBS[first] ?: return "Failed: ${present.replaceFirstChar { it.lowercase() }}"
        return if (rest.isEmpty()) "Couldn't $base" else "Couldn't $base $rest"
    }

    private val FAILED_VERBS = mapOf(
        "Opening" to "open", "Reading" to "read", "Going" to "go", "Waiting" to "wait",
        "Closing" to "close", "Taking" to "take", "Asking" to "ask", "Searching" to "search",
        "Using" to "use", "Clicking" to "click", "Typing" to "type", "Choosing" to "choose",
        "Selecting" to "select", "Checking" to "check", "Pressing" to "press", "Scrolling" to "scroll",
        "Reviewing" to "review", "Listing" to "list", "Writing" to "write", "Staging" to "stage",
        "Committing" to "commit", "Creating" to "create", "Switching" to "switch to", "Fetching" to "fetch",
        "Pulling" to "pull", "Pushing" to "push", "Merging" to "merge",
    )

    private fun phrase(call: ToolCall, running: Boolean): String {
        val args = argsOf(call)
        val tool = bare(call.name)
        fun pick(present: String, past: String) = if (running) present else past
        return when (tool) {
            "browser_open" -> {
                val domain = domainOf(call, args)
                if (domain != null) pick("Opening $domain", "Opened $domain") else pick("Opening the browser", "Opened the browser")
            }
            "browser_snapshot" -> {
                val subject = titleOf(call) ?: domainOf(call, args)
                if (subject != null) pick("Reading $subject", "Read $subject") else pick("Reading the page", "Read the page")
            }
            "browser_find" -> {
                val query = args?.optString("query").orEmpty().trim()
                if (query.isNotEmpty()) pick("Searching the page for “${query.take(40)}”", "Searched the page for “${query.take(40)}”")
                else pick("Searching the page", "Searched the page")
            }
            "browser_act" -> actSentence(call, args, running)
            "browser_navigate" -> {
                if (args?.optBoolean("back") == true) {
                    pick("Going back", "Went back")
                } else {
                    val target = pathOf(args?.optString("url").orEmpty())
                    if (target != null) pick("Going to $target", "Went to $target") else pick("Going to a page", "Went to a page")
                }
            }
            "browser_wait" -> pick("Waiting for the page", "Waited for the page")
            "browser_close" -> pick("Closing the browser", "Closed the browser")
            "browser_screenshot" -> pick("Taking a screenshot", "Took a screenshot")
            "browser_request_takeover" -> pick("Asking you to take over", "Asked you to take over")
            "web_search" -> pick("Searching the web", "Searched the web")
            "memory_save" -> pick("Saving to memory", "Saved to memory")
            "memory_search" -> pick("Searching memory", "Searched memory")
            else -> if (GitSentences.isGitTool(tool)) GitSentences.phrase(tool, call, args, running) else {
                val human = tool.replace('_', ' ').replace('.', ' ').trim().ifBlank { call.name }
                pick("Using $human", "Used $human")
            }
        }
    }

    /**
     * Muted trailing text: the result summary, else the duration, else a failure word.
     * Raw structured payloads (JSON bodies, `ok: true · taskId: …` headers) never reach
     * the row; they are reduced to a count or an error word, else dropped (§4.3).
     */
    fun trailing(call: ToolCall): String? = when {
        call.status == ToolStatus.ERROR -> resultSummary(call) ?: "Failed"
        else -> resultSummary(call) ?: call.duration
    }

    /** Human summary of [ToolCall.result], or null when it is only raw structure. */
    internal fun resultSummary(call: ToolCall): String? {
        val raw = call.result?.trim()
        if (raw.isNullOrEmpty()) return null
        // Runtime summaries such as `18 RESULTS` and bare codes such as `APPROVAL_DENIED`.
        if (Regex("^\\d+ RESULTS?$").matches(raw)) return raw.lowercase(Locale.ROOT)
        if (Regex("^[A-Z][A-Z0-9_]+$").matches(raw)) return humanCode(raw)
        // `PUSH_REJECTED_NON_FAST_FORWARD: …` style errors read as their code.
        Regex("^([A-Z][A-Z0-9_]{2,}):").find(raw)?.let { return humanCode(it.groupValues[1]) }
        if (!looksStructured(raw)) return raw
        for (text in listOfNotNull(raw, call.detail?.trim())) {
            val json = parseObject(text)
            json?.optString("error")?.takeIf { it.isNotBlank() && it != "null" }?.let { return humanCode(it) }
            val count = json?.let { obj -> RESULT_LISTS.firstNotNullOfOrNull { obj.optJSONArray(it)?.length() } }
                ?: runCatching { org.json.JSONArray(text).length() }.getOrNull()
            if (count != null) return if (count == 1) "1 result" else "$count results"
        }
        return null
    }

    private val RESULT_LISTS = listOf("results", "entries", "items", "stories")

    private fun looksStructured(text: String): Boolean =
        text.startsWith("{") || text.startsWith("[") || text.startsWith("ok: ")

    private fun parseObject(text: String): JSONObject? = if (!text.startsWith("{")) null else try {
        JSONObject(text)
    } catch (_: Exception) {
        null
    }

    /** `APPROVAL_DENIED` → "Approval denied"; free text is clipped. */
    private fun humanCode(code: String): String {
        val bare = Regex("^([A-Z][A-Z0-9_]{2,}):").find(code)?.groupValues?.get(1) ?: code
        return if (Regex("^[A-Z0-9_]+$").matches(bare)) bare.lowercase(Locale.ROOT).replace('_', ' ').replaceFirstChar { it.uppercase() }
        else clip(code)
    }

    /** Browser task id for a call: browser ref, then arguments, then the recorded result. */
    fun taskIdOf(call: ToolCall): String? {
        call.browser?.taskId?.takeIf { it.isNotBlank() }?.let { return it }
        argsOf(call)?.optString("taskId")?.takeIf { it.isNotBlank() }?.let { return it }
        for (text in listOfNotNull(call.detail, call.result)) {
            parseObject(text.trim())?.optString("taskId")?.takeIf { it.isNotBlank() }?.let { return it }
            Regex("""(?:^|[·\s])taskId:\s*([\w-]+)""").find(text.lineSequence().firstOrNull().orEmpty())
                ?.groupValues?.get(1)?.let { return it }
        }
        return null
    }

    /** Domain for the call: browser ref, then args url, then the first allowed domain. */
    fun domainOf(call: ToolCall, args: JSONObject? = argsOf(call)): String? {
        call.browser?.domain?.takeIf { it.isNotBlank() }?.let { return it }
        hostOf(call.browser?.url)?.let { return it }
        hostOf(args?.optString("url"))?.let { return it }
        val domains = args?.optJSONArray("domains")
        if (domains != null && domains.length() > 0) domains.optString(0).takeIf { it.isNotBlank() }?.let { return it }
        return null
    }

    private fun titleOf(call: ToolCall): String? {
        call.browser?.title?.takeIf { it.isNotBlank() }?.let { return it }
        val text = listOfNotNull(call.result, call.detail).joinToString("\n")
        Regex("""(?m)^Title(?: changed)?:\s*(.+)$""").find(text)?.groupValues?.get(1)?.trim()?.takeIf { it.isNotBlank() }?.let { return it }
        // Snapshot text starts with `Page: <title> — <url>`.
        return Regex("""(?m)^Page:\s*(.+?) — https?://\S+$""").find(text)?.groupValues?.get(1)?.trim()?.takeIf { it.isNotBlank() }
    }

    private fun actSentence(call: ToolCall, args: JSONObject?, running: Boolean): String {
        val kind = args?.optString("kind").orEmpty()
        val name = elementName(call, args)
        val quoted = name?.let { "“$it”" }
        val value = args?.optString("value")?.takeIf { it.isNotBlank() }
        fun pick(present: String, past: String) = if (running) present else past
        return when (kind) {
            "fill" -> if (quoted != null) pick("Typing into $quoted", "Typed into $quoted") else pick("Typing into a field", "Typed into a field")
            "select" -> when {
                value != null -> pick("Choosing “$value”", "Chose “$value”")
                quoted != null -> pick("Choosing in $quoted", "Chose in $quoted")
                else -> pick("Choosing an option", "Chose an option")
            }
            "check" -> if (quoted != null) pick("Checking $quoted", "Checked $quoted") else pick("Checking a box", "Checked a box")
            "press" -> if (value != null) pick("Pressing $value", "Pressed $value") else pick("Pressing a key", "Pressed a key")
            "scroll" -> pick("Scrolling the page", "Scrolled the page")
            else -> if (quoted != null) pick("Clicking $quoted", "Clicked $quoted") else pick("Clicking an element", "Clicked an element")
        }
    }

    /** Element name from explicit fields, else the `[ref] role "name"` line in result text. */
    internal fun elementName(call: ToolCall, args: JSONObject?): String? {
        listOf("name", "elementName", "label").forEach { key ->
            args?.optString(key)?.takeIf { it.isNotBlank() }?.let { return clip(it) }
        }
        val ref = args?.optString("ref")?.takeIf { it.isNotBlank() } ?: return null
        val text = listOfNotNull(call.result, call.detail).joinToString("\n")
        val match = Regex("""\[${Regex.escape(ref)}\][^"\n]*"([^"\n]+)"""").find(text)
        return match?.groupValues?.get(1)?.trim()?.takeIf { it.isNotBlank() }?.let(::clip)
    }

    private fun clip(text: String): String = if (text.length > 40) text.take(39).trimEnd() + "…" else text

    fun argsOf(call: ToolCall): JSONObject? {
        val raw = call.argumentsText?.trim().orEmpty()
        if (raw.isEmpty()) return null
        return try {
            JSONObject(raw)
        } catch (_: Exception) {
            null
        }
    }

    private fun hostOf(url: String?): String? {
        if (url.isNullOrBlank()) return null
        return try {
            val withScheme = if (url.contains("://")) url else "https://$url"
            URI(withScheme).host?.removePrefix("www.")?.takeIf { it.isNotBlank() }
        } catch (_: Exception) {
            null
        }
    }

    /** `https://news.ycombinator.com/item?id=1` → `/item?id=1`; a bare root → the host. */
    internal fun pathOf(url: String): String? {
        if (url.isBlank()) return null
        return try {
            val withScheme = if (url.contains("://")) url else "https://$url"
            val uri = URI(withScheme)
            val path = uri.rawPath.orEmpty()
            val query = uri.rawQuery?.let { "?$it" }.orEmpty()
            val tail = path + query
            if (tail.isBlank() || tail == "/") uri.host?.removePrefix("www.") else clip(tail)
        } catch (_: Exception) {
            clip(url)
        }
    }

    internal fun bare(name: String): String = name.substringAfterLast('.').substringAfterLast("__").lowercase(Locale.ROOT)
}

/** One rendered activity entry in an agent message. */
sealed class ActivityItem {
    abstract val key: String

    data class Single(val call: ToolCall, override val key: String) : ActivityItem()

    /** Consecutive browser rows collapsed into "Browsed <domain>" · "N steps". */
    data class BrowsingGroup(val domain: String?, val steps: List<ToolCall>, override val key: String) : ActivityItem() {
        val running: Boolean get() = steps.any { it.status == ToolStatus.RUNNING }
        val failed: Boolean get() = steps.lastOrNull()?.status == ToolStatus.ERROR

        val sentence: String
            get() {
                val where = domain ?: "the web"
                return if (running) "Browsing $where" else "Browsed $where"
            }

        val stepsLabel: String get() = if (steps.size == 1) "1 step" else "${steps.size} steps"
    }
}

object ActivityGrouping {
    /**
     * Browser calls collapse into one "Browsed <domain>" group per site, shown where that
     * site's first step was; other tools stay rows in order. A step without a known domain
     * (e.g. a running call or a bare `browser_close`) joins the site of its task, else the
     * previous browser step's site. A site with a single step stays a plain row.
     */
    fun group(calls: List<ToolCall>): List<ActivityItem> {
        val browserIdx = calls.indices.filter { ActivitySentences.isBrowserTool(calls[it].name) }
        val byTask = mutableMapOf<String, String>()
        browserIdx.forEach { i ->
            val domain = ActivitySentences.domainOf(calls[i]) ?: return@forEach
            ActivitySentences.taskIdOf(calls[i])?.let { byTask.putIfAbsent(it, domain) }
        }
        val site = arrayOfNulls<String>(calls.size)
        browserIdx.forEach { i ->
            site[i] = ActivitySentences.domainOf(calls[i]) ?: ActivitySentences.taskIdOf(calls[i])?.let(byTask::get)
        }
        var previous: String? = null
        browserIdx.forEach { i -> if (site[i] == null) site[i] = previous else previous = site[i] }
        val firstKnown = browserIdx.firstNotNullOfOrNull { site[it] }
        browserIdx.forEach { i -> if (site[i] == null) site[i] = firstKnown }
        val buckets = LinkedHashMap<String, MutableList<Int>>()
        browserIdx.forEach { i -> buckets.getOrPut(site[i].orEmpty()) { mutableListOf() }.add(i) }

        val out = mutableListOf<ActivityItem>()
        calls.forEachIndexed { index, call ->
            if (!ActivitySentences.isBrowserTool(call.name)) {
                out += ActivityItem.Single(call, call.callId ?: "call-$index")
                return@forEachIndexed
            }
            val key = site[index].orEmpty()
            val members = buckets.getValue(key)
            if (members.first() != index) return@forEachIndexed
            out += if (members.size >= 2) {
                ActivityItem.BrowsingGroup(key.ifBlank { null }, members.map { calls[it] }, "browse-${call.callId ?: index}")
            } else {
                ActivityItem.Single(call, call.callId ?: "call-$index")
            }
        }
        return out
    }
}

/** The one collapsed line for all of a turn's tool steps: "Read 4 files, searched the web +1 more". */
object TurnSummary {
    fun of(calls: List<ToolCall>): String {
        if (calls.isEmpty()) return ""
        val groups = LinkedHashMap<String, MutableList<ToolCall>>()
        calls.forEach { call ->
            val tool = ActivitySentences.bare(call.name)
            val key = if (tool.startsWith("browser_")) "browser" else tool
            groups.getOrPut(key) { mutableListOf() }.add(call)
        }
        val phrases = groups.map { (key, list) ->
            val n = list.size
            when {
                key == "browser" -> "used the browser"
                key == "git_read_file" && n > 1 -> "read $n files"
                key == "web_search" -> if (n > 1) "searched the web $n times" else "searched the web"
                n > 1 -> ActivitySentences.sentence(list.last()).replaceFirstChar { it.lowercase() } + " ×$n"
                else -> ActivitySentences.sentence(list.single()).replaceFirstChar { it.lowercase() }
            }
        }
        val head = phrases.take(2).joinToString(", ").replaceFirstChar { it.uppercase() }
        return if (phrases.size > 2) "$head +${phrases.size - 2} more" else head
    }
}

/** Working-line content for the current turn (design §4.3). */
data class WorkingLine(
    val waitingApproval: Boolean,
    val step: String?,
    val stepCount: Int,
    /** The agent asked the owner to act in the browser (`chat.status waiting_owner`, §6.3). */
    val waitingOwner: Boolean = false,
) {
    val waitingForOwner: Boolean get() = waitingApproval || waitingOwner

    fun text(agentName: String): String = when {
        waitingOwner -> "Waiting for you in the browser"
        waitingApproval -> "Waiting for your approval"
        else -> "$agentName is working"
    }

    val stepsLabel: String? get() = when (stepCount) {
        0 -> null
        1 -> "1 step"
        else -> "$stepCount steps"
    }

    companion object {
        /** Latest running tool of the turn's agent message, else the latest finished one. */
        fun from(chatStatus: String?, waitingCard: Boolean, latestAgentMessage: ChatMessage?): WorkingLine {
            val calls = latestAgentMessage?.toolCalls.orEmpty()
            val current = calls.lastOrNull { it.status == ToolStatus.RUNNING }
            return WorkingLine(
                waitingApproval = chatStatus == "waiting_approval" || (waitingCard && chatStatus != "waiting_owner"),
                waitingOwner = chatStatus == "waiting_owner",
                step = current?.let { ActivitySentences.sentence(it) },
                stepCount = calls.size,
            )
        }
    }
}
