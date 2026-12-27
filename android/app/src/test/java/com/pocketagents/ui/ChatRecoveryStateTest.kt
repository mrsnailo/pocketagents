package com.pocketagents.ui

import com.pocketagents.bridge.BridgeClient
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class ChatRecoveryStateTest {
    private fun model() = ChatViewModel.createForTest(BridgeClient("ws://127.0.0.1:1", "fixture"))

    @Test fun `disconnected new chat is an explicit failure and does not create a session`() {
        val vm = model()
        val previous = vm.uiState.sessionId
        vm.createSession()
        assertEquals(previous, vm.uiState.sessionId)
        assertEquals(0L, vm.uiState.createdSessionVersion)
        assertFalse(vm.uiState.isCreatingSession)
        assertFalse(vm.uiState.canRetry)
        assertNotNull(vm.uiState.responseError)
        vm.disconnect()
    }

    @Test fun `approval snapshot retains every ask and resolves only acknowledged id`() {
        val vm = model()
        fun ask(id: String) = JSONObject().put("approvalId", id).put("kind", "del")
            .put("agentId", "agent-a").put("sessionId", "session-a")
        vm.handleIncomingFrame("approvals.list", JSONObject().put("approvals", JSONArray().put(ask("a")).put(ask("b"))))
        assertEquals(listOf("a", "b"), vm.uiState.pendingApprovals.map { it.approvalId })
        assertEquals("agent-a", vm.uiState.pendingApprovals.first().agentId)
        vm.handleIncomingFrame("approval.decided", JSONObject().put("approvalId", "a").put("status", "rejected"))
        assertEquals(listOf("b"), vm.uiState.pendingApprovals.map { it.approvalId })
        vm.handleIncomingFrame("approval.expired", JSONObject().put("approvalId", "b"))
        assertTrue(vm.uiState.pendingApprovals.isEmpty())
        vm.disconnect()
    }

    @Test fun `reconnect snapshot clears an approval resolved while disconnected`() {
        val vm = model()
        vm.handleIncomingFrame("approval.request", JSONObject().put("approvalId", "old")
            .put("agentId", vm.uiState.selectedAgentId).put("sessionId", vm.uiState.sessionId))
        assertNotNull(vm.uiState.pendingApproval)
        vm.handleIncomingFrame("approvals.list", JSONObject().put("approvals", JSONArray()))
        assertNull(vm.uiState.pendingApproval)
        assertNull(vm.uiState.pendingApprovalAgentId)
        assertTrue(vm.uiState.pendingApprovals.isEmpty())
        vm.disconnect()
    }

    @Test fun `failed turn retry is unavailable in another agent thread`() {
        val vm = model()
        vm.onSend("Original request")
        vm.handleIncomingFrame("chat.done", JSONObject().put("sessionId", vm.uiState.sessionId).put("status", "failed"))
        assertTrue(vm.uiState.canRetry)
        assertEquals("Original request", vm.uiState.draft)
        vm.setSelectedAgent("other-agent")
        vm.retryFailedTurn()
        assertTrue(vm.uiState.messages.isEmpty())
        vm.disconnect()
    }
}
