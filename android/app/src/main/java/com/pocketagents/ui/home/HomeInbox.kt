package com.pocketagents.ui.home

import com.pocketagents.R
import com.pocketagents.ui.AgentItem
import org.json.JSONArray
import org.json.JSONObject

/** One finished (or running) scheduled run shown under Home › Results (runtime `schedule.runs`). */
data class RunResult(
    val id: String,
    val scheduleId: String,
    val sessionId: String?,
    val agentId: String,
    val title: String?,
    val status: String,
    val summary: String?,
    val at: Long,
)

/** A way to start: opens [agentId]'s chat with [draft] in the composer. Nothing is sent until Send. */
data class Starter(val icon: Int, val title: String, val agentId: String, val agentName: String, val draft: String)

/** Home as an inbox (R5): results, starters. Pure and unit-tested. */
object HomeInbox {
    /** Parses `schedule.runs` rows; [titles] maps schedule ids to their titles from `schedule.sync`. */
    fun parseRuns(runs: JSONArray?, titles: Map<String, String>): List<RunResult> =
        (0 until (runs?.length() ?: 0)).mapNotNull { i ->
            val o = runs?.optJSONObject(i) ?: return@mapNotNull null
            val id = o.optString("id").ifBlank { return@mapNotNull null }
            val scheduleId = o.optString("scheduleId")
            RunResult(
                id = id,
                scheduleId = scheduleId,
                sessionId = o.optString("sessionId").takeIf { it.isNotBlank() && it != "null" },
                agentId = o.optString("agentId"),
                title = titles[scheduleId]?.takeIf { it.isNotBlank() },
                status = o.optString("status"),
                summary = o.optString("summary").takeIf { it.isNotBlank() && it != "null" },
                at = o.optLong("finishedAt", 0).takeIf { it > 0 } ?: o.optLong("startedAt", 0),
            )
        }

    /** Schedule titles from a `schedule.sync` payload. */
    fun scheduleTitles(payload: JSONObject): Map<String, String> {
        val arr = payload.optJSONArray("schedules") ?: return emptyMap()
        return (0 until arr.length()).mapNotNull { i ->
            arr.optJSONObject(i)?.let { o ->
                val id = o.optString("id"); val title = o.optString("title")
                if (id.isNotBlank() && title.isNotBlank() && title != "null") id to title else null
            }
        }.toMap()
    }

    /** Results worth showing: newest first, skipped runs left out (nothing happened). */
    fun shownResults(runs: List<RunResult>, max: Int = 3): List<RunResult> =
        runs.filter { it.status != "skipped" }.sortedByDescending { it.at }.take(max)

    /** One line under a result. */
    fun resultLine(run: RunResult): String = when (run.status) {
        "running" -> "Working on it"
        "failed" -> run.summary ?: "Could not finish"
        "stopped" -> "Stopped"
        "paused" -> "Paused, waiting for you"
        "silent" -> "Nothing to report"
        else -> run.summary ?: "Done"
    }

    private fun has(agent: AgentItem, vararg needles: String): Boolean = needles.any { agent.configJson.contains(it) }

    /**
     * Up to three starters. Tool grants are not in the agent list, so the agent is the built-in one
     * made for the job (Research Scout, Code Reviewer) or one whose config names the tool; an agent
     * without the tool says so and points at Settings (the runtime's connection hint).
     */
    fun starters(agents: List<AgentItem>): List<Starter> {
        val live = agents.filter { it.enabled }
        val web = live.firstOrNull { it.id == "agent-research" } ?: live.firstOrNull { has(it, "web_search", "web-search") }
        val browser = live.firstOrNull { has(it, "browser_open", "\"browser\"") }
        val git = live.firstOrNull { it.id == "agent-reviewer" } ?: live.firstOrNull { has(it, "git_status", "\"git\"") }
        return listOfNotNull(
            web?.let { Starter(R.drawable.ms_travel_explore, "Look something up", it.id, it.name, "Search the web for ") },
            (browser ?: web)?.let { Starter(R.drawable.ms_summarize, "Summarize a page", it.id, it.name, "Summarize this page: ") },
            git?.let { Starter(R.drawable.ms_difference, "Review my changes", it.id, it.name, "Review the changes in this project and list problems by severity.") },
        )
    }
}
