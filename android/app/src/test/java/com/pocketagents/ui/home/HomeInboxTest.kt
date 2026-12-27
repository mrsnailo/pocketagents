package com.pocketagents.ui.home

import com.pocketagents.ui.AgentItem
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class HomeInboxTest {
    private fun agent(id: String, config: String, enabled: Boolean = true) =
        AgentItem(id, id.uppercase(), "", "", config, "ask", enabled)

    @Test
    fun `runs parse with schedule titles and skipped runs stay out`() {
        val runs = JSONArray()
            .put(JSONObject().put("id", "r1").put("scheduleId", "s1").put("sessionId", "c1").put("agentId", "a")
                .put("status", "completed").put("summary", "Two meetings today").put("startedAt", 10).put("finishedAt", 20))
            .put(JSONObject().put("id", "r2").put("scheduleId", "s2").put("sessionId", JSONObject.NULL).put("agentId", "a")
                .put("status", "skipped").put("summary", JSONObject.NULL).put("startedAt", 30))
            .put(JSONObject().put("id", "r3").put("scheduleId", "s1").put("agentId", "a").put("status", "failed").put("startedAt", 5))
        val parsed = HomeInbox.parseRuns(runs, mapOf("s1" to "Daily briefing"))
        assertEquals("Daily briefing", parsed[0].title)
        assertNull(parsed[1].sessionId)
        assertNull(parsed[1].title)
        val shown = HomeInbox.shownResults(parsed)
        assertEquals(listOf("r1", "r3"), shown.map { it.id })
        assertEquals("Two meetings today", HomeInbox.resultLine(shown[0]))
        assertEquals("Could not finish", HomeInbox.resultLine(shown[1]))
    }

    @Test
    fun `schedule titles come from schedule sync`() {
        val payload = JSONObject().put("schedules", JSONArray()
            .put(JSONObject().put("id", "s1").put("title", "Daily briefing"))
            .put(JSONObject().put("id", "s2").put("title", JSONObject.NULL)))
        assertEquals(mapOf("s1" to "Daily briefing"), HomeInbox.scheduleTitles(payload))
    }

    @Test
    fun `starters go to the agent made for the job or one with the tool`() {
        assertEquals(listOf("agent-research", "agent-research", "agent-reviewer"),
            HomeInbox.starters(listOf(agent("agent-reviewer", "{}"), agent("agent-research", "{}"))).map { it.agentId })
        assertEquals(emptyList<Starter>(), HomeInbox.starters(listOf(agent("x", "{}"))))
        val list = HomeInbox.starters(listOf(
            agent("off", """{"tools":["web_search","git_status"]}""", enabled = false),
            agent("scout", """{"tools":["web_search"]}"""),
            agent("rev", """{"tools":["git_status"]}"""),
        ))
        assertEquals(listOf("Look something up" to "scout", "Summarize a page" to "scout", "Review my changes" to "rev"),
            list.map { it.title to it.agentId })
    }
}
