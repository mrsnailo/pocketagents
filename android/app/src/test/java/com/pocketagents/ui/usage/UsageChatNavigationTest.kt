package com.pocketagents.ui.usage

import com.pocketagents.bridge.BridgeClient
import com.pocketagents.ui.ChatViewModel
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class UsageChatNavigationTest {
    @Test fun `inbox refresh preserves an acknowledged older usage conversation`() {
        val vm = ChatViewModel.createForTest(BridgeClient("ws://127.0.0.1:1", "fixture"))
        try {
            vm.openUsageSession("agent-old", "archived")
            vm.handleIncomingFrame("sessions.switched", JSONObject().put("ok", true).put("agentId", "agent-old").put("sessionId", "archived"))
            vm.handleIncomingFrame("sessions.listed", JSONObject().put("ok", true).put("sessions", JSONArray().put(JSONObject()
                .put("id", "newer").put("agentId", "agent-old").put("startedAt", 12345))))
            assertEquals("archived", vm.uiState.sessionId)
            assertEquals("agent-old", vm.uiState.selectedAgentId)
        } finally { vm.disconnect() }
    }

    @Test fun `rejected usage conversation surfaces a visible error`() {
        val vm = ChatViewModel.createForTest(BridgeClient("ws://127.0.0.1:1", "fixture"))
        try {
            vm.openUsageSession("agent-old", "deleted")
            vm.handleIncomingFrame("sessions.switched", JSONObject().put("ok", false).put("reason", "SESSION_NOT_FOUND"))
            assertNotNull(vm.uiState.responseError)
            assertNotEquals("deleted", vm.uiState.sessionId)
        } finally { vm.disconnect() }
    }
}
