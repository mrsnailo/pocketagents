package com.pocketagents.ui

import com.pocketagents.bridge.BridgeClient
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class ChatLayoutStateTest {
    private fun model() = ChatViewModel.createForTest(BridgeClient("ws://127.0.0.1:1", "test"))
    private fun session(id: String, agent: String, time: Long) = JSONObject()
        .put("id", id).put("agentId", agent).put("lastMessageAt", time).put("lastMessage", "$agent preview")
    private fun listed(vararg sessions: JSONObject) = JSONObject().put("ok", true).put("sessions", JSONArray(sessions))

    @Test fun `agent switch isolates history and restores each agent session`() {
        val vm = model()
        vm.handleIncomingFrame("sessions.listed", listed(session("lead", "agent-lead-gen", 100), session("scout", "agent-research", 200)))
        assertEquals("lead", vm.uiState.sessionId)
        vm.handleIncomingFrame("chat.history", JSONObject().put("sessionId", "lead").put("messages", JSONArray()
            .put(JSONObject().put("id", "message").put("role", "assistant").put("content", "Lead only").put("ts", 100))))
        vm.setSelectedAgent("agent-research")
        assertEquals("scout", vm.uiState.sessionId)
        assertTrue(vm.uiState.messages.isEmpty())
        vm.handleIncomingFrame("chat.delta", JSONObject().put("sessionId", "lead").put("messageId", "late").put("delta", "Private lead text"))
        assertTrue(vm.uiState.messages.isEmpty())
        vm.setSelectedAgent("agent-lead-gen")
        assertEquals("lead", vm.uiState.sessionId)
        assertEquals("agent-lead-gen preview", vm.uiState.sessions.first().lastMessage)
        vm.disconnect()
    }

    @Test fun `session catalogue refresh preserves actively selected older session`() {
        val vm = model()
        vm.handleIncomingFrame("sessions.listed", listed(session("older", "agent-lead-gen", 100)))
        vm.handleIncomingFrame("sessions.listed", listed(session("newer", "agent-lead-gen", 500), session("older", "agent-lead-gen", 100)))
        assertEquals("older", vm.uiState.sessionId)
        vm.handleIncomingFrame("sessions.switched", JSONObject().put("ok", true).put("sessionId", "foreign").put("agentId", "agent-research"))
        assertEquals("older", vm.uiState.sessionId)
        vm.disconnect()
    }

    @Test fun `unpin all stays empty after catalogue refresh and sessions are remembered per agent`() {
        val prefs = ChatPrefs.createForTest(null)
        prefs.initializeStarredAgents("project", listOf("a", "b", "c", "d"))
        assertEquals(setOf("a", "b", "c"), prefs.getStarredAgents("project"))
        listOf("a", "b", "c").forEach { prefs.toggleStarredAgent("project", it) }
        prefs.initializeStarredAgents("project", listOf("a", "b", "c"))
        assertTrue(prefs.getStarredAgents("project").isEmpty())
        prefs.setLastSession("project", "session-a", "a")
        prefs.setLastSession("project", "session-b", "b")
        assertEquals("session-a", prefs.getLastSession("project", "a"))
        assertEquals("session-b", prefs.getLastSession("project", "b"))
    }

    @Test fun `typing starts immediately for selected agent and ends on first response`() {
        val vm = model()
        vm.handleIncomingFrame("sessions.listed", listed(session("lead", "agent-lead-gen", 100), session("scout", "agent-research", 200)))
        vm.setSelectedAgent("agent-research")
        vm.onSend("Research this")
        assertTrue(vm.uiState.isAwaitingResponse)
        assertEquals("agent-research", vm.uiState.messages.last().agent)
        vm.onSend("Duplicate click")
        assertEquals(1, vm.uiState.messages.size)
        vm.setSelectedAgent("agent-lead-gen")
        assertFalse(vm.uiState.isAwaitingResponse)
        vm.setSelectedAgent("agent-research")
        assertTrue(vm.uiState.isAwaitingResponse)
        vm.handleIncomingFrame("chat.delta", JSONObject().put("sessionId", "scout").put("messageId", "answer").put("delta", "Here is the result"))
        assertFalse(vm.uiState.isAwaitingResponse)
        assertTrue(vm.uiState.isStreaming)
        vm.handleIncomingFrame("chat.done", JSONObject().put("sessionId", "scout").put("status", "completed"))
        assertFalse(vm.uiState.isStreaming)
        vm.disconnect()
    }

    @Test fun `route failure ends typing shows error and restores content for retry`() {
        val vm = model()
        vm.onSend("Keep this question")
        assertTrue(vm.uiState.isAwaitingResponse)
        vm.handleIncomingFrame("chat.done", JSONObject().put("sessionId", "sess-1").put("status", "failed")
            .put("error", JSONObject().put("message", "No model route is available. Check provider settings and retry.")))
        assertFalse(vm.uiState.isAwaitingResponse)
        assertFalse(vm.uiState.isStreaming)
        assertEquals("Keep this question", vm.uiState.draft)
        assertTrue(vm.uiState.responseError!!.contains("provider settings"))
        assertEquals("ERROR", vm.uiState.lifecycle)
        vm.disconnect()
    }
}
