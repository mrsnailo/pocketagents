package com.pocketagents.approvals

import org.json.JSONObject

/**
 * Owner-facing copy for an ask: a sentence, an optional detail line, a chip and, for git
 * asks, short monospace lines (commit subjects) the owner reviews before deciding.
 */
data class AskText(
    val title: String,
    val detail: String? = null,
    val chip: String? = null,
    val lines: List<String> = emptyList(),
    /** R6: shown in red above everything else (untrusted content, third-party code). */
    val warnings: List<String> = emptyList(),
    /** R6: what the owner reviews in full (a skill's text, a job's task), behind [previewLabel]. */
    val preview: String? = null,
    val previewLabel: String? = null,
    /** R6: a skill update's diff, lines starting with "+ ", "- " or "  ". */
    val diff: List<String> = emptyList(),
    /** R6: the host an MCP server lives at, shown large, and its full address under it. */
    val host: String? = null,
    val hostUrl: String? = null,
    /** R6: label → value lines (a job's mode, stop condition, notifications). */
    val facts: List<Pair<String, String>> = emptyList(),
    /** R6: tools the owner ticks before approving (`setup_tools`). */
    val choices: List<AskChoice> = emptyList(),
)

/** One tool an agent asked for; the owner unticks what it should not get. */
data class AskChoice(val id: String, val label: String, val detail: String? = null)

/**
 * Human copy for asks (design §6.4.3): "Research Scout wants to browse
 * news.ycombinator.com" with the goal and "15 min", instead of raw kind labels
 * like `browser_task`. Shared by the chat card, Asks tab and notification.
 */
object AskCopy {
    private val RAW_KINDS = setOf("browser_task", "browser_scope", "browser_commit", "browser_action")

    /** Git/GitHub asks (runtime git/approvals.ts); their copy comes from the payload. */
    val GIT_KINDS = setOf(
        "git_push", "git_merge", "github_pr", "git_sync",
        "git_write_file", "git_add", "git_commit", "git_branch_create", "git_checkout", "git_remote"
    )
    private const val MAX_LINES = 5

    fun isGitAsk(kind: String?): Boolean = kind in GIT_KINDS

    /** R6 self-setup asks: an agent changing its own setup. Never "always allow". */
    fun isSetupAsk(kind: String?): Boolean = kind?.startsWith("setup_") == true

    fun agentLabel(agentName: String?, payload: JSONObject?): String =
        agentName?.takeIf { it.isNotBlank() }
            ?: payload?.optString("agentName")?.takeIf { it.isNotBlank() }
            ?: "Your agent"

    fun isBrowserAsk(kind: String?, toolName: String?): Boolean =
        kind in RAW_KINDS || (toolName?.startsWith("browser_") == true)

    /** Secondary label under the title; null hides it (browser kinds, raw ids). */
    fun kindLabel(kind: String?, toolName: String?): String? {
        if (isBrowserAsk(kind, toolName) || isGitAsk(kind) || isSetupAsk(kind)) return null
        val raw = toolName?.takeIf { it.isNotBlank() } ?: return null
        return raw.substringAfterLast('.').substringAfterLast("__").replace('_', ' ')
    }

    /** Runtime summaries in the old "Agent wants to use the browser: …" form are not owner copy. */
    private fun humanSummary(summary: String): String? =
        summary.trim().takeIf { it.isNotBlank() && !it.startsWith("Agent wants") && !it.contains("browser_") }

    fun describe(kind: String?, toolName: String?, summary: String, payload: JSONObject?, agentName: String?, prompt: String? = null): AskText {
        val agent = agentLabel(agentName, payload)
        val p = payload ?: JSONObject()
        return when (kind) {
            "browser_task" -> {
                val minutes = p.optInt("durationMin", 0).takeIf { it > 0 }
                humanSummary(summary)?.let { title ->
                    return AskText(title, prompt?.takeIf { it.isNotBlank() } ?: p.optString("goal").takeIf { it.isNotBlank() }, minutes?.let { "$it min" })
                }
                val sites = domains(p).ifEmpty { listOfNotNull(host(p.optString("url"))) }
                val where = sites.takeIf { it.isNotEmpty() }?.joinToString(", ") ?: "the web"
                AskText(
                    title = "$agent wants to browse $where",
                    detail = p.optString("goal").takeIf { it.isNotBlank() },
                    chip = minutes?.let { "$it min" },
                )
            }
            "browser_scope" -> {
                val target = p.optString("domain").takeIf { it.isNotBlank() } ?: host(p.optString("url")) ?: "another site"
                AskText(title = "$agent wants to go to $target", detail = "This site is outside the ones you allowed for this task.")
            }
            "browser_commit" -> {
                val element = p.optString("elementName").takeIf { it.isNotBlank() }?.let { "“${it.take(60)}”" } ?: "this page"
                val verb = when (p.optString("kind")) {
                    "fill" -> "fill in"
                    "select" -> "choose an option in"
                    "check" -> "tick"
                    "press" -> "press a key on"
                    else -> "click"
                }
                AskText(title = "$agent wants to $verb $element", detail = host(p.optString("url"))?.let { "On $it. This sends or changes something." })
            }
            "git_push" -> {
                val count = p.optInt("commitCount", 0)
                val target = "${p.optString("remote").ifBlank { "origin" }}/${p.optString("branch")}"
                AskText(
                    title = humanSummary(summary) ?: "$agent wants to push ${commits(count)} to $target",
                    detail = listOfNotNull(remoteLabel(p.optString("remoteUrl")), "Never forced").joinToString(" · "),
                    chip = commits(count),
                    lines = commitLines(p, count),
                )
            }
            "git_merge" -> {
                val count = p.optInt("commitCount", 0)
                val base = p.optString("baseBranch").ifBlank { "the default branch" }
                AskText(
                    title = humanSummary(summary) ?: "$agent wants to merge ${commits(count)} into $base",
                    detail = "${p.optString("branch")} → $base in the project checkout",
                    chip = commits(count),
                    lines = commitLines(p, count),
                )
            }
            "github_pr" -> {
                val count = p.optInt("commitCount", 0)
                AskText(
                    title = humanSummary(summary) ?: "$agent wants to open a pull request",
                    detail = "${p.optString("head")} → ${p.optString("base")} on ${p.optString("owner")}/${p.optString("repo")}",
                    chip = if (p.optBoolean("draft", false)) "Draft" else commits(count),
                    lines = commitLines(p, count),
                )
            }
            "git_sync" -> {
                val where = p.optString("remote").ifBlank { "origin" } + (p.optString("host").takeIf { it.isNotBlank() }?.let { " ($it)" } ?: "")
                AskText(
                    title = humanSummary(summary) ?: "$agent wants to fetch and pull from $where",
                    detail = "Covers fetch and fast-forward pulls in this chat for 30 minutes. Nothing is pushed.",
                )
            }
            "git_write_file" -> {
                val path = p.optString("path").ifBlank { "a file" }
                AskText(
                    title = humanSummary(summary) ?: "$agent wants to edit $path",
                    detail = prompt?.takeIf { it.isNotBlank() },
                )
            }
            "git_add" -> {
                val count = p.optInt("fileCount", 0)
                val fileLines = fileLines(p)
                val total = if (count > 0) count else fileLines.size
                AskText(
                    title = humanSummary(summary) ?: "$agent wants to stage ${files(total)}",
                    detail = prompt?.takeIf { it.isNotBlank() },
                    chip = if (total > 0) files(total) else null,
                    lines = fileLines,
                )
            }
            "git_commit" -> {
                val msg = p.optString("message").take(80).ifBlank { "changes" }
                val fileLines = fileLines(p)
                val count = p.optInt("fileCount", fileLines.size)
                AskText(
                    title = humanSummary(summary) ?: "$agent wants to commit “$msg”",
                    detail = prompt?.takeIf { it.isNotBlank() },
                    chip = if (count > 0) files(count) else null,
                    lines = fileLines,
                )
            }
            "git_branch_create" -> {
                val branch = p.optString("branch").ifBlank { "a new branch" }
                AskText(
                    title = humanSummary(summary) ?: "$agent wants to create branch $branch",
                    detail = prompt?.takeIf { it.isNotBlank() },
                )
            }
            "git_checkout" -> {
                val branch = p.optString("branch").ifBlank { "another branch" }
                val discard = p.optBoolean("discardChanges", false)
                val defaultTitle = if (discard) "$agent wants to switch to branch $branch and discard uncommitted changes" else "$agent wants to switch to branch $branch"
                AskText(
                    title = humanSummary(summary) ?: defaultTitle,
                    detail = if (discard) "Discards uncommitted changes to tracked files in your session worktree." else prompt?.takeIf { it.isNotBlank() },
                    chip = if (discard) "Destructive" else null,
                )
            }
            "git_remote" -> {
                val name = p.optString("remote").ifBlank { "origin" }
                val url = p.optString("url")
                val target = remoteLabel(url) ?: url
                val update = p.optString("action") == "update"
                val previous = remoteLabel(p.optString("previousUrl")) ?: p.optString("previousUrl").takeIf { it.isNotBlank() }
                AskText(
                    title = humanSummary(summary) ?: if (update) "$agent wants to point $name at $target" else "$agent wants to add remote $name: $target",
                    detail = (if (update && previous != null) "Was: $previous. " else "New remote. ") +
                        "Later fetch, pull and push in this project use it with your sign-in.",
                )
            }
            else -> if (isSetupAsk(kind)) SetupAskCopy.describe(kind!!, summary, p, agent)
                else AskText(title = summary.ifBlank { "$agent needs your approval" }, detail = prompt?.takeIf { it.isNotBlank() })
        }
    }

    private fun commits(n: Int): String = if (n == 1) "1 commit" else "$n commits"

    private fun files(n: Int): String = if (n == 1) "1 file" else "$n files"

    internal fun fileLines(p: JSONObject): List<String> {
        val arr = p.optJSONArray("files") ?: return emptyList()
        val paths = (0 until arr.length()).mapNotNull { i ->
            arr.optString(i).takeIf { it.isNotBlank() }
        }
        val shown = paths.take(MAX_LINES)
        val rest = paths.size - shown.size
        return if (rest > 0) shown + "and $rest more" else shown
    }

    /** Commit subjects, newest first, capped with an "and N more" line. */
    internal fun commitLines(p: JSONObject, total: Int): List<String> {
        val arr = p.optJSONArray("commits") ?: return emptyList()
        val subjects = (0 until arr.length()).mapNotNull { i ->
            val c = arr.optJSONObject(i) ?: return@mapNotNull null
            val subject = c.optString("subject").ifBlank { return@mapNotNull null }
            val oid = c.optString("oid").take(7)
            if (oid.isNotBlank()) "$oid ${subject.take(72)}" else subject.take(72)
        }
        val shown = subjects.take(MAX_LINES)
        val rest = maxOf(total, subjects.size) - shown.size
        return if (rest > 0) shown + "and $rest more" else shown
    }

    /** `https://github.com/octo/demo.git` → `github.com/octo/demo`. */
    internal fun remoteLabel(url: String?): String? {
        if (url.isNullOrBlank()) return null
        return runCatching {
            val uri = java.net.URI(url)
            val host = uri.host ?: return null
            host + uri.path.orEmpty().removeSuffix(".git").removeSuffix("/")
        }.getOrNull()
    }

    /** Notification title + text. */
    fun notification(kind: String?, toolName: String?, summary: String, payload: JSONObject?, agentName: String?, prompt: String? = null): Pair<String, String> {
        val text = describe(kind, toolName, summary, payload, agentName, prompt)
        return when (kind) {
            "browser_task" -> {
                val title = text.title.replaceFirst(" wants to browse ", " browse ").let { "Let $it?" }
                title to listOfNotNull(text.detail, text.chip).joinToString(" · ").ifBlank { text.title }
            }
            "browser_scope", "browser_commit" -> "${text.title}?" to (text.detail ?: text.title)
            "git_push", "git_merge", "github_pr", "git_sync",
            "git_write_file", "git_add", "git_commit", "git_branch_create", "git_checkout", "git_remote" -> {
                val title = prompt?.takeIf { it.isNotBlank() } ?: "${text.title}?"
                title to (text.lines.firstOrNull()?.let { first -> listOfNotNull(text.chip, first).joinToString(" · ") } ?: text.detail ?: text.title)
            }
            else -> if (isSetupAsk(kind)) {
                "${text.title}?" to (text.warnings.firstOrNull() ?: text.host ?: text.detail ?: "Open the app to review it")
            } else {
                val label = kindLabel(kind, toolName)
                (if (label == null) "Approval required" else "Approve $label?") to summary.ifBlank { "An agent needs your approval" }
            }
        }
    }

    private fun domains(p: JSONObject): List<String> {
        val arr = p.optJSONArray("domains") ?: return emptyList()
        return (0 until arr.length()).mapNotNull { arr.optString(it).takeIf { d -> d.isNotBlank() } }
    }

    private fun host(url: String?): String? {
        if (url.isNullOrBlank()) return null
        return runCatching { java.net.URI(if (url.contains("://")) url else "https://$url").host?.removePrefix("www.") }.getOrNull()
    }
}
