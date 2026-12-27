package com.pocketagents.ui

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class UnansweredTurnTest {
    private fun user(id: String) = ChatMessage(id, Sender.USER, "hi", "18:31")
    private fun agent(id: String, text: String = "") = ChatMessage(id, Sender.AGENT, text, "18:32")

    @Test fun `an empty answer row is hidden and counts as no answer`() {
        assertTrue(isEmptyAnswer(agent("a")))
        assertTrue(endsUnanswered(listOf(user("u"), agent("a"))))
    }

    @Test fun `a stopped turn that left only the owner's message is unanswered`() =
        assertTrue(endsUnanswered(listOf(agent("a0", "earlier"), user("u"))))

    @Test fun `an answered thread is not`() {
        assertFalse(endsUnanswered(listOf(user("u"), agent("a", "done"))))
        assertFalse(endsUnanswered(emptyList()))
    }

    @Test fun `an answer with only activity is not empty`() =
        assertFalse(isEmptyAnswer(agent("a").copy(toolCalls = listOf(ToolCall("web_search", ToolStatus.DONE)))))
}
