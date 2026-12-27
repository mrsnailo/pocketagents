package com.pocketagents.ui

import com.pocketagents.bridge.BridgeClient
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** R1b: the open chat reacts to chats being deleted or archived, and opens a project's chat. */
class ChatSessionsChangedTest {
    private fun model() = ChatViewModel.createForTest(BridgeClient("ws://127.0.0.1:1", "test")).also {
        it.handleIncomingFrame("projects.switched", JSONObject().put("ok", true).put("projectId", "p1"))
    }
    private fun session(id: String, time: Long, agent: String) = JSONObject()
        .put("id", id).put("agentId", agent).put("lastMessageAt", time).put("lastMessage", "preview")
    private fun changed(change: String, vararg ids: String, project: String = "p1") =
        JSONObject().put("projectId", project).put("change", change).put("sessionIds", JSONArray(ids))

    @Test fun `deleting the open chat moves to the agent's latest remaining chat`() {
        val vm = model()
        val agent = vm.uiState.selectedAgentId
        vm.handleIncomingFrame("sessions.listed", JSONObject().put("ok", true).put("projectId", "p1")
            .put("sessions", JSONArray().put(session("new", 500, agent)).put(session("old", 100, agent))))
        assertEquals("new", vm.uiState.sessionId)
        vm.handleIncomingFrame("chat.history", JSONObject().put("sessionId", "new").put("messages", JSONArray()
            .put(JSONObject().put("id", "m").put("role", "assistant").put("content", "hi").put("ts", 1))))
        vm.handleIncomingFrame("sessions.changed", changed("deleted", "new"))
        assertEquals("old", vm.uiState.sessionId)
        assertTrue(vm.uiState.messages.isEmpty())
        assertEquals(listOf("old"), vm.uiState.sessions.map { it.id })
        vm.disconnect()
    }

    @Test fun `archiving the only chat starts a new one, other projects are ignored`() {
        val vm = model()
        val agent = vm.uiState.selectedAgentId
        vm.handleIncomingFrame("sessions.listed", JSONObject().put("ok", true).put("projectId", "p1")
            .put("sessions", JSONArray().put(session("only", 500, agent))))
        vm.handleIncomingFrame("sessions.changed", changed("deleted", "only", project = "p2"))
        assertEquals("only", vm.uiState.sessionId)
        vm.handleIncomingFrame("sessions.changed", changed("renamed", "only"))
        assertEquals("only", vm.uiState.sessionId)
        vm.handleIncomingFrame("sessions.changed", changed("archived", "only"))
        assertNotEquals("only", vm.uiState.sessionId)
        assertTrue(vm.uiState.sessions.isEmpty())
        vm.disconnect()
    }

    @Test fun `the archived list never replaces the chat's own list`() {
        val vm = model()
        val agent = vm.uiState.selectedAgentId
        vm.handleIncomingFrame("sessions.listed", JSONObject().put("ok", true).put("projectId", "p1")
            .put("sessions", JSONArray().put(session("live", 500, agent))))
        vm.handleIncomingFrame("sessions.listed", JSONObject().put("ok", true).put("projectId", "p1").put("archived", true)
            .put("sessions", JSONArray().put(session("gone", 900, agent))))
        assertEquals(listOf("live"), vm.uiState.sessions.map { it.id })
        vm.disconnect()
    }

    @Test fun `opening a chat of another project switches project and keeps that chat`() {
        val vm = model()
        vm.openProjectSession("p2", "agent-x", "target")
        assertEquals("p2", vm.uiState.activeProjectId)
        assertEquals("agent-x", vm.uiState.selectedAgentId)
        assertEquals("target", vm.uiState.sessionId)
        vm.handleIncomingFrame("projects.switched", JSONObject().put("ok", true).put("projectId", "p2"))
        // The agent has a newer chat; the chosen one stays open.
        vm.handleIncomingFrame("sessions.listed", JSONObject().put("ok", true).put("projectId", "p2")
            .put("sessions", JSONArray().put(session("newer", 900, "agent-x"))))
        assertEquals("target", vm.uiState.sessionId)
        assertEquals("agent-x", vm.uiState.selectedAgentId)
        vm.disconnect()
    }
}
