package com.pocketagents.ui

import com.pocketagents.bridge.BridgeClient
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatAgentSyncTest {
    @Test fun `waits for the agents list`() =
        assertEquals(ChatAgentSync.NONE, chatAgentSync("a", "b", emptyList()))

    @Test fun `reselects the open chat's agent when the view-model moved off it`() =
        assertEquals(ChatAgentSync.SELECT_NAV_AGENT, chatAgentSync("e2e", "assistant", listOf("assistant", "e2e")))

    @Test fun `leaves the chat when its agent is gone`() =
        assertEquals(ChatAgentSync.LEAVE, chatAgentSync("4068a5ab-cb81", "assistant", listOf("assistant")))

    @Test fun `in step is a no-op`() =
        assertEquals(ChatAgentSync.NONE, chatAgentSync("e2e", "e2e", listOf("assistant", "e2e")))

    @Test fun `unknown agent header never shows a raw id`() {
        assertEquals("Agent", chatAgentFallbackName("4068a5ab-cb81-4048-8ad2-55d5852ab758"))
        assertEquals("Lead gen", chatAgentFallbackName("agent-lead-gen"))
    }

    @Test fun `deleting the open chat of a second agent stays with that agent`() {
        val vm = ChatViewModel.createForTest(BridgeClient("ws://127.0.0.1:1", "test"))
        vm.handleIncomingFrame("projects.switched", JSONObject().put("ok", true).put("projectId", "p1"))
        vm.setSelectedAgent("e2e")
        fun s(id: String, t: Long, agent: String) = JSONObject().put("id", id).put("agentId", agent).put("lastMessageAt", t)
        vm.handleIncomingFrame("sessions.listed", JSONObject().put("ok", true).put("projectId", "p1")
            .put("sessions", JSONArray().put(s("asst", 900, "assistant")).put(s("only", 500, "e2e"))))
        assertEquals("only", vm.uiState.sessionId)
        vm.handleIncomingFrame("sessions.changed", JSONObject().put("projectId", "p1").put("change", "deleted").put("sessionIds", JSONArray().put("only")))
        assertEquals("e2e", vm.uiState.selectedAgentId)
        assertTrue(vm.uiState.sessionId != "asst" && vm.uiState.sessionId != "only")
        assertTrue(vm.uiState.messages.isEmpty())
        vm.disconnect()
    }
}
