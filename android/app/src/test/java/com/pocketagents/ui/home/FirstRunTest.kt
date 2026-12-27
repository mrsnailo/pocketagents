package com.pocketagents.ui.home

import com.pocketagents.ui.AgentItem
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class FirstRunTest {
    private fun agent(id: String, enabled: Boolean = true, config: String = "{}") = AgentItem(id, id, "", "", config, "ask_first", enabled)

    @Test
    fun `welcome shows once, only before the first message and with agents to offer`() {
        assertTrue(FirstRun.shouldShow(done = false, hasSentBefore = false, agents = listOf(agent("a"))))
        assertFalse(FirstRun.shouldShow(done = true, hasSentBefore = false, agents = listOf(agent("a"))))
        assertFalse(FirstRun.shouldShow(done = false, hasSentBefore = true, agents = listOf(agent("a"))))
        assertFalse(FirstRun.shouldShow(done = false, hasSentBefore = false, agents = emptyList()))
        assertFalse(FirstRun.shouldShow(done = false, hasSentBefore = false, agents = listOf(agent("a", enabled = false))))
    }

    @Test
    fun `suggested first agent is the researcher, else one with web search, else the first on`() {
        assertEquals("agent-research", FirstRun.suggestedAgent(listOf(agent("x"), agent("agent-research")))?.id)
        assertEquals("w", FirstRun.suggestedAgent(listOf(agent("x"), agent("w", config = """{"tools":["web_search"]}""")))?.id)
        assertEquals("y", FirstRun.suggestedAgent(listOf(agent("x", enabled = false), agent("y")))?.id)
    }
}
