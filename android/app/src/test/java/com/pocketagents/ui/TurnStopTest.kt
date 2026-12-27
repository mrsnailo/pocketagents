package com.pocketagents.ui

import com.pocketagents.bridge.BridgeClient
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList

/** Stop/cancel must end a turn cleanly and never leave the working line stuck. */
class TurnStopTest {
    private val client = BridgeClient("ws://127.0.0.1:1", "t")

    private fun viewModel(): Pair<ChatViewModel, CopyOnWriteArrayList<ChatUiState>> {
        val vm = ChatViewModel.createForTest(client, "sess-1")
        val states = CopyOnWriteArrayList<ChatUiState>()
        vm.observeState { states.add(it) }
        return vm to states
    }

    private fun startTurn(vm: ChatViewModel) {
        vm.onSend("Go to HN")
        vm.handleIncomingFrame("chat.delta", JSONObject().put("sessionId", "sess-1").put("messageId", "m1")
            .put("blockType", "markdown").put("delta", "Partial answer").put("done", false))
        vm.handleIncomingFrame("chat.status", JSONObject().put("sessionId", "sess-1").put("status", "tool_running"))
    }

    @Test
    fun `a stopped turn finishes cleanly and keeps the partial answer`() {
        val (vm, states) = viewModel()
        startTurn(vm)
        vm.handleIncomingFrame("chat.done", JSONObject().put("sessionId", "sess-1").put("messageId", "m1")
            .put("status", "failed").put("stopReason", "stopped")
            .put("error", JSONObject().put("code", "CHAT_CANCELLED").put("message", "Stopped")))
        val s = states.last()
        assertNull(s.responseError)
        assertNotEquals("ERROR", s.lifecycle)
        assertFalse(s.canRetry)
        assertEquals("", s.draft)
        assertNull(s.chatStatus)
        assertFalse(s.isStreaming)
        assertFalse(s.isAwaitingResponse)
        assertFalse(s.stopRequested)
        assertEquals("Partial answer", s.messages.last().text)
        // The chat says it was stopped (with Retry) until the next send.
        assertEquals("sess-1", s.stoppedSessionId)
        vm.onSend("again")
        assertNull(states.last().stoppedSessionId)
    }

    @Test
    fun `cancelled error code alone is also a clean finish, a real failure is not`() {
        val (vm, states) = viewModel()
        startTurn(vm)
        vm.handleIncomingFrame("chat.done", JSONObject().put("sessionId", "sess-1").put("status", "failed")
            .put("error", JSONObject().put("code", "CHAT_CANCELLED")))
        assertNull(states.last().responseError)

        startTurn(vm)
        vm.handleIncomingFrame("chat.done", JSONObject().put("sessionId", "sess-1").put("status", "failed")
            .put("error", JSONObject().put("code", "PROVIDER_ERROR").put("message", "boom")))
        assertEquals("boom", states.last().responseError)
        assertEquals("ERROR", states.last().lifecycle)
        assertEquals("Go to HN", states.last().draft)
    }

    @Test
    fun `isCancelledDone recognises both markers`() {
        assertTrue(TurnFrames.isCancelledDone(JSONObject().put("stopReason", "stopped")))
        assertTrue(TurnFrames.isCancelledDone(JSONObject().put("error", JSONObject().put("code", "CHAT_CANCELLED"))))
        assertFalse(TurnFrames.isCancelledDone(JSONObject().put("status", "failed").put("error", "x")))
    }

    @Test
    fun `chat cancelled ok keeps the turn, not ok clears the working line`() {
        val (vm, states) = viewModel()
        startTurn(vm)
        vm.handleIncomingFrame("chat.cancelled", JSONObject().put("sessionId", "sess-1").put("ok", true))
        assertFalse(states.last().stopRequested)
        assertEquals("tool_running", states.last().chatStatus)

        vm.handleIncomingFrame("chat.cancelled", JSONObject().put("sessionId", "sess-1").put("ok", false).put("reason", "NO_ACTIVE_TURN"))
        val s = states.last()
        assertNull(s.chatStatus)
        assertFalse(s.isStreaming)
        assertFalse(s.isAwaitingResponse)
        assertFalse(s.stopRequested)
    }

    @Test
    fun `disconnect and bridge error clear chat status`() {
        val (vm, states) = viewModel()
        vm.connect()
        try {
            startTurn(vm)
            client.onDisconnected?.invoke()
            assertNull(states.last().chatStatus)
            assertFalse(states.last().stopRequested)
            assertFalse(states.last().isStreaming)

            vm.handleIncomingFrame("chat.status", JSONObject().put("sessionId", "sess-1").put("status", "waiting_approval"))
            assertEquals("waiting_approval", states.last().chatStatus)
            client.onError?.invoke(5000, "boom", true)
            assertNull(states.last().chatStatus)
            assertFalse(states.last().stopRequested)
            assertFalse(states.last().isStreaming)
        } finally {
            vm.disconnect()
        }
    }
}
