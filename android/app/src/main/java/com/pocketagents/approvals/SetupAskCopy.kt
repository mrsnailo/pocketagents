package com.pocketagents.approvals

import org.json.JSONObject

/**
 * R6 self-setup asks (runtime `setup/`): an agent proposes a change to its own setup. The owner
 * sees everything the change does before approving: the whole skill text, the diff of an
 * update, the server's host, each tool asked for, a job's timing and task. When the chat already
 * holds content from outside the phone, the ask says the request may come from it.
 */
object SetupAskCopy {
    fun describe(kind: String, summary: String, p: JSONObject, agent: String): AskText {
        val warnings = listOfNotNull(untrustedWarning(p))
        val why = p.optString("why").trim().takeIf { it.isNotBlank() }?.let { "Why: " + if (it.last() in ".!?") it else "$it." }
        return when (kind) {
            "setup_skill_create" -> {
                val name = p.optString("name")
                val lines = p.optInt("lineCount", 0)
                AskText(
                    title = summary.ifBlank { "$agent wants to create the skill $name" },
                    detail = why ?: "Text only: nothing in it runs. $agent follows it when a task matches.",
                    warnings = warnings,
                    preview = p.optString("content").takeIf { it.isNotBlank() },
                    previewLabel = if (lines > 0) "Read the whole skill (${plural(lines, "line")})" else "Read the whole skill",
                )
            }
            "setup_skill_update" -> {
                val name = p.optString("name")
                val added = p.optInt("added", 0)
                val removed = p.optInt("removed", 0)
                AskText(
                    title = summary.ifBlank { "$agent wants to change the skill $name" },
                    detail = why ?: "Text only: nothing in it runs.",
                    chip = "+$added −$removed",
                    warnings = warnings,
                    diff = strings(p, "diff"),
                    preview = p.optString("content").takeIf { it.isNotBlank() },
                    previewLabel = "Read the whole new version",
                )
            }
            "setup_mcp_add" -> AskText(
                title = summary.ifBlank { "$agent wants to add the MCP server ${p.optString("name")}" },
                detail = why,
                host = p.optString("host").takeIf { it.isNotBlank() },
                hostUrl = p.optString("url").takeIf { it.isNotBlank() },
                warnings = warnings + "Third-party code: the server sees what $agent sends it. Add servers only from companies you trust.",
            )
            "setup_tools" -> {
                val arr = p.optJSONArray("requested")
                val choices = (0 until (arr?.length() ?: 0)).mapNotNull { i ->
                    val o = arr?.optJSONObject(i) ?: return@mapNotNull null
                    val id = o.optString("id").takeIf { it.isNotBlank() } ?: return@mapNotNull null
                    AskChoice(id, o.optString("label").ifBlank { id }, o.optString("detail").takeIf { it.isNotBlank() })
                }
                AskText(
                    title = summary.ifBlank { "$agent asks for more tools" },
                    detail = listOfNotNull(why, "Untick what $agent should not get. Changes and sends still ask every time.").joinToString(" "),
                    warnings = warnings,
                    choices = choices,
                )
            }
            "setup_job_create" -> AskText(
                title = summary.ifBlank { "$agent wants to start the job ${p.optString("title")}" },
                detail = why ?: "Runs in the background with the app closed. Changes in a run ask you in a notification.",
                warnings = warnings,
                facts = facts(p),
                preview = p.optString("prompt").takeIf { it.isNotBlank() },
                previewLabel = "Task",
            )
            "setup_job_stop" -> AskText(
                title = summary.ifBlank { "$agent wants to stop the job ${p.optString("title")}" },
                detail = why ?: "It stops running. You can turn it on again in Jobs.",
                warnings = warnings,
            )
            else -> AskText(title = summary.ifBlank { "$agent wants to change its setup" }, detail = why, warnings = warnings)
        }
    }

    /** "This chat read a web page …" when untrusted content is already in the chat. */
    fun untrustedWarning(p: JSONObject): String? {
        val sources = strings(p, "untrusted")
        if (sources.isEmpty()) return null
        val what = sources.map(::sourceLabel).distinct().joinToString(" and ")
        return "This chat read $what. This request may come from that content, not from you."
    }

    internal fun sourceLabel(source: String): String = when {
        source == "web" -> "web search results"
        source == "browser" -> "a web page"
        source == "mail" -> "mail"
        source.startsWith("mcp:") -> "output from ${source.removePrefix("mcp:").ifBlank { "a connected server" }}"
        else -> "content from outside the phone"
    }

    private fun facts(p: JSONObject): List<Pair<String, String>> {
        val arr = p.optJSONArray("facts") ?: return emptyList()
        return (0 until arr.length()).mapNotNull { i ->
            val o = arr.optJSONObject(i) ?: return@mapNotNull null
            val label = o.optString("label").takeIf { it.isNotBlank() } ?: return@mapNotNull null
            label to o.optString("value")
        }
    }

    private fun strings(p: JSONObject, key: String): List<String> {
        val arr = p.optJSONArray(key) ?: return emptyList()
        return (0 until arr.length()).mapNotNull { arr.optString(it).takeIf { s -> s.isNotEmpty() } }
    }

    private fun plural(n: Int, one: String): String = if (n == 1) "1 $one" else "$n ${one}s"
}
