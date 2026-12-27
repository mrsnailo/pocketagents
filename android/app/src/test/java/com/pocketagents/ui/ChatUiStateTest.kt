package com.pocketagents.ui

import com.pocketagents.approvals.ApprovalRequest
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatUiStateTest {

    private fun approval(expiresAt: Long = System.currentTimeMillis() + 60_000) = ApprovalRequest(
        approvalId = "aid-1",
        taskId = "task-1",
        runId = "run-1",
        kind = "tool_call",
        toolName = "web_search",
        summary = "Search Acme Corp leads",
        payload = JSONObject().put("query", "acme"),
        expiresAt = expiresAt,
        policy = "ask",
        notify = true,
    )

    private fun message(id: String, sender: Sender, text: String) = ChatMessage(
        id = id,
        sender = sender,
        text = text,
        timestamp = "00:24",
    )

    // ---- ChatUiState defaults and derived flags ----

    @Test
    fun `default state has no messages, lead gen agent, no streaming and no approval`() {
        val state = ChatUiState()
        assertTrue(state.messages.isEmpty())
        assertEquals("Lead Gen", state.currentAgent)
        assertFalse(state.isStreaming)
        assertNull(state.pendingApproval)
    }

    @Test
    fun `messages preserve insertion order and sender`() {
        val user = message("m1", Sender.USER, "find leads")
        val agent = message("m2", Sender.AGENT, "searching")
        val state = ChatUiState().copy(messages = listOf(user, agent))

        assertEquals(2, state.messages.size)
        assertEquals(listOf("m1", "m2"), state.messages.map { it.id })
        assertEquals(Sender.USER, state.messages[0].sender)
        assertEquals(Sender.AGENT, state.messages[1].sender)
    }

    @Test
    fun `streaming flag toggles without mutating messages`() {
        val state = ChatUiState().copy(messages = listOf(message("m1", Sender.AGENT, "partial")))
        val streaming = state.copy(isStreaming = true)
        val finished = streaming.copy(isStreaming = false)

        assertFalse(state.isStreaming)
        assertTrue(streaming.isStreaming)
        assertFalse(finished.isStreaming)
        assertEquals(state.messages, streaming.messages)
        assertEquals(state.messages, finished.messages)
    }

    @Test
    fun `agent selection is independent of message history`() {
        val state = ChatUiState().copy(messages = listOf(message("m1", Sender.USER, "hi")))
        val switched = state.copy(currentAgent = "Research")

        assertEquals("Research", switched.currentAgent)
        assertEquals("Lead Gen", state.currentAgent)
        assertEquals(1, switched.messages.size)
    }

    // ---- approval request card state ----

    @Test
    fun `pending approval exposes card fields and blocks none of the message list`() {
        val req = approval()
        val state = ChatUiState().copy(messages = listOf(message("m1", Sender.AGENT, "need approval")), pendingApproval = req)

        val pending = state.pendingApproval
        assertEquals("aid-1", pending?.approvalId)
        assertEquals("tool_call", pending?.kind)
        assertEquals("web_search", pending?.toolName)
        assertEquals("Search Acme Corp leads", pending?.summary)
        assertTrue(pending!!.notify)
        assertTrue(pending.expiresAt > System.currentTimeMillis())
        assertEquals(1, state.messages.size)
    }

    @Test
    fun `approval card can be replaced by a newer request`() {
        val state = ChatUiState().copy(pendingApproval = approval())
        val newer = approval().copy(approvalId = "aid-2", summary = "Send email")
        val replaced = state.copy(pendingApproval = newer)

        assertEquals("aid-2", replaced.pendingApproval?.approvalId)
        assertEquals("Send email", replaced.pendingApproval?.summary)
        assertEquals("aid-1", state.pendingApproval?.approvalId)
    }

    @Test
    fun `deciding an approval clears the card state`() {
        val req = approval()
        val pendingState = ChatUiState().copy(pendingApproval = req)
        val decidedState = pendingState.copy(pendingApproval = null)

        assertFalse(pendingState.pendingApproval == null)
        assertNull(decidedState.pendingApproval)
    }

    @Test
    fun `expired approval is detectable from expiresAt`() {
        val expired = approval(expiresAt = System.currentTimeMillis() - 1)
        val state = ChatUiState().copy(pendingApproval = expired)

        assertTrue(state.pendingApproval!!.expiresAt < System.currentTimeMillis())
    }

    // ---- tool chips ----

    @Test
    fun `tool call starts running without result or duration`() {
        val call = ToolCall(name = "web_search", status = ToolStatus.RUNNING)

        assertEquals(ToolStatus.RUNNING, call.status)
        assertNull(call.duration)
        assertNull(call.result)
    }

    @Test
    fun `tool call transitions from running to done with duration and result`() {
        val running = ToolCall(name = "web_search", status = ToolStatus.RUNNING)
        val done = running.copy(status = ToolStatus.DONE, duration = "1.2s", result = "12 leads")

        assertEquals(ToolStatus.RUNNING, running.status)
        assertNull(running.result)
        assertEquals(ToolStatus.DONE, done.status)
        assertEquals("1.2s", done.duration)
        assertEquals("12 leads", done.result)
        assertEquals(running.name, done.name)
    }

    @Test
    fun `message tool calls are retained when message is copied`() {
        val running = ToolCall(name = "web_search", status = ToolStatus.RUNNING)
        val msg = message("m1", Sender.AGENT, "working").copy(toolCalls = listOf(running))
        val updated = msg.copy(toolCalls = listOf(running.copy(status = ToolStatus.DONE, duration = "0.8s")))

        assertEquals(1, msg.toolCalls.size)
        assertEquals(ToolStatus.RUNNING, msg.toolCalls[0].status)
        assertEquals(ToolStatus.DONE, updated.toolCalls[0].status)
        assertEquals("0.8s", updated.toolCalls[0].duration)
        assertEquals(msg.id, updated.id)
        assertEquals(msg.text, updated.text)
    }

    @Test
    fun `multiple tool chips keep their own statuses`() {
        val search = ToolCall(name = "web_search", status = ToolStatus.DONE, duration = "1.0s")
        val send = ToolCall(name = "send_email", status = ToolStatus.RUNNING)
        val state = ChatUiState().copy(
            messages = listOf(message("m1", Sender.AGENT, "tools").copy(toolCalls = listOf(search, send))),
            isStreaming = true,
        )

        val calls = state.messages.single().toolCalls
        assertEquals(listOf("web_search", "send_email"), calls.map { it.name })
        assertEquals(ToolStatus.DONE, calls[0].status)
        assertEquals(ToolStatus.RUNNING, calls[1].status)
        assertTrue(state.isStreaming)
        assertSame(ToolStatus.DONE, calls[0].status)
    }

    // ---- streaming throughput (~30 updates/s) ----

    @Test
    fun `rapid streaming message appends do not drop messages`() {
        val updateCount = 30
        var state = ChatUiState().copy(isStreaming = true)
        val start = System.currentTimeMillis()
        repeat(updateCount) { i ->
            state = state.copy(messages = state.messages + listOf(message("m$i", Sender.AGENT, "partial $i")))
        }
        val elapsedMs = System.currentTimeMillis() - start

        assertEquals(updateCount, state.messages.size)
        assertEquals(updateCount, state.messages.count { it.sender == Sender.AGENT })
        assertTrue(state.messages.last().id == "m${updateCount - 1}")
        assertTrue("30 updates should complete well under 5s ($elapsedMs ms)", elapsedMs < 5000)
    }
}
