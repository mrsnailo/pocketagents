package com.pocketagents.ui.home

import com.pocketagents.ui.AgentItem
import com.pocketagents.ui.SessionItem
import org.junit.Assert.assertEquals
import org.junit.Test

class ConversationOrderTest {
    private fun agent(id: String, name: String) = AgentItem(id, name, "", "", "{}", "ask_first", true)
    private fun session(agentId: String, at: Long, text: String = "hi") = SessionItem("s-$agentId-$at", agentId, "", 0, at, text)

    @Test
    fun `pinned first, then newest message first, agents without messages last by name`() {
        val agents = listOf(agent("a", "Alpha"), agent("b", "Bravo"), agent("c", "Charlie"), agent("d", "Delta"), agent("e", "Echo"))
        val sessions = listOf(
            session("a", 100), session("b", 300), session("b", 50),
            session("c", 200), session("e", 999, text = ""), // empty session: no message yet
        )
        val order = HomePresentation.conversationOrder(agents, sessions, pinned = setOf("c")).map { it.id }
        assertEquals(listOf("c", "b", "a", "d", "e"), order)
    }
}
